import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const probe = fileURLToPath(new URL('./node-evidence.cjs', import.meta.url)).replaceAll('\\', '/')
const pytestDepsPluginSrc = fileURLToPath(new URL('./e2e_pytest_deps.py', import.meta.url))
const pyDiffCovSrc = fileURLToPath(new URL('./e2e_py_diff_cov.py', import.meta.url))
const VIRTUAL_FILE_RE = /^\[.+\]$/

// 保留项目自己的包管理器、参数、测试范围。默认 Node 隔离模式下每个文件有独立工作进程。
import { safeRmSync } from './store-primitives.mjs'
import { computeV8DiffCoverage, computePyDiffCoverage, compactDiffCoverage } from './diff-coverage.mjs'
import { parseGoJson, parseVitestJson, parseJestJson, parseMochaJson, parseJunitXml, parseDotnetTrx } from './structured-parsers.mjs'

function canonicalReal(p) {
  let resolved = path.resolve(p)
  try { resolved = fs.realpathSync.native(resolved) } catch {
    try { resolved = fs.realpathSync(resolved) } catch {}
  }
  return resolved
}

function canonicalPath(p) {
  const resolved = canonicalReal(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function makeRelResolver(projectRoot) {
  const rootReal = canonicalReal(projectRoot).replace(/[\\/]+$/, '')
  const rootCmp = (process.platform === 'win32' ? rootReal.toLowerCase() : rootReal)
  const sep = path.sep
  const memo = new Map()
  return filePath => {
    if (!filePath || !rootReal) return null
    if (memo.has(filePath)) return memo.get(filePath)
    const realFull = canonicalReal(filePath)
    const cmp = process.platform === 'win32' ? realFull.toLowerCase() : realFull
    let out = null
    if (cmp.startsWith(rootCmp + sep)) {
      const rel = path.relative(rootReal, realFull).replace(/\\/g, '/')
      const baseName = path.posix.basename(rel)
      if (rel && !VIRTUAL_FILE_RE.test(baseName) && rel !== '.git' && !rel.startsWith('.git/') && !rel.startsWith('node_modules/') && !rel.includes('/node_modules/')) {
        out = rel
      }
    }
    memo.set(filePath, out)
    return out
  }
}

function collectV8CovDeps(jsonPath, toRel, targetSet) {
  try {
    const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
    const scripts = Array.isArray(data?.result) ? data.result : []
    for (const s of scripts) {
      if (!s || typeof s.url !== 'string' || !s.url.startsWith('file://')) continue
      if (s.url.includes('evalmachine.')) continue
      if (!Array.isArray(s.functions) || !s.functions.some(fn => Array.isArray(fn?.ranges) && fn.ranges.some(r => r && r.count > 0))) continue
      let fsPath
      try { fsPath = fileURLToPath(s.url) } catch { continue }
      const baseName = path.basename(fsPath)
      if (VIRTUAL_FILE_RE.test(baseName) || baseName === 'evalmachine.<anonymous>') continue
      if (!fs.existsSync(fsPath)) continue
      const rel = toRel(fsPath)
      if (rel) targetSet.add(rel)
    }
  } catch {}
}

function collectDirCovDeps(dirPath, toRel, targetSet) {
  let entries
  try { entries = fs.readdirSync(dirPath, { withFileTypes: true }) } catch { return }
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name)
    if (ent.isDirectory()) collectDirCovDeps(full, toRel, targetSet)
    else if (ent.isFile() && ent.name.endsWith('.json')) collectV8CovDeps(full, toRel, targetSet)
  }
}

export function observeNode(execute, replay = false, hooks = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-node-'))
  const trace = path.join(dir, 'files.jsonl')
  const casesFile = trace + '.cases'
  const projectRoot = hooks?.projectRoot ? path.resolve(hooks.projectRoot) : ''
  const outerGateCov = Boolean(process.env.NODE_V8_COVERAGE && process.env.E2E_GATE_OWN_CHILD_COV &&
    process.env.NODE_V8_COVERAGE === process.env.E2E_GATE_OWN_CHILD_COV)
  const collectV8 = Boolean(projectRoot && !hooks?.skipV8Coverage && (!process.env.NODE_V8_COVERAGE || outerGateCov))
  const covDir = collectV8 ? path.join(dir, 'v8-cov') : ''
  const depsDir = projectRoot ? path.join(dir, 'deps') : ''
  if (covDir) fs.mkdirSync(covDir, { recursive: true })
  if (depsDir) fs.mkdirSync(depsDir, { recursive: true })
  const options = process.env.NODE_OPTIONS || ''
  const start = Date.now()
  if (typeof hooks?.onTrace === 'function') {
    try { hooks.onTrace(casesFile) } catch {}
  }
  try {
    // Case-level evidence needs runner events with source locations. A loaded file and a bare name are insufficient.
    const stdoutReporter = replay ? 'spec' : 'tap'
    const reporter = ` --test-reporter=${stdoutReporter} --test-reporter-destination=stdout` +
      ' --test-reporter=' +
      new URL('./case-reporter.mjs', import.meta.url).href + ' --test-reporter-destination=' + JSON.stringify(casesFile.replaceAll('\\','/'))
    const env = {
      NODE_OPTIONS: (options + ' --require ' + JSON.stringify(probe) + reporter).trim(),
      // Keep the inherited NODE_OPTIONS (which already includes git-write-guard via guardEnvironment) for
      // grandchild processes, while node-evidence strips only its own probe/trace before spawning further work.
      E2E_GATE_NODE_OPTIONS: options,
      E2E_GATE_TRACE: trace,
    }
    if (projectRoot) {
      if (collectV8) {
        env.NODE_V8_COVERAGE = covDir
        env.E2E_GATE_COV_DIR = covDir
      }
      env.E2E_GATE_DEPS_DIR = depsDir
      env.E2E_GATE_PROJECT_ROOT = projectRoot
    }
    const result = execute(env)
    const end = Date.now()
    const records = []
    if (fs.existsSync(trace)) {
      for (const line of fs.readFileSync(trace, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line)
          if (parsed && typeof parsed.file === 'string') records.push(parsed)
        } catch { /* 跳过进程终止时的截断行 */ }
      }
    }
    const files = records.map(r=>r.file)
    const timing = {elapsedMs:Math.max(0,end-start)}
    if (files.length) try {
      const exits = fs.readFileSync(trace+'.end','utf8').trim().split('\n').map(Number)
      const first = records.reduce((m,r)=>Math.min(m,r.at),end)
      const last = exits.reduce((m,n)=>Math.max(m,n),start)
      if (exits.length===files.length && first>=start && first<=last && last<=end) {
        Object.assign(timing,{startupMs:first-start,workersMs:last-first,drainMs:end-last})
      }
    } catch { /* 退出事件未齐时只记录总耗时 */ }
    try {
      result.caseEvents = fs.readFileSync(trace+'.cases','utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    } catch { result.caseEvents = [] }

    let fileDeps = null
    let fileDurations = null
    let truncatedFiles = []
    if (projectRoot) {
      try {
        const toRel = makeRelResolver(projectRoot)
        const pidToRel = new Map()
        const workerToRel = new Map()
        const depSets = new Map()
        const durMap = Object.create(null)
        const truncatedSet = new Set()
        for (const rec of records) {
          const rel = toRel(rec.file)
          if (!rel) continue
          if (typeof rec.workerId === 'string' && rec.workerId) {
            workerToRel.set(rec.workerId, rel)
          }
          if (typeof rec.pid === 'number') {
            if (!pidToRel.has(rec.pid)) pidToRel.set(rec.pid, [])
            pidToRel.get(rec.pid).push({ rel, at: typeof rec.at === 'number' ? rec.at : 0 })
          }
          if (!depSets.has(rel)) depSets.set(rel, new Set())
          depSets.get(rel).add(rel)
        }
        // Per-worker readFiles + durationMs from node-evidence.cjs exit hook
        if (fs.existsSync(depsDir)) {
          for (const ent of fs.readdirSync(depsDir)) {
            if (!ent.endsWith('.json')) continue
            try {
              const info = JSON.parse(fs.readFileSync(path.join(depsDir, ent), 'utf8'))
              const rel = info?.file ? toRel(info.file) : null
              if (!rel) continue
              if (typeof info.workerId === 'string' && info.workerId) {
                workerToRel.set(info.workerId, rel)
              }
              if (!depSets.has(rel)) depSets.set(rel, new Set([rel]))
              const set = depSets.get(rel)
              if (info.truncated === true) truncatedSet.add(rel)
              if (Array.isArray(info.readFiles)) {
                for (const rf of info.readFiles) {
                  if (typeof rf === 'string' && rf && !VIRTUAL_FILE_RE.test(path.posix.basename(rf)) && !rf.startsWith('.git/') && !rf.startsWith('node_modules/') && !rf.includes('/node_modules/')) {
                    set.add(rf.replace(/\\/g, '/'))
                  }
                }
              }
              if (typeof info.durationMs === 'number' && Number.isFinite(info.durationMs) && info.durationMs >= 0) {
                durMap[rel] = Math.max(durMap[rel] || 0, Math.round(info.durationMs))
              }
            } catch {}
          }
        }
        // Per-worker V8 coverage JSONs (top-level coverage-<pid>-*.json + children/<workerId|pid>/**)
        if (fs.existsSync(covDir)) {
          for (const ent of fs.readdirSync(covDir)) {
            if (!ent.endsWith('.json')) continue
            const m = ent.match(/^coverage-(\d+)-(\d+)/)
            if (!m) continue
            const pid = Number(m[1])
            const ts = Number(m[2])
            const candidates = pidToRel.get(pid)
            if (!candidates || !candidates.length) continue
            // Match exact worker start window on PID reuse when timestamp is available.
            let rels
            if (candidates.length === 1 || !Number.isFinite(ts) || ts <= 0) {
              rels = candidates.map(c => c.rel)
            } else {
              const prior = candidates.filter(c => c.at <= ts).sort((a, b) => b.at - a.at)
              rels = [prior[0]?.rel || candidates[0].rel]
            }
            const tmpSet = new Set()
            collectV8CovDeps(path.join(covDir, ent), toRel, tmpSet)
            for (const rel of rels) {
              const set = depSets.get(rel)
              for (const d of tmpSet) set.add(d)
            }
          }
          const childrenRoot = path.join(covDir, 'children')
          if (fs.existsSync(childrenRoot)) {
            for (const ent of fs.readdirSync(childrenRoot)) {
              let rels = []
              if (workerToRel.has(ent)) {
                rels = [workerToRel.get(ent)]
              } else {
                const pid = Number(ent)
                const cands = Number.isInteger(pid) ? pidToRel.get(pid) : null
                if (cands?.length) rels = cands.map(c => c.rel)
              }
              if (!rels.length) continue
              const tmpSet = new Set()
              collectDirCovDeps(path.join(childrenRoot, ent), toRel, tmpSet)
              for (const rel of rels) {
                const set = depSets.get(rel)
                for (const d of tmpSet) set.add(d)
              }
            }
          }
        }
        if (depSets.size > 0) {
          fileDeps = Object.create(null)
          for (const [rel, set] of depSets) fileDeps[rel] = [...set].sort()
        }
        if (Object.keys(durMap).length > 0) fileDurations = durMap
        if (truncatedSet.size > 0) truncatedFiles = [...truncatedSet].sort()
      } catch {}
    }

    let diffCoverage = null
    if (covDir && hooks?.changedLinesByFile?.size > 0) {
      try {
        diffCoverage = compactDiffCoverage(computeV8DiffCoverage(projectRoot, covDir, hooks.changedLinesByFile))
      } catch {}
    }

    return {
      ...result,
      files,
      timing,
      ...(fileDeps ? { fileDeps } : {}),
      ...(fileDurations ? { fileDurations } : {}),
      ...(truncatedFiles.length ? { truncatedFiles } : {}),
      ...(diffCoverage ? { diffCoverage } : {}),
    }
  } finally {
    safeRmSync(dir)
  }
}

const clean = s => s.replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
const sum = (s, re) => {
  const counts = [...s.matchAll(re)]
  return counts.length ? counts.reduce((n, m) => n + Number(m[1]), 0) : null
}

export function observeUnittest(execute, hooks = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-unittest-'))
  const casesFile = path.join(dir, 'cases.jsonl')
  const projectRoot = hooks?.projectRoot ? path.resolve(hooks.projectRoot) : ''
  const depsFile = projectRoot ? path.join(dir, 'deps.jsonl') : ''
  const diffCovFile = projectRoot ? path.join(dir, 'diff-cov.json') : ''
  const pyDiffTargets = hooks?.changedLinesByFile?.size > 0
    ? [...hooks.changedLinesByFile.keys()].filter(f => /\.py$/i.test(f) && !/(?:^|\/)(?:tests?|__tests__|spec)\/|(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)$/i.test(f))
    : []
  const start = Date.now()
  if (typeof hooks?.onTrace === 'function') {
    try { hooks.onTrace(casesFile) } catch {}
  }
  try {
    const env = { E2E_UNITTEST_CASES_FILE: casesFile }
    if (depsFile) env.E2E_UNITTEST_DEPS_FILE = depsFile
    if (diffCovFile && pyDiffTargets.length) {
      env.E2E_DIFF_COV_FILES = JSON.stringify(pyDiffTargets)
      env.E2E_DIFF_COV_OUT = diffCovFile
      env.E2E_DIFF_COV_ROOT = projectRoot
    }
    const result = execute(env)
    const end = Date.now()
    let caseEvents = []
    try {
      caseEvents = fs.readFileSync(casesFile, 'utf8').trim().split('\n').filter(Boolean).map(line => {
        try { return JSON.parse(line) } catch { return null }
      }).filter(Boolean)
    } catch { caseEvents = [] }
    const files = [...new Set(caseEvents.map(e => e.file).filter(Boolean))]
    let fileDeps = null
    let fileDurations = null
    let truncatedFiles = []
    if (depsFile && fs.existsSync(depsFile)) {
      try {
        const depSets = new Map()
        const durMap = Object.create(null)
        const truncatedSet = new Set()
        for (const line of fs.readFileSync(depsFile, 'utf8').split('\n')) {
          if (!line.trim()) continue
          try {
            const info = JSON.parse(line)
            if (!info || typeof info.file !== 'string' || !info.file) continue
            const rel = normPath(info.file)
            if (!depSets.has(rel)) depSets.set(rel, new Set([rel]))
            const set = depSets.get(rel)
            if (info.truncated === true) truncatedSet.add(rel)
            if (Array.isArray(info.deps)) {
              for (const d of info.deps) {
                if (typeof d === 'string' && d) set.add(normPath(d))
              }
            }
            if (typeof info.durationMs === 'number' && Number.isFinite(info.durationMs) && info.durationMs >= 0) {
              durMap[rel] = (durMap[rel] || 0) + Math.round(info.durationMs)
            }
          } catch {}
        }
        if (depSets.size > 0) {
          fileDeps = Object.create(null)
          for (const [rel, set] of depSets) fileDeps[rel] = [...set].sort()
        }
        if (Object.keys(durMap).length > 0) fileDurations = durMap
        if (truncatedSet.size > 0) truncatedFiles = [...truncatedSet].sort()
      } catch {}
    }
    let diffCoverage = null
    if (diffCovFile && pyDiffTargets.length && fs.existsSync(diffCovFile)) {
      try {
        diffCoverage = compactDiffCoverage(computePyDiffCoverage(projectRoot, diffCovFile, hooks.changedLinesByFile))
      } catch {}
    }
    return {
      ...result,
      caseEvents,
      files,
      timing: { elapsedMs: Math.max(0, end - start) },
      ...(fileDeps ? { fileDeps } : {}),
      ...(fileDurations ? { fileDurations } : {}),
      ...(truncatedFiles.length ? { truncatedFiles } : {}),
      ...(diffCoverage ? { diffCoverage } : {}),
    }
  } finally {
    safeRmSync(dir)
  }
}

function parsePytestDepsArtifacts(casesFile, depsFile) {
  let caseEvents = []
  try {
    caseEvents = fs.readFileSync(casesFile, 'utf8').trim().split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line) } catch { return null }
    }).filter(Boolean)
  } catch { caseEvents = [] }
  const files = [...new Set(caseEvents.map(e => e.file).filter(Boolean))]
  let fileDeps = null
  let fileDurations = null
  let truncatedFiles = []
  if (depsFile && fs.existsSync(depsFile)) {
    try {
      const depSets = new Map()
      const durMap = Object.create(null)
      const truncatedSet = new Set()
      for (const line of fs.readFileSync(depsFile, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const info = JSON.parse(line)
          if (!info || typeof info.file !== 'string' || !info.file) continue
          const rel = normPath(info.file)
          if (!depSets.has(rel)) depSets.set(rel, new Set([rel]))
          const set = depSets.get(rel)
          if (info.truncated === true) truncatedSet.add(rel)
          if (Array.isArray(info.deps)) {
            for (const d of info.deps) {
              if (typeof d === 'string' && d) set.add(normPath(d))
            }
          }
          if (typeof info.durationMs === 'number' && Number.isFinite(info.durationMs) && info.durationMs >= 0) {
            durMap[rel] = (durMap[rel] || 0) + Math.round(info.durationMs)
          }
        } catch {}
      }
      if (depSets.size > 0) {
        fileDeps = Object.create(null)
        for (const [rel, set] of depSets) fileDeps[rel] = [...set].sort()
      }
      if (Object.keys(durMap).length > 0) fileDurations = durMap
      if (truncatedSet.size > 0) truncatedFiles = [...truncatedSet].sort()
    } catch {}
  }
  return { caseEvents, files, fileDeps, fileDurations, truncatedFiles }
}

export function observePytest(execute, hooks = {}) {
  const projectRoot = hooks?.projectRoot ? path.resolve(hooks.projectRoot) : ''
  if (!projectRoot || hooks?.skipDeps) return execute({})
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-pytest-deps-'))
  const casesFile = path.join(dir, 'cases.jsonl')
  const depsFile = path.join(dir, 'deps.jsonl')
  const diffCovFile = path.join(dir, 'diff-cov.json')
  const pyDiffTargets = hooks?.changedLinesByFile?.size > 0
    ? [...hooks.changedLinesByFile.keys()].filter(f => /\.py$/i.test(f) && !/(?:^|\/)(?:tests?|__tests__|spec)\/|(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)$/i.test(f))
    : []
  const plugin = 'e2e_pytest_deps_' + randomUUID().replaceAll('-', '')
  const start = Date.now()
  if (typeof hooks?.onTrace === 'function') {
    try { hooks.onTrace(casesFile) } catch {}
  }
  try {
    fs.copyFileSync(pytestDepsPluginSrc, path.join(dir, plugin + '.py'))
    if (fs.existsSync(pyDiffCovSrc)) {
      fs.copyFileSync(pyDiffCovSrc, path.join(dir, 'e2e_py_diff_cov.py'))
    }
    const baseEnv = hooks?.baseEnv && typeof hooks.baseEnv === 'object' ? hooks.baseEnv : {}
    const existingPlugins = baseEnv.PYTEST_PLUGINS ?? process.env.PYTEST_PLUGINS
    const existingPyPath = baseEnv.PYTHONPATH ?? process.env.PYTHONPATH
    const env = {
      E2E_PYTEST_DEPS_FILE: depsFile,
      E2E_PYTEST_CASES_FILE: casesFile,
      E2E_PYTEST_ROOT: projectRoot,
      PYTEST_PLUGINS: [existingPlugins, plugin].filter(Boolean).join(','),
      PYTHONPATH: [dir, existingPyPath].filter(Boolean).join(path.delimiter),
    }
    if (pyDiffTargets.length) {
      env.E2E_DIFF_COV_FILES = JSON.stringify(pyDiffTargets)
      env.E2E_DIFF_COV_OUT = diffCovFile
      env.E2E_DIFF_COV_ROOT = projectRoot
    }
    const result = execute(env)
    const end = Date.now()
    const { caseEvents, files, fileDeps, fileDurations, truncatedFiles } = parsePytestDepsArtifacts(casesFile, depsFile)
    let diffCoverage = null
    if (pyDiffTargets.length && fs.existsSync(diffCovFile)) {
      try {
        diffCoverage = compactDiffCoverage(computePyDiffCoverage(projectRoot, diffCovFile, hooks.changedLinesByFile))
      } catch {}
    }
    return {
      ...result,
      caseEvents,
      files,
      timing: { elapsedMs: Math.max(0, end - start) },
      ...(fileDeps ? { fileDeps } : {}),
      ...(fileDurations ? { fileDurations } : {}),
      ...(truncatedFiles.length ? { truncatedFiles } : {}),
      ...(diffCoverage ? { diffCoverage } : {}),
    }
  } finally {
    safeRmSync(dir)
  }
}

export function nodeFailures(output) {
  const names = []
  for (const line of clean(output).split(/\r?\n/)) {
    // spec 重复输出失败汇总，TAP 还有指令和编号。
    const m = line.match(/^\s*(?:[✖✗✕×]\s+|not ok \d+ - )(.+?)\s*$/)
    if (!m || /^(?:failing tests?:?|tests? failed|failing)$/i.test(m[1])) continue
    names.push(m[1].replace(/\s+# (?:TODO|SKIP).*$/i, '').replace(/\s*\([\d.]+\s*(?:ms|s|m|h)\)$/i, '').trim())
  }
  return [...new Set(names)].map(name => ({ name }))
}

// Prefer structured case-reporter events (suites already excluded) so nested describe/it counts match TAP total.
export function observedPassedNames(runner, output, caseEvents) {
  if ((runner === 'node-test' || runner === 'unittest' || runner === 'pytest') && Array.isArray(caseEvents) && caseEvents.length) {
    return new Set(caseEvents.filter(e => e && e.outcome === 'passed').map(e => e.name))
  }
  return passedNames(runner, output)
}

export function observedFailureNames(runner, output, caseEvents, status) {
  if ((runner === 'node-test' || runner === 'unittest' || runner === 'pytest') && Array.isArray(caseEvents) && caseEvents.length) {
    const names = caseEvents.filter(e => e && e.outcome === 'failing').map(e => e.name)
    if (names.length || status === 0) return [...new Set(names)]
  }
  if (runner === 'pytest') {
    const cleaned = clean(output)
    const rows = [...cleaned.matchAll(/^(?:FAILED|ERROR)\s+(\S+.*?)(?:\s+-\s+.*)?$/gm)].map(m => m[1].trim())
    return [...new Set(rows)]
  }
  if (runner === 'unittest') {
    const cleaned = clean(output)
    const rows = [...cleaned.matchAll(/^(?:FAIL|ERROR):\s+(.+?)\s*$/gm)].map(m => m[1].trim())
    return [...new Set(rows)]
  }
  return nodeFailures(output).map(x => x.name)
}

export function passedNames(runner, output) {
  const out = clean(output)
  if (runner === 'unittest') {
    return new Set([...out.matchAll(/^(.+?)\s+\.\.\.\s+ok\s*$/gm)].map(m => m[1].trim()))
  }
  if (runner === 'pytest') {
    return new Set([...out.matchAll(/^(.+?::.+?)\s+PASSED(?:\s|$)/gm)].map(m => m[1].trim()))
  }
  if (runner === 'gotest') {
    return new Set([...out.matchAll(/^---\s+PASS:\s+(\S+)/gm)].map(m => m[1]))
  }
  if (runner === 'dotnet') {
    return new Set([...out.matchAll(/^\s*(?:Passed|已通过)\s+(.+?)(?:\s+\[[\d.,]+\s*(?:ms|s|m|h)\])?\s*$/gm)].map(m => m[1].trim()))
  }
  if (runner === 'vitest') {
    const passed = []
    let currentFile = null
    for (const line of out.split(/\r?\n/)) {
      const header = line.match(/^\s*[✓✔√❯×✕]\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\s*\(\d+[^)]*\)/i)
      if (header) { currentFile = normPath(header[1]); continue }
      if (/^\s*(?:Test Files|Tests|Start at|Duration)\s{2,}/i.test(line)) { currentFile = null; continue }
      const m = line.match(/^\s*[✓✔√]\s+(.+?)\s*$/)
      if (!m) continue
      const body = m[1].trim()
      if (/\.(?:test|spec)\.[cm]?[jt]sx?\s*\(\d+[^)]*\)/i.test(body)) continue
      const name = body.replace(/\s+\d+(?:\.\d+)?\s*(?:ms|s)$/i, '').replace(/\s*\(\d+(?:\.\d+)?\s*(?:ms|s|m|h)\)$/i, '').trim()
      if (name && !/\s+#\s*(?:TODO|SKIP)\b/i.test(name)) {
        passed.push(currentFile ? `${currentFile} > ${name}` : name)
      }
    }
    return new Set(passed)
  }
  if (runner === 'jest') {
    const passed = []
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s*[✓✔√]\s+(.+?)\s*$/)
      if (!m) continue
      const name = m[1].replace(/\s*\(\d+(?:\.\d+)?\s*(?:ms|s|m|h)\)$/i, '').trim()
      if (name) passed.push(name)
    }
    return new Set(passed)
  }
  if (runner !== 'node-test') return new Set()
  const passed = []
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:[✔✓]\s+|ok \d+ - )(.+?)\s*$/)
    if (!m || /\s+# (?:TODO|SKIP)\b/i.test(m[1])) continue
    passed.push(m[1].replace(/\s*\([\d.]+\s*(?:ms|s|m|h)\)$/i, '').trim())
  }
  return new Set(passed)
}

export function nodeFailCount(out) {
  return sum(clean(out), /^(?:#|ℹ)\s+fail\s+(\d+)\s*$/gm)
}

function normPath(file) {
  return file.replace(/\\/g, '/').replace(/^\.\//, '')
}

// “发现文件”和“执行用例”是两种证据。探针不支持的模式不能据此宣称文件已覆盖。
export function checkEvidence(root, runner, result, output, expected) {
  const out = clean(output)
  let total = null, skipped = 0, missing = []
  if (runner === 'node-test') {
    total = sum(out, /^(?:#|ℹ)\s+tests\s+(\d+)\s*$/gm)
    skipped = sum(out, /^(?:#|ℹ)\s+(?:skipped|todo)\s+(\d+)\s*$/gm) || 0
    const seen = new Set((result.files || []).map(canonicalPath))
    missing = expected.filter(file => {
      try { return !seen.has(canonicalPath(path.join(root, file))) }
      catch { return true } // 测试运行期间文件发生了变化
    })
  } else if (runner === 'unittest') {
    const events = Array.isArray(result.caseEvents) ? result.caseEvents : []
    if (result.status === 5) {
      total = 0
    } else if (events.length) {
      total = events.length
      skipped = events.filter(e => e && e.outcome === 'skipped').length
      const seen = new Set(events.map(e => e?.file ? normPath(e.file) : '').filter(Boolean))
      missing = expected.filter(f => !seen.has(normPath(f)))
    } else {
      const ran = out.match(/^Ran\s+(\d+)\s+tests?\s+in\s+[\d.]+s/m)
      if (ran) {
        total = Number(ran[1])
        const sk = out.match(/\bskipped=(\d+)\b/)
        skipped = sk ? Number(sk[1]) : 0
      }
    }
  } else if (runner === 'pytest') {
    const junit = parseJunitXml(out)
    if (junit.structured && junit.total > 0) {
      total = junit.total
      skipped = junit.skipped
      const seen = new Set(junit.failures.concat([]).map(f => f.file).filter(Boolean).map(normPath))
      missing = seen.size ? expected.filter(f => !seen.has(normPath(f))) : []
    } else {
      const summaryLine = out.trim().split(/\r?\n/).findLast(l => /\d+ (?:passed|failed|skipped|xfailed|xpassed|errors?)\b.*\bin \d/.test(l))
      if (result.status === 5 || /(?:^|\n)=+.*no tests ran in \d/i.test(out) || (!summaryLine && /^\s*no tests ran\b/im.test(out))) total = 0
      else if (summaryLine) {
        total = sum(summaryLine, /(\d+) (?:passed|failed|skipped|xfailed|xpassed|errors?)\b/g)
        // xfailed cases are expected failures, not verified passes; treat them like skipped for zero-verified detection.
        skipped = (sum(summaryLine, /(\d+) skipped\b/g) || 0) + (sum(summaryLine, /(\d+) xfailed\b/g) || 0)
      }
      const seen = new Set()
      const events = Array.isArray(result.caseEvents) ? result.caseEvents : []
      if (Array.isArray(result.files) && result.files.length) {
        for (const f of result.files) if (f) seen.add(normPath(f))
      }
      for (const e of events) {
        if (e?.file) seen.add(normPath(e.file))
      }
      if (!seen.size) {
        for (const l of out.split(/\r?\n/)) {
          const cleanLine = l.replace(/^(?:FAILED|ERROR|PASSED|SKIPPED|XFAIL|XPASS)\s+/, '')
          if (cleanLine.includes('::')) {
            seen.add(normPath(cleanLine.split('::')[0].trim()))
          } else {
            const compact = cleanLine.match(/^(.+?\.py)\s+[.FEsexX]+(?:\s|$)/)
            if (compact) seen.add(normPath(compact[1].trim()))
          }
        }
      }
      missing = expected.filter(f => !seen.has(normPath(f)))
    }
  } else if (runner === 'vitest') {
    const s = parseVitestJson(out)
    if (s.structured) {
      total = s.total
      skipped = s.skipped
      const seen = new Set(s.files.map(normPath))
      missing = expected.filter(f => !seen.has(normPath(f)))
    } else {
      const line = out.split(/\r?\n/).findLast(l => /^\s*Tests\s{2,}.*\d+/.test(l))
      if (line) {
        const paren = line.match(/\((\d+)\)\s*$/)
        total = paren ? Number(paren[1]) : sum(line, /(\d+)\s+(?:passed|failed|skipped|todo)\b/gi)
        skipped = sum(line, /(\d+)\s+(?:skipped|todo)\b/gi) || 0
      } else if (/no test files found/i.test(out)) {
        total = 0
      }
      const seen = new Set()
      for (const m of out.matchAll(/(?:[✓✔√❯×✕]|FAIL|PASS)\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)(?=\s|$|>|\()/g)) {
        seen.add(normPath(m[1]))
      }
      missing = expected.filter(f => !seen.has(normPath(f)))
    }
  } else if (runner === 'jest') {
    const s = parseJestJson(out)
    if (s.structured) {
      total = s.total
      skipped = s.skipped
      const seen = new Set(s.files.map(normPath))
      missing = expected.filter(f => !seen.has(normPath(f)))
    } else {
      const line = out.split(/\r?\n/).findLast(l => /^\s*Tests:\s+/.test(l))
      if (line) {
        const t = line.match(/(\d+)\s+total\b/i)
        total = t ? Number(t[1]) : sum(line, /(\d+)\s+(?:passed|failed|skipped|todo|pending)\b/gi)
        skipped = sum(line, /(\d+)\s+(?:skipped|todo|pending)\b/gi) || 0
      } else if (/no tests found/i.test(out)) {
        total = 0
      }
      const seen = new Set()
      for (const m of out.matchAll(/^\s*(?:PASS|FAIL)\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)(?=\s|$)/gm)) {
        seen.add(normPath(m[1]))
      }
      missing = expected.filter(f => !seen.has(normPath(f)))
    }
  } else if (runner === 'gotest') {
    const s = parseGoJson(out)
    if (s.structured && s.total > 0) {
      total = s.total
      skipped = s.skipped
    } else {
      const passCount = (out.match(/^---\s+PASS:\s+/gm) || []).length
      const failCount = (out.match(/^---\s+FAIL:\s+/gm) || []).length
      const skipCount = (out.match(/^---\s+SKIP:\s+/gm) || []).length
      if (passCount + failCount + skipCount > 0) {
        total = passCount + failCount + skipCount
        skipped = skipCount
      } else if (/\[no test files\]|no packages to test|no tests to run/i.test(out)) {
        total = 0
      }
    }
  } else if (runner === 'cargo') {
    const lines = [...out.matchAll(/^test result: \w+\.\s+(\d+) passed;\s+(\d+) failed;\s+(\d+) ignored/gm)]
    if (lines.length) {
      skipped = lines.reduce((n,m)=>n+Number(m[3]),0)
      total = skipped + lines.reduce((n,m)=>n+Number(m[1])+Number(m[2]),0)
    }
  } else if (runner === 'mocha') {
    const s = parseMochaJson(out)
    if (s.structured) {
      total = s.total
      skipped = s.skipped
    } else {
      const executed = sum(out, /^\s*(\d+) (?:passing|failing)\b/gm)
      skipped = sum(out, /^\s*(\d+) pending\b/gm) || 0
      if (executed !== null || skipped) total = (executed || 0) + skipped
    }
  } else if (runner === 'unit_tests_ex') {
    total = (out.match(/^\[(?:PASS|FAIL)\]\s+\S/gm) || []).length || null
  } else if (runner === 'dotnet') {
    const s = parseDotnetTrx(out)
    if (s.structured && s.total > 0) {
      total = s.total
      skipped = s.skipped
    } else {
      const blocks = [
        ...[...out.matchAll(/Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+),\s*Total:\s*(\d+)/gi)],
        ...[...out.matchAll(/失败:\s*(\d+)[,，]\s*通过:\s*(\d+)[,，]\s*已跳过:\s*(\d+)[,，]\s*总计:\s*(\d+)/g)],
      ]
      if (blocks.length) {
        total = blocks.reduce((n, m) => n + Number(m[4]), 0)
        skipped = blocks.reduce((n, m) => n + Number(m[3]), 0)
      } else if (/no test is available|Total:\s*0\b|总计:\s*0\b/i.test(out)) {
        total = 0
      }
    }
  } else if (/\b(?:no tests (?:found|ran)|0 tests?, 0 assertions)\b/i.test(out)) total = 0
  // Missing file/glob targets mean zero runnable test files, not an opaque unparsable runner crash.
  if (total === null && /Could not find ['"]?[^'"\n]*?(?:test|spec)|No test files found|Cannot find module/i.test(out)) {
    total = 0
  }
  // A generic command may expose a real TAP stream. An exit code or package count alone isn't a test.
  if (total === null && /^TAP version \d+\s*$/m.test(out)) {
    const plan = out.match(/^1\.\.(\d+)\s*$/m)
    const rows = out.match(/^(?:not )?ok \d+\b.*$/gm) || []
    if (plan && Number(plan[1]) === rows.length) {
      total = rows.length
      skipped = rows.filter(line => /#\s*(skip|todo)\b/i.test(line)).length
      if (result.status === 0 && rows.some(line => line.startsWith('not ok') && !/#\s*todo/i.test(line))) {
        return {evidence:{total,skipped,missing},issue:'inconsistent-result'}
      }
    }
  }
  const evidence = { total, skipped, missing }
  if (total === 0 || (total !== null && total <= skipped)) return { evidence, issue: 'no-tests-executed' }
  if (missing.length) return { evidence, issue: 'tests-not-discovered' }
  if (total === null && result.status === 0) {
    return { evidence, issue: 'missing-test-summary' }
  }
  return { evidence }
}
