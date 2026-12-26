import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const probe = fileURLToPath(new URL('./node-evidence.cjs', import.meta.url)).replaceAll('\\', '/')

// 保留项目自己的包管理器、参数、测试范围。默认 Node 隔离模式下每个文件有独立工作进程。
import { safeRmSync } from './project-store.mjs'

function canonicalPath(p) {
  let resolved = path.resolve(p)
  try { resolved = fs.realpathSync.native(resolved) } catch {
    try { resolved = fs.realpathSync(resolved) } catch {}
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function observeNode(execute, replay = false, hooks = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-node-'))
  const trace = path.join(dir, 'files.jsonl')
  const casesFile = trace + '.cases'
  const options = process.env.NODE_OPTIONS || ''
  const start = Date.now()
  if (typeof hooks?.onTrace === 'function') {
    try { hooks.onTrace(casesFile) } catch {}
  }
  try {
    // L5 needs runner events with source locations. A loaded file and a bare name are insufficient.
    const stdoutReporter = replay ? 'spec' : 'tap'
    const reporter = ` --test-reporter=${stdoutReporter} --test-reporter-destination=stdout` +
      ' --test-reporter=' +
      new URL('./case-reporter.mjs', import.meta.url).href + ' --test-reporter-destination=' + JSON.stringify(casesFile.replaceAll('\\','/'))
    const result = execute({
      NODE_OPTIONS: (options + ' --require ' + JSON.stringify(probe) + reporter).trim(),
      // Keep the inherited NODE_OPTIONS (which already includes git-write-guard via guardEnvironment) for
      // grandchild processes, while node-evidence strips only its own probe/trace before spawning further work.
      E2E_GATE_NODE_OPTIONS: options,
      E2E_GATE_TRACE: trace,
    })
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
    return { ...result, files, timing }
  } finally {
    safeRmSync(dir)
  }
}

const clean = s => s.replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
const sum = (s, re) => {
  const counts = [...s.matchAll(re)]
  return counts.length ? counts.reduce((n, m) => n + Number(m[1]), 0) : null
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
  if (runner === 'node-test' && Array.isArray(caseEvents) && caseEvents.length) {
    return new Set(caseEvents.filter(e => e && e.outcome === 'passed').map(e => e.name))
  }
  return passedNames(runner, output)
}

export function observedFailureNames(runner, output, caseEvents, status) {
  if (runner === 'node-test' && Array.isArray(caseEvents) && caseEvents.length) {
    const names = caseEvents.filter(e => e && e.outcome === 'failing').map(e => e.name)
    if (names.length || status === 0) return [...new Set(names)]
  }
  return nodeFailures(output).map(x => x.name)
}

export function passedNames(runner, output) {
  const out = clean(output)
  if (runner === 'pytest') {
    return new Set([...out.matchAll(/^(\S+::.+?)\s+PASSED(?:\s|$)/gm)].map(m => m[1]))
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
  } else if (runner === 'pytest') {
    const summaryLine = out.trim().split(/\r?\n/).findLast(l => /\d+ (?:passed|failed|skipped|xfailed|xpassed|errors?)\b.*\bin \d/.test(l))
    if (result.status === 5 || /(?:^|\n)=+.*no tests ran in \d/i.test(out) || (!summaryLine && /^\s*no tests ran\b/im.test(out))) total = 0
    else if (summaryLine) {
      total = sum(summaryLine, /(\d+) (?:passed|failed|skipped|xfailed|xpassed|errors?)\b/g)
      // xfailed cases are expected failures, not verified passes; treat them like skipped for zero-verified detection.
      skipped = (sum(summaryLine, /(\d+) skipped\b/g) || 0) + (sum(summaryLine, /(\d+) xfailed\b/g) || 0)
    }
    const seen = new Set(out.split(/\r?\n/).filter(l => l.includes('::')).map(l => l.split('::')[0].replaceAll('\\', '/')))
    missing = expected.filter(f => !seen.has(f))
  } else if (runner === 'vitest') {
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
  } else if (runner === 'jest') {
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
  } else if (runner === 'gotest') {
    const passCount = (out.match(/^---\s+PASS:\s+/gm) || []).length
    const failCount = (out.match(/^---\s+FAIL:\s+/gm) || []).length
    const skipCount = (out.match(/^---\s+SKIP:\s+/gm) || []).length
    if (passCount + failCount + skipCount > 0) {
      total = passCount + failCount + skipCount
      skipped = skipCount
    } else {
      if (/\[no test files\]|no packages to test|no tests to run/i.test(out)) total = 0
    }
  } else if (runner === 'cargo') {
    const lines = [...out.matchAll(/^test result: \w+\.\s+(\d+) passed;\s+(\d+) failed;\s+(\d+) ignored/gm)]
    if (lines.length) {
      skipped = lines.reduce((n,m)=>n+Number(m[3]),0)
      total = skipped + lines.reduce((n,m)=>n+Number(m[1])+Number(m[2]),0)
    }
  } else if (runner === 'mocha') {
    const executed = sum(out, /^\s*(\d+) (?:passing|failing)\b/gm)
    skipped = sum(out, /^\s*(\d+) pending\b/gm) || 0
    if (executed !== null || skipped) total = (executed || 0) + skipped
  } else if (runner === 'unit_tests_ex') {
    total = (out.match(/^\[(?:PASS|FAIL)\]\s+\S/gm) || []).length || null
  } else if (runner === 'dotnet') {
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
