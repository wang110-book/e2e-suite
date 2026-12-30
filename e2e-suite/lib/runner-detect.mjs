import fs from 'node:fs'
import path from 'node:path'
import util from 'node:util'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parse as parseShell } from './vendor/shell-quote.mjs'
import { redactDiagnostic } from './diagnostics.mjs'
import { nodeFailures, nodeFailCount } from './evidence.mjs'
import { isSafeNodeSubsetEntry, collectSmartNodeTargets } from './smart-schedule.mjs'
import { semanticPackageJsonHash } from './test-cache.mjs'
import { nodeTargets } from './feedback.mjs'
import {
  parseGoJson, parseVitestJson, parseJestJson, parseMochaJson, parseJunitXml, parseDotnetTrx,
} from './structured-parsers.mjs'
import {
  NS_EXEMPT, NS_TEST_JS, NS_TEST_PY, NS_TEST_GO, NS_TEST_CS, NS_TEST_CPP, NS_PY_SPECIAL,
  MANIFEST, TEST_SIGNATURES, looksLikeTestContent, readSampleIfSource, isCodePath,
} from './gate-namespace.mjs'

export const UNITTEST_RUNNER_PATH = fileURLToPath(new URL('./e2e_unittest_runner.py', import.meta.url))

export function explicitSuiteFiles(projectRoot, opts = {}) {
  const out = new Set()
  if (!projectRoot) return out
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
  } catch {
    return out
  }
  const scripts = pkg?.scripts
  if (!scripts || typeof scripts !== 'object') return out
  const onlyDefault = opts.onlyDefault === true
  for (const [key, cmd] of Object.entries(scripts)) {
    if (typeof cmd !== 'string' || !cmd.trim()) continue
    if (onlyDefault) {
      if (key !== 'test') continue
    } else if (key === 'test' || !/^(?:test|e2e|spec|verify)(?:[:_-]|$)/i.test(key)) {
      continue
    }
    let tokens
    try { tokens = parseShell(cmd) } catch { continue }
    for (const tok of tokens) {
      if (typeof tok !== 'string' || !tok || tok.startsWith('-')) continue
      const norm = tok.replace(/\\/g, '/').replace(/^\.\//, '')
      if (!norm || norm.startsWith('..') || path.isAbsolute(norm) || path.win32.isAbsolute(norm)) continue
      try {
        const full = path.join(projectRoot, norm)
        if (fs.existsSync(full) && fs.statSync(full).isFile()) out.add(norm)
      } catch {}
    }
  }
  return out
}

// ── 失败名解析（各运行器输出格式不同，不能共用 jest 的符号行）───────────────
// 统一产出 { name, file? }；name 只取用例标识，剔除耗时/尾注，保证重跑可比较。
export const stripAnsi = typeof util.stripVTControlCharacters === 'function'
  ? (s) => util.stripVTControlCharacters(String(s ?? ''))
  : (s) => String(s ?? '').replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
export const cleanName = (s) => s.replace(/\s*\(\d+(?:\.\d+)?\s*(?:ms|s|m|h)\)\s*$/i, '').trim()

export function parseJest(out) {
  const structured = parseJestJson(out)
  if (structured.structured) return structured.failures
  const names = [...out.matchAll(/^\s*(?:✕|×|✗|✖)\s+(.+)$/gm)].map(m => cleanName(m[1]))
  return names.filter(n => n && !/^failing tests?:?$/i.test(n)).map(n => ({ name: n }))
}
// pytest：`FAILED tests/test_a.py::test_a - assert 1 == 2`（优先解析 JUnit XML 结构化输出）
export function parsePytest(out) {
  const structured = parseJunitXml(out)
  if (structured.structured) return structured.failures
  const seen = new Set()
  const rows = []
  for (const m of out.matchAll(/^(?:FAILED|ERROR)\s+(\S+::.+?)(?:\s+-\s+(.*))?$/gm)) {
    const name = m[1].trim()
    if (!seen.has(name)) { seen.add(name); rows.push({ name, file: name.split('::')[0], ...(m[2] ? { message: m[2] } : {}) }) }
  }
  for (const m of out.matchAll(/^(?:FAILED|ERROR)\s+(\S+)(?:\s+-\s+(.*))?$/gm)) {
    const name = m[1].trim()
    if (!seen.has(name) && !rows.some(r => r.name === name)) {
      seen.add(name); rows.push({ name, file: name, ...(m[2] ? { message: m[2] } : {}) })
    }
  }
  return rows
}
export function parseCargo(out) {
  return [...out.matchAll(/^\s*test\s+(\S+)\s+\.\.\.\s+FAILED/gm)].map(m => ({ name: m[1] }))
}
export function parseGo(out) {
  const structured = parseGoJson(out)
  if (structured.structured) return structured.failures
  const rows = [...out.matchAll(/^---\s+FAIL:\s+(\S+)/gm)].map(m => ({ name: m[1] }))
  for (const m of out.matchAll(/^FAIL\s+(\S+)\s+\[(?:build|setup) failed\]/gm)) {
    rows.push({ name: `${m[1]} [build failed]` })
  }
  return rows
}
export function parseDotnet(out) {
  const structured = parseDotnetTrx(out)
  if (structured.structured) return structured.failures
  return [...out.matchAll(/^\s*(?:Failed|失败)\s+(.+?)(?:\s+\[[\d.,]+\s*(?:ms|s|m|h)\])?\s*$/gim)]
    .map(m => ({ name: m[1].trim() }))
    .filter(r => r.name && !/^[-–—:：]/.test(r.name) && !/^\d/.test(r.name))
}
export function parseUnitTests(out) {
  return [...out.matchAll(/^\[FAIL\]\s+(\S+)/gm)].map(m => ({ name: m[1] }))
}
// vitest：优先解析 JSON 结构化输出，退回文本解析
export function parseVitest(out) {
  const structured = parseVitestJson(out)
  if (structured.structured) return structured.failures
  const rows = []
  const seen = new Set()
  for (const m of out.matchAll(/^\s*FAIL\s+(\S+)\s+>\s+(.+)$/gm)) {
    const file = m[1].replace(/\\/g, '/').replace(/^\.\//, '')
    const name = `${file} > ${m[2].trim()}`
    if (!seen.has(name)) { seen.add(name); rows.push({ name, file }) }
  }
  if (rows.length) return rows
  return [...out.matchAll(/^\s*(?:×|✕)\s+(.+)$/gm)].map(m => ({ name: cleanName(m[1]) }))
}
// mocha：优先解析 JSON 结构化输出，退回文本解析
export function parseMocha(out) {
  const structured = parseMochaJson(out)
  if (structured.structured) return structured.failures
  const rows = []
  const seen = new Set()
  for (const m of out.matchAll(/^\s{2,}\d+\)\s+(.+)$/gm)) {
    const name = cleanName(m[1])
    if (name && !seen.has(name)) { seen.add(name); rows.push({ name }) }
  }
  return rows
}
// 通用兜底：FAIL/FAILED/✕ 前缀行，仍解析不出就返回空（由签名比对兜底）
export function parseGeneric(out) {
  const rows = []
  const seen = new Set()
  for (const m of out.matchAll(/^\s*(?:FAIL(?:ED)?|✕|✖|×)\s+(\S.*)$/gm)) {
    const name = cleanName(m[1])
    if (name && !seen.has(name)) { seen.add(name); rows.push({ name }) }
  }
  return rows
}

export function testCount(out) {
  const matches = [...out.matchAll(/(?:^|[^\w])(\d+)\s+failed\b/gi)]
  return matches.length ? +matches.at(-1)[1] : null
}
export function vitestFailCount(out) {
  const s = parseVitestJson(out)
  if (s.structured) return s.failures.length
  const line = out.split(/\r?\n/).findLast(l => /^\s*Tests\s{2,}.*\d+/.test(l))
  const m = line && line.match(/(\d+)\s+failed\b/i)
  return m ? Number(m[1]) : testCount(out)
}
export function jestFailCount(out) {
  const s = parseJestJson(out)
  if (s.structured) return s.failures.length
  const line = out.split(/\r?\n/).findLast(l => /^\s*Tests:\s+/.test(l))
  const m = line && line.match(/(\d+)\s+failed\b/i)
  return m ? Number(m[1]) : testCount(out)
}
export function parseUnittest(out) {
  const seen = new Set()
  const rows = []
  for (const m of out.matchAll(/^(?:FAIL|ERROR):\s+(.+?)\s*$/gm)) {
    const raw = m[1].trim()
    if (!raw) continue
    if (!seen.has(raw)) { seen.add(raw); rows.push({ name: raw }) }
  }
  return rows
}
export function unittestFailCount(out) {
  const line = out.trim().split(/\r?\n/).findLast(l => /^(?:FAILED\s*\(|OK(?:\s|\(|$))/.test(l))
  if (!line) return null
  if (/^OK(?:\s|\(|$)/.test(line)) return 0
  const f = line.match(/\bfailures=(\d+)\b/)
  const e = line.match(/\berrors=(\d+)\b/)
  if (!f && !e) return null
  return (f ? Number(f[1]) : 0) + (e ? Number(e[1]) : 0)
}
export function resolvePythonCommand(projectRoot) {
  const envPy = process.env.E2E_SUITE_PYTHON
  if (envPy) {
    try { if (fs.existsSync(envPy)) return envPy } catch {}
  }
  const relCandidates = process.platform === 'win32'
    ? ['.venv/Scripts/python.exe', 'venv/Scripts/python.exe', '.env/Scripts/python.exe']
    : ['.venv/bin/python', 'venv/bin/python', '.env/bin/python']
  for (const rel of relCandidates) {
    const full = path.join(projectRoot, rel)
    try { if (fs.existsSync(full)) return full } catch {}
  }
  for (const envDir of [process.env.VIRTUAL_ENV, process.env.CONDA_PREFIX]) {
    if (!envDir) continue
    const full = path.join(envDir, process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python')
    try { if (fs.existsSync(full)) return full } catch {}
  }
  return 'python'
}
export function hasUnittestFiles(projectRoot, allowEmpty = false) {
  const dirs = ['tests', 'test']
  let sawAnyPy = false
  const walk = (dir, depth) => {
    if (depth > 3) return false
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return false }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === '__pycache__' || e.name === '.venv' || e.name === 'venv') continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (walk(full, depth + 1)) return true
        continue
      }
      if (!e.name.endsWith('.py')) continue
      sawAnyPy = true
      if (NS_TEST_PY.test(e.name)) {
        const content = readSampleIfSource(full)
        if (content && (/\bunittest\b/.test(content) || TEST_SIGNATURES.py.test(content))) return true
      }
    }
    return false
  }
  for (const d of dirs) {
    const full = path.join(projectRoot, d)
    try { if (fs.existsSync(full) && fs.statSync(full).isDirectory() && walk(full, 0)) return true } catch {}
  }
  try {
    for (const f of fs.readdirSync(projectRoot)) {
      if (!NS_TEST_PY.test(f)) continue
      const full = path.join(projectRoot, f)
      const content = readSampleIfSource(full)
      if (content && (/\bunittest\b/.test(content) || TEST_SIGNATURES.py.test(content))) return true
    }
  } catch {}
  return allowEmpty && sawAnyPy
}
export function findUnrecognizedTests(projectRoot) {
  const found = []
  const seen = new Set()
  const scanDir = (dir, depth, insideTestDir) => {
    if (depth > 2 || found.length >= 20) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (found.length >= 20) return
      if (['node_modules', '.git', 'dist', 'build', 'coverage', '__pycache__', '.venv', 'venv', 'vendor'].includes(e.name)) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        const isT = insideTestDir || /^(tests?|spec|__tests__)$/i.test(e.name)
        const isCommonSrc = depth === 0 && /^(src|lib|app|packages?|pkg)$/i.test(e.name)
        if (depth === 0 && !isT && !isCommonSrc) continue
        if (isT && NS_EXEMPT.test(path.relative(projectRoot, full).replace(/\\/g, '/') + '/')) continue
        scanDir(full, depth + 1, isT)
        continue
      }
      if (!isCodePath(e.name)) continue
      const rel = path.relative(projectRoot, full).replace(/\\/g, '/')
      if (seen.has(rel)) continue
      const named = NS_TEST_JS.test(e.name) || NS_TEST_PY.test(e.name) || NS_TEST_GO.test(e.name) || NS_TEST_CS.test(e.name) || NS_TEST_CPP.test(e.name)
      if (named) { seen.add(rel); found.push(rel); continue }
      if (insideTestDir && !NS_PY_SPECIAL.test(e.name)) {
        const content = readSampleIfSource(full)
        if (content && looksLikeTestContent(content, e.name)) { seen.add(rel); found.push(rel) }
      }
    }
  }
  scanDir(projectRoot, 0, false)
  return found
}
export function selectUnittest(projectRoot, runnerScript) {
  const testIndex = (() => {
    const index = new Map()
    const walk = (dir, depth) => {
      if (depth > 6) return
      let entries = []
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (e.name === 'node_modules' || e.name === '.git' || e.name === '__pycache__' || e.name === '.venv' || e.name === 'venv') continue
        const full = path.join(dir, e.name)
        if (e.isDirectory()) { walk(full, depth + 1); continue }
        if (!/^(test_.*|.*_test)\.py$/.test(e.name)) continue
        const rel = path.relative(projectRoot, full).replace(/\\/g, '/')
        if (!index.has(e.name)) index.set(e.name, [])
        index.get(e.name).push(rel)
      }
    }
    for (const d of ['tests', 'test']) walk(path.join(projectRoot, d), 0)
    try {
      for (const f of fs.readdirSync(projectRoot)) {
        if (!/^(test_.*|.*_test)\.py$/.test(f)) continue
        if (!index.has(f)) index.set(f, [])
        index.get(f).push(f)
      }
    } catch {}
    return index
  })()

  return (_root, dirtyFiles) => {
    if (!dirtyFiles || !dirtyFiles.length) return null
    const targets = new Set()
    const testDirs = ['tests', 'test']
    for (const f of dirtyFiles) {
      const base = f.split('/').pop() || ''
      if (base === 'conftest.py' || base === '__init__.py' || (NS_TEST_PY.test(base) && !fs.existsSync(path.join(projectRoot, f)))) return null
      if (NS_TEST_PY.test(base)) { targets.add(f); continue }
      if (!base.endsWith('.py') || testDirs.includes(f.split('/')[0])) return null
      const stem = base.slice(0, -3)
      const found = ['test_' + stem + '.py', stem + '_test.py'].flatMap(name => testIndex.get(name) || [])
      if (!found.length) return null
      for (const file of found) targets.add(file)
    }
    if (!targets.size) return null
    const sorted = [...targets].sort()
    return {
      args: ['-X', 'utf8', runnerScript, '--root', '.', '--', ...sorted],
      targets: sorted,
      note: `${sorted.length} 个映射目标`,
    }
  }
}
export function extractFailureTail(out, failing = [], maxLen = 3000) {
  const cleaned = redactDiagnostic(stripAnsi(String(out || '')))
  if (cleaned.length <= maxLen) return cleaned
  const lines = cleaned.split(/\r?\n/)
  const blocks = []

  // 1) TAP (node --test) failure blocks
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*not ok \d+ - /.test(lines[i])) continue
    const start = i > 0 && /^\s*#\s*Subtest:/.test(lines[i - 1]) ? i - 1 : i
    let end = i + 1
    if (end < lines.length && /^\s+---\s*$/.test(lines[end])) {
      end++
      while (end < lines.length && end - i < 60) {
        if (/^\s+\.\.\.\s*$/.test(lines[end])) { end++; break }
        end++
      }
    }
    blocks.push(lines.slice(start, end).join('\n'))
    i = Math.max(i, end - 1)
  }

  // 2) pytest FAILURES / ERRORS + short test summary info
  if (!blocks.length) {
    const pyBlock = cleaned.match(/={5,}\s*(?:FAILURES|ERRORS)\s*={5,}[\s\S]*?(?=={5,}\s*short test summary info|\s*$)/)
    const pySummary = cleaned.match(/={5,}\s*short test summary info[\s\S]*$/)
    if (pyBlock) blocks.push(pyBlock[0].trim())
    if (pySummary) blocks.push(pySummary[0].trim())
  }

  // 3) unittest FAIL / ERROR blocks
  if (!blocks.length) {
    const utMatches = cleaned.match(/={10,}\r?\n(?:FAIL|ERROR):[\s\S]*?(?=\r?\n={10,}|\r?\n-{10,}\r?\nRan |\s*$)/g)
    if (utMatches?.length) blocks.push(...utMatches.map(s => s.trim()))
  }

  // 4) Generic / name-matched context windows fallback
  if (!blocks.length) {
    const needles = (Array.isArray(failing) ? failing : []).filter(Boolean).slice(0, 5)
    const ranges = []
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const hitName = needles.length && needles.some(n => line.includes(n))
      const hitMarker = /\b(?:AssertionError|Error:|FAILED|FAIL\s)|[✖×]/.test(line)
      if (!hitName && !hitMarker) continue
      const s = Math.max(0, i - 2)
      const e = Math.min(lines.length, i + 16)
      if (ranges.length && s <= ranges[ranges.length - 1][1]) {
        ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], e)
      } else {
        ranges.push([s, e])
      }
      if (ranges.length >= 6) break
    }
    for (const [s, e] of ranges) blocks.push(lines.slice(s, e).join('\n'))
  }

  if (!blocks.length) return cleaned.slice(-maxLen)

  const rawTail = cleaned.slice(-350)
  const hasSummary = /(?:^|\n)(?:#\s+tests\b|Ran\s+\d+\s+tests?|Tests:\s|\d+\s+(?:passed|failed))/m.test(rawTail)
  const summarySuffix = hasSummary ? '\n...\n' + rawTail.trim() : ''
  const bodyBudget = Math.max(200, maxLen - summarySuffix.length)
  const joined = blocks.join('\n...\n')
  const body = joined.length > bodyBudget ? joined.slice(0, bodyBudget - 20) + '\n... (truncated)' : joined
  return (body + summarySuffix).slice(0, maxLen)
}

export function pytestFailCount(out) {
  const line = out.trim().split(/\r?\n/).findLast(l => /\d+ (?:passed|failed|skipped|xfailed|xpassed|errors?)\b.*\bin \d/.test(l))
  if (line) {
    const failed = line.match(/(\d+)\s+failed\b/i)
    const errors = line.match(/(\d+)\s+errors?\b/i)
    return (failed ? Number(failed[1]) : 0) + (errors ? Number(errors[1]) : 0)
  }
  return testCount(out)
}
export function goFailCount(out) {
  const s = parseGoJson(out)
  if (s.structured) return s.failures.length > 0 ? s.failures.length : null
  const tests = (out.match(/^---\s+FAIL:\s+\S+/gm) || []).length
  const builds = (out.match(/^FAIL\s+\S+\s+\[(?:build|setup) failed\]/gm) || []).length
  const count = tests + builds
  return count > 0 ? count : null
}
export function dotnetFailCount(out) {
  const s = parseDotnetTrx(out)
  if (s.structured) return s.failures.length
  const blocks = [
    ...[...out.matchAll(/Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+),\s*Total:\s*(\d+)/gi)],
    ...[...out.matchAll(/失败:\s*(\d+)[,，]\s*通过:\s*(\d+)[,，]\s*已跳过:\s*(\d+)[,，]\s*总计:\s*(\d+)/g)],
  ]
  if (blocks.length) return blocks.reduce((n, m) => n + Number(m[1]), 0)
  return testCount(out)
}

export function detect(projectRoot, { allowEmpty = false } = {}) {
  const p = (f) => path.join(projectRoot, f)
  const read = (f) => { try { return fs.readFileSync(p(f), 'utf8') } catch { return '' } }
  const has = (f) => { try { return fs.existsSync(p(f)) } catch { return false } }
  const lsSafe = (d) => { try { return fs.readdirSync(d) } catch { return [] } }

  if (has('package.json')) {
    let pkg = {}
    try {
      const parsed = JSON.parse(read('package.json'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) pkg = parsed
    } catch {}
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') ? 'bun' : 'npm'
    const script = pkg.scripts && typeof pkg.scripts.test === 'string' ? pkg.scripts.test : ''
    const declared = pkg.e2eSuite && typeof pkg.e2eSuite.runner === 'string' ? pkg.e2eSuite.runner.trim() : ''
    // 包装脚本（如 node tools/run-tests.mjs 内部调 node --test）：读取包装脚本内容识别其内部测试运行器
    const wrapperScript = (() => {
      const m = script.match(/(?:^|\s)node\s+([^\s]+\.m?js)(?:\s|$)/)
      if (!m || /--test/.test(script)) return ''
      try { return fs.readFileSync(path.resolve(projectRoot, m[1]), 'utf8') } catch { return '' }
    })()
    const probeText = script + '\n' + wrapperScript
    if (script && !/no tests? configured|no test specified|placeholder/i.test(script)) {
      // 按 test 脚本实际使用的运行器选解析器（支持 e2eSuite.runner 显式声明与包装脚本）
      let runner = 'generic'
      if (['node-test', 'jest', 'vitest', 'mocha', 'pytest'].includes(declared)) runner = declared
      else if (/\bnode\s+--test\b|\bnode\s+-t\b|'--test'|"--test"/.test(probeText)) runner = 'node-test'
      else if (/\bjest\b/.test(probeText)) runner = 'jest'
      else if (/\bvitest\b/.test(probeText)) runner = 'vitest'
      else if (/\bmocha\b/.test(probeText)) runner = 'mocha'
      else if (has('jest.config.js') || has('jest.config.ts') || has('jest.config.cjs') || pkg.jest) runner = 'jest'
      else if (has('vitest.config.js') || has('vitest.config.ts') || has('vitest.config.mjs')) runner = 'vitest'
      else if (has('.mocharc.json') || has('.mocharc.js') || has('.mocharc.yml')) runner = 'mocha'
      const parser = { 'node-test': nodeFailures, jest: parseJest, vitest: parseVitest, mocha: parseMocha, pytest: parsePytest, generic: parseGeneric }[runner]
      // 仅宿主显式启用。存在生命周期脚本或自定义入口时始终使用包管理器。
      const native = process.env.E2E_SUITE_NODE_ENTRY === 'native' && pm === 'npm' &&
        script.trim() === 'node --test' && !pkg.scripts.pretest && !pkg.scripts.posttest &&
        !pkg.workspaces && !pkg.packageManager && !has('.npmrc') && !has('bun.lock') &&
        !has('node_modules/.bin/node') && !has('node_modules/.bin/node.cmd')
      return {
        runner,
        test: native ? {cmd:process.execPath,args:['--test']} :
          { cmd: pm, args: pm === 'npm' ? ['test', '--silent'] : ['run', 'test'] },
        ...(runner === 'node-test' ? { select: selectNode(projectRoot) }
          : runner === 'vitest' ? { select: selectVitest(projectRoot, pm) }
          : runner === 'jest' ? { select: selectJest(projectRoot, pm) }
          : selectMonorepoAffected(projectRoot) ? { select: selectMonorepoAffected(projectRoot) }
          : {}),
        parse: (o) => parser(stripAnsi(o)),
        failCount: runner === 'node-test' ? nodeFailCount : runner === 'vitest' ? vitestFailCount : runner === 'jest' ? jestFailCount : runner === 'pytest' ? pytestFailCount : testCount,
      }
    }
  }
  if (/(^\s*pytest|python_requires.*pytest|\bpytest\b)/m.test(read('pyproject.toml')) || /\bpytest\b/.test(read('requirements.txt'))
      || has('pytest.ini') || has('tox.ini') || (has('setup.cfg') && /pytest/.test(read('setup.cfg')))) {
    let hasTests = has('tests')
    try { hasTests = hasTests || fs.readdirSync(projectRoot).some(f => f.startsWith('test_') && f.endsWith('.py')) } catch {}
    if (hasTests || allowEmpty) {
      return { runner: 'pytest', test: { cmd: resolvePythonCommand(projectRoot), args: ['-m', 'pytest', '-vv', '--no-header', '-rf'] },
        select: selectPytest(projectRoot),
        parse: (o) => parsePytest(stripAnsi(o)),
        failCount: pytestFailCount }
    }
  }
  if (hasUnittestFiles(projectRoot, allowEmpty)) {
    return {
      runner: 'unittest',
      test: { cmd: resolvePythonCommand(projectRoot), args: ['-X', 'utf8', UNITTEST_RUNNER_PATH, '--root', '.'] },
      select: selectUnittest(projectRoot, UNITTEST_RUNNER_PATH),
      parse: (o) => parseUnittest(stripAnsi(o)),
      failCount: unittestFailCount,
    }
  }
  if (has('Cargo.toml')) return { runner: 'cargo', test: { cmd: 'cargo', args: ['test'] },
    parse: (o) => parseCargo(stripAnsi(o)), failCount: testCount }
  if (has('go.mod')) return { runner: 'gotest', test: { cmd: 'go', args: ['test', '-v', '-json', './...'] },
    select: selectGo(projectRoot),
    parse: (o) => parseGo(stripAnsi(o)), failCount: goFailCount }
  const sln = lsSafe(projectRoot).find(f => /\.slnx?$/i.test(f))
  if (sln) return { runner: 'dotnet', test: { cmd: 'dotnet', args: ['test', sln, '--nologo', '-v', 'q'] },
    parse: (o) => parseDotnet(stripAnsi(o)), failCount: dotnetFailCount }
  const csproj = lsSafe(projectRoot).find(f => f.endsWith('.csproj') && /Microsoft\.NET\.Test\.Sdk|xunit|nunit|MSTest/i.test(read(f)))
  if (csproj) return { runner: 'dotnet', test: { cmd: 'dotnet', args: ['test', csproj, '--nologo', '-v', 'q'] },
    parse: (o) => parseDotnet(stripAnsi(o)), failCount: dotnetFailCount }
  if (has('CMakeLists.txt') && has('build') && /add_executable\(\s*unit_tests/.test(read('CMakeLists.txt'))) {
    let cmakeBin = 'cmake'
    try {
      const m = read(path.join('build', 'CMakeCache.txt')).match(/^CMAKE_COMMAND:INTERNAL=(.+)$/m)
      if (m) {
        const candidate = m[1].replace(/\r/g, '').trim()
        const resolvedRoot = path.resolve(projectRoot)
        const resolvedCand = path.resolve(candidate)
        const isSafeName = /^cmake(?:\.exe)?$/i.test(path.basename(candidate))
        const isUnc = /^[\\/]{2}/.test(candidate)
        const inRepo = resolvedCand === resolvedRoot || resolvedCand.startsWith(resolvedRoot + path.sep)
        if (isSafeName && !isUnc && !inRepo && !/[\r\n\0]/.test(candidate)) cmakeBin = candidate
      }
    } catch {}
    const exeCandidates = ['build/Release/unit_tests.exe', 'build/Debug/unit_tests.exe', 'build/unit_tests']
      .map(x => p(x)).filter(x => fs.existsSync(x))
    if (exeCandidates.length) {
      const chosen = exeCandidates[0]
      const buildConfig = /[\\/]Debug[\\/]/i.test(chosen) ? 'Debug' : 'Release'
      return { runner: 'unit_tests_ex',
        build: [{ cmd: cmakeBin, args: ['--build', 'build', '--target', 'unit_tests', '--config', buildConfig], timeout: 360_000 }],
        test: { cmd: chosen, args: [], timeout: 240_000 },
        parse: (o) => parseUnitTests(stripAnsi(o)), failCount: testCount }
    }
  }
  const mk = read('Makefile') || read('makefile')
  if (/^test\s*:/m.test(mk)) return { runner: 'make', test: { cmd: 'make', args: ['test'] },
    parse: (o) => parseGeneric(stripAnsi(o)), failCount: testCount }
  return null
}

export function quoteCmdArg(arg) {
  const s = String(arg)
  if (/[\r\n\0]/.test(s)) throw Error('命令参数包含非法控制字符')
  if (/^[A-Za-z0-9._:/\\=-]+$/.test(s)) return s
  return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1').replace(/%/g, '"^%"') + '"'
}

export function isSharedConfigEdit(files, projectRoot = null, baseRef = 'HEAD') {
  return files.some(f => {
    const base = path.basename(f)
    if (base === 'package.json') {
      return !projectRoot || isPackageJsonSemanticChange(projectRoot, f, baseRef)
    }
    return MANIFEST.has(base) || /^(?:vitest|jest|vite|tsconfig|jsconfig|babel|setup)\.config\./i.test(base) ||
      /(?:^|\/)(?:setupTests?|vitest\.setup|jest\.setup)\.[cm]?[jt]sx?$/i.test(f)
  })
}

export function selectVitest(projectRoot, _pm) {
  return (_root, dirtyFiles) => {
    if (!dirtyFiles?.length || isSharedConfigEdit(dirtyFiles, projectRoot)) return null
    const binName = process.platform === 'win32' ? 'vitest.cmd' : 'vitest'
    const localBin = path.join(projectRoot, 'node_modules', '.bin', binName)
    if (!fs.existsSync(localBin)) return null
    const safeFiles = dirtyFiles.filter(f => !f.startsWith('-') && !/[\0\r\n]/.test(f) && fs.existsSync(path.join(projectRoot, f)))
    if (!safeFiles.length) return null
    if (safeFiles.length > 20) {
      return {
        cmd: localBin,
        args: ['run', '--changed', 'HEAD', '--passWithNoTests'],
        targets: [...safeFiles].sort(),
        note: `Vitest 原生 --changed HEAD（${safeFiles.length} 个变更文件）`,
        nativeDelegated: 'vitest',
      }
    }
    return {
      cmd: localBin,
      args: ['run', '--related', '--passWithNoTests', ...safeFiles],
      targets: [...safeFiles].sort(),
      note: `Vitest 原生 --related（${safeFiles.length} 个变更文件）`,
      nativeDelegated: 'vitest',
    }
  }
}

export function selectJest(projectRoot, _pm) {
  return (_root, dirtyFiles) => {
    if (!dirtyFiles?.length || isSharedConfigEdit(dirtyFiles, projectRoot)) return null
    const binName = process.platform === 'win32' ? 'jest.cmd' : 'jest'
    const localBin = path.join(projectRoot, 'node_modules', '.bin', binName)
    if (!fs.existsSync(localBin)) return null
    const safeFiles = dirtyFiles.filter(f => !f.startsWith('-') && !/[\0\r\n]/.test(f) && fs.existsSync(path.join(projectRoot, f)))
    if (!safeFiles.length) return null
    if (safeFiles.length > 20) {
      return {
        cmd: localBin,
        args: ['--onlyChanged', '--passWithNoTests'],
        targets: [...safeFiles].sort(),
        note: `Jest 原生 --onlyChanged（${safeFiles.length} 个变更文件）`,
        nativeDelegated: 'jest',
      }
    }
    return {
      cmd: localBin,
      args: ['--findRelatedTests', '--passWithNoTests', ...safeFiles],
      targets: [...safeFiles].sort(),
      note: `Jest 原生 --findRelatedTests（${safeFiles.length} 个变更文件）`,
      nativeDelegated: 'jest',
    }
  }
}

export function selectMonorepoAffected(projectRoot) {
  const hasNx = fs.existsSync(path.join(projectRoot, 'nx.json'))
  const hasTurbo = fs.existsSync(path.join(projectRoot, 'turbo.json'))
  if (hasNx) {
    const bin = path.join(projectRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'nx.cmd' : 'nx')
    if (fs.existsSync(bin)) {
      return (_root, dirtyFiles) => {
        if (!dirtyFiles?.length || isSharedConfigEdit(dirtyFiles, projectRoot)) return null
        return { cmd: bin, args: ['affected', '-t', 'test'], targets: [...dirtyFiles].sort(), note: 'Nx 原生 affected -t test', nativeDelegated: 'nx' }
      }
    }
  }
  if (hasTurbo) {
    const bin = path.join(projectRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'turbo.cmd' : 'turbo')
    if (fs.existsSync(bin)) {
      return (_root, dirtyFiles) => {
        if (!dirtyFiles?.length || isSharedConfigEdit(dirtyFiles, projectRoot)) return null
        return { cmd: bin, args: ['run', 'test', '--filter=...[HEAD]'], targets: [...dirtyFiles].sort(), note: 'Turbo 原生 --filter=...[HEAD]', nativeDelegated: 'turbo' }
      }
    }
  }
  return null
}

// ── TIA 影响面选择（Datadog/mabl 口径：只跑受影响；映射不全 → 安全侧全量，只多跑不漏跑）──
// 脏文件为空 → 返回 null（调用方退回全量）。映射失败/共享面命中 → null（全量）。
export function selectPytest(projectRoot) {
  // 递归收集 tests/ 树下的测试文件（支持 tests/unit/、tests/api/ 等分层命名空间）
  const testIndex = (() => {
    const index = new Map()   // test_<module>.py 文件名 → 相对路径
    const walk = (dir, depth) => {
      if (depth > 6) return
      let entries = []
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (e.name === 'node_modules' || e.name === '.git' || e.name === '__pycache__') continue
        const full = path.join(dir, e.name)
        if (e.isDirectory()) { walk(full, depth + 1); continue }
        if (!/^(test_.*|.*_test)\.py$/.test(e.name)) continue
        const rel = path.relative(projectRoot, full).replace(/\\/g, '/')
        if (!index.has(e.name)) index.set(e.name, [])
        index.get(e.name).push(rel)
      }
    }
    for (const d of ['tests', 'test']) walk(path.join(projectRoot, d), 0)
    return index
  })()

  return (_root, dirtyFiles) => {
    if (!dirtyFiles || !dirtyFiles.length) return null
    const targets = new Set()
    const testDirs = ['tests', 'test']
    for (const f of dirtyFiles) {
      const base = f.split('/').pop() || ''
      if (base === 'conftest.py' || base === '__init__.py' || (NS_TEST_PY.test(base) && !fs.existsSync(path.join(projectRoot, f)))) return null
      if (NS_TEST_PY.test(base)) { targets.add(f); continue }
      if (!base.endsWith('.py') || testDirs.includes(f.split('/')[0])) return null
      const stem = base.slice(0, -3)
      const found = ['test_' + stem + '.py', stem + '_test.py'].flatMap(name => testIndex.get(name) || [])
      if (!found.length) return null
      for (const file of found) targets.add(file)
    }
    if (!targets.size) return null
    return { args: ['-m', 'pytest', '-vv', '--no-header', '-rf', '--', ...[...targets].sort()], targets: [...targets].sort(), note: `${targets.size} 个映射目标` }
  }
}
export function countNodeTestFiles(projectRoot, stopAt) {
  let count = 0
  const walk = (dir, depth) => {
    if (depth > 6 || count > stopAt) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (count > stopAt) return
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist' || e.name === 'build' || e.name === 'coverage') continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) { walk(full, depth + 1); continue }
      if (NS_TEST_JS.test(e.name)) count++
    }
  }
  walk(projectRoot, 0)
  return count
}
export function selectNode(projectRoot) {
  return (_root, dirtyFiles, gitSnap = null) => {
    if (!dirtyFiles || !dirtyFiles.length) return null
    if (!isSafeNodeSubsetEntry(projectRoot)) return null
    const mapped = nodeTargets(projectRoot, dirtyFiles, gitSnap)
    if (mapped?.length) {
      return {
        cmd: process.execPath,
        args: ['--test', ...mapped.map(f => './' + f)],
        targets: mapped,
        note: `${mapped.length} 个映射目标`,
      }
    }
    const transitive = collectSmartNodeTargets(projectRoot, dirtyFiles, { mode: 'transitive', maxRatio: 0.6, gitSnap })
    if (transitive?.targets?.length) return transitive
    if (dirtyFiles.every(f => {
      const base = f.split('/').pop() || ''
      return NS_TEST_JS.test(base) && isSafeTargetRel(projectRoot, f)
    })) {
      const targets = [...new Set(dirtyFiles)].sort()
      const total = countNodeTestFiles(projectRoot, targets.length)
      if (targets.length < total) {
        return {
          cmd: process.execPath,
          args: ['--test', ...targets.map(f => './' + f)],
          targets,
          note: `${targets.length} 个改动测试文件`,
        }
      }
    }
    return null
  }
}
export function selectGo(projectRoot) {
  return (_root, dirtyFiles) => {
    if (!dirtyFiles || !dirtyFiles.length) return null
    const pkgs = new Set()
    for (const f of dirtyFiles) {
      if (/\.go$/.test(f) && !f.startsWith('vendor/')) pkgs.add('./' + (f.split('/').slice(0, -1).join('/') || '.'))
      else return null // 非 .go 改动（go.mod/配置）→ 全量
    }
    if (!pkgs.size) return null
    return { args: ['test', '-v', '-json', ...[...pkgs].map(x => x === './.' ? './' : x).sort()], note: `${pkgs.size} 个包` }
  }
}

export function isSafeTargetRel(projectRoot, f) {
  if (typeof f !== 'string' || !f || f.startsWith('-') || path.isAbsolute(f) || /[\\\0\r\n]/.test(f)) return false
  const parts = f.split('/')
  if (parts.some(p => !p || p === '.' || p === '..')) return false
  const abs = path.resolve(projectRoot, f)
  const root = path.resolve(projectRoot)
  return abs.startsWith(root + path.sep) && fs.existsSync(abs)
}

export function isPackageJsonSemanticChange(projectRoot, relPath, baseRef = 'HEAD') {
  if (!projectRoot || !relPath) return true
  try {
    const abs = path.join(projectRoot, relPath)
    if (!fs.existsSync(abs)) return true
    const curRaw = fs.readFileSync(abs, 'utf8')
    const curParsed = JSON.parse(curRaw.replace(/^\uFEFF/, ''))
    if (!curParsed || typeof curParsed !== 'object' || Array.isArray(curParsed)) return true
    const baseRes = spawnSync('git', ['--no-optional-locks', 'show', `${baseRef}:./${relPath.replace(/\\/g, '/')}`], {
      cwd: projectRoot,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    })
    if (baseRes.status !== 0 || typeof baseRes.stdout !== 'string') return true
    const baseParsed = JSON.parse(baseRes.stdout.replace(/^\uFEFF/, ''))
    if (!baseParsed || typeof baseParsed !== 'object' || Array.isArray(baseParsed)) return true
    return semanticPackageJsonHash(curRaw) !== semanticPackageJsonHash(baseRes.stdout)
  } catch {
    return true
  }
}
