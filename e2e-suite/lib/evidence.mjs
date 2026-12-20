import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const probe = fileURLToPath(new URL('./node-evidence.cjs', import.meta.url)).replaceAll('\\', '/')

// 保留项目自己的包管理器、参数、测试范围。默认 Node 隔离模式下每个文件有独立工作进程。
export function observeNode(execute) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-node-'))
  const trace = path.join(dir, 'files.jsonl')
  const options = process.env.NODE_OPTIONS || ''
  const start = Date.now()
  try {
    const result = execute({
      NODE_OPTIONS: (options + ' --require ' + JSON.stringify(probe)).trim(),
      E2E_GATE_NODE_OPTIONS: options,
      E2E_GATE_TRACE: trace,
    })
    const end = Date.now()
    const records = fs.existsSync(trace)
      ? fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
      : []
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
    return { ...result, files, timing }
  } finally {
    fs.rmSync(trace+'.end',{force:true})
    fs.rmSync(trace, { force: true })
    fs.rmdirSync(dir)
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

export function passedNames(runner, output) {
  const out = clean(output)
  if (runner === 'pytest') {
    return new Set([...out.matchAll(/^(\S+::.+?)\s+PASSED(?:\s|$)/gm)].map(m => m[1]))
  }
  if (runner === 'gotest') {
    return new Set([...out.matchAll(/^---\s+PASS:\s+(\S+)/gm)].map(m => m[1]))
  }
  if (runner === 'dotnet') {
    return new Set([...out.matchAll(/^\s*Passed\s+(\S+)/gm)].map(m => m[1]))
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
    const seen = new Set(result.files || [])
    missing = expected.filter(file => {
      try { return !seen.has(fs.realpathSync(path.join(root, file))) }
      catch { return true } // 测试运行期间文件发生了变化
    })
  } else if (runner === 'pytest') {
    if (result.status === 5 || /no tests ran/.test(out)) total = 0
    else {
      const line = out.trim().split(/\r?\n/).findLast(l => /\d+ (?:passed|failed|skipped|xfailed|xpassed|errors?)\b.*\bin \d/.test(l))
      if (line) {
        total = sum(line, /(\d+) (?:passed|failed|skipped|xfailed|xpassed|errors?)\b/g)
        skipped = sum(line, /(\d+) skipped\b/g) || 0
      }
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
      const okPkgs = (out.match(/^ok\s+\S+/gm) || []).length
      const failPkgs = (out.match(/^FAIL\s+\S+/gm) || []).length
      if (okPkgs + failPkgs > 0) total = okPkgs + failPkgs
      else if (/\[no test files\]|no packages to test/i.test(out)) total = 0
    }
  } else if (runner === 'dotnet') {
    const en = out.match(/Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+),\s*Total:\s*(\d+)/i)
    const zh = out.match(/失败:\s*(\d+)[,，]\s*通过:\s*(\d+)[,，]\s*已跳过:\s*(\d+)[,，]\s*总计:\s*(\d+)/)
    const m = en || zh
    if (m) {
      total = Number(m[4])
      skipped = Number(m[3])
    } else if (/no test is available|Total:\s*0\b|总计:\s*0\b/i.test(out)) {
      total = 0
    }
  } else if (/\b(?:no tests (?:found|ran)|0 tests?, 0 assertions)\b/i.test(out)) total = 0
  const evidence = { total, skipped, missing }
  if (total === 0 || (total !== null && total <= skipped)) return { evidence, issue: 'no-tests-executed' }
  if (missing.length) return { evidence, issue: 'tests-not-discovered' }
  if (total === null && result.status === 0 && ['node-test', 'pytest', 'vitest', 'jest'].includes(runner)) {
    return { evidence, issue: 'missing-test-summary' }
  }
  return { evidence }
}
