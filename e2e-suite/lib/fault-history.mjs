import fs from 'node:fs'
import path from 'node:path'
import { git, hash } from './fs-utils.mjs'
import { projectDir, publish } from './store-primitives.mjs'
import { expected } from './behavior-plan.mjs'

const clean = s => s.replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
const revision = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function isPrimitive(v) {
  return v === null || typeof v === 'boolean' || typeof v === 'string' || Number.isSafeInteger(v)
}

function parseJsonArgs(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  let text = trimmed
  if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))) {
    text = text.slice(1, -1)
  }
  if (!text.startsWith('[') || !text.endsWith(']')) return null
  try {
    const parsed = JSON.parse(text)
    if (Array.isArray(parsed) && parsed.length >= 1 && parsed.length <= 3 && parsed.every(isPrimitive)) {
      return parsed
    }
  } catch { /* 非合法参数数组 */ }
  return null
}

function parseInputArg(text, tagged) {
  if (tagged) {
    const unquoted = text.trim().replace(/^(['"])(.*)\1$/, '$2')
    if (!unquoted.startsWith('e2e-input=')) return null
    return parseJsonArgs(unquoted.slice('e2e-input='.length))
  }
  const json = parseJsonArgs(text)
  if (json) return json
  const inputMatch = /^"?input (-?\d+)"?$/.exec(text.trim())
  if (inputMatch) {
    const n = Number(inputMatch[1])
    if (Number.isSafeInteger(n)) return [n]
  }
  return null
}

function extractNodeFault(out, testName, tagged) {
  // 匹配 TAP `not ok N - <testName>` 或 spec `✖ <testName>` 块。
  // spec 报告器会在顶部摘要和底部 `failing tests:` 各打印一次用例名，需跳过空摘要块。
  const lines = out.split(/\r?\n/)
  const escaped = testName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const startRe = new RegExp('^\\s*(?:not ok \\d+ - |[✖✗✕×]\\s+)' + escaped + '(?:\\s*\\([\\d.]+\\s*(?:ms|s|m|h)\\))?\\s*$')
  for (let startIdx = 0; startIdx < lines.length; startIdx++) {
    if (!startRe.test(lines[startIdx])) continue
    const block = []
    for (let i = startIdx + 1; i < lines.length && block.length < 40; i++) {
      const line = lines[i]
      if (/^\s*(?:not ok \d+ - |ok \d+ - |[✔✓✖✗✕×]\s+|#\s+tests\s+|ℹ\s+tests\s+)/.test(line)) break
      block.push(line)
    }
    const text = block.join('\n')
    if (!/\bERR_ASSERTION\b|\bAssertionError\b/.test(text)) continue

    let args = null
    const errLine = block.find(l => /^\s*(?:error|message):\s*/.test(l) || /AssertionError \[ERR_ASSERTION\]:/.test(l))
    if (errLine) {
      const afterColon = errLine.replace(/^\s*(?:error|message):\s*/, '').replace(/^.*AssertionError \[ERR_ASSERTION\]:\s*/, '').trim()
      // TAP 用 YAML 文字块输出带差异详情的断言。只读紧随其后的第一行。
      const message = /^\|[-+]?$/.test(afterColon) ? block[block.indexOf(errLine)+1]?.trim() : afterColon
      if (message) args = parseInputArg(message, tagged)
    }
    if (!args) continue

    const actualMatch = /^\s*actual:\s*(.+?),?\s*$/m.exec(text)
    const expectedMatch = /^\s*expected:\s*(.+?),?\s*$/m.exec(text)
    return {
      args,
      ...(actualMatch ? { actual: actualMatch[1].trim() } : {}),
      ...(expectedMatch ? { expected: expectedMatch[1].trim() } : {}),
    }
  }
  return null
}

function extractPytestFault(out, testName, tagged) {
  const shortName = testName.split('::').at(-1)
  if (!shortName) return null
  const escaped = shortName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const headerRe = new RegExp('^_+\\s+' + escaped + '\\s+_+$', 'gm')
  const headerMatch = headerRe.exec(out)
  if (headerMatch && !headerRe.test(out)) {
    const after = out.slice(headerMatch.index + headerMatch[0].length)
    const nextSection = after.search(/^(?:_+|\=+)\s+.+?\s+(?:_+|\=+)$/m)
    const section = nextSection >= 0 ? after.slice(0, nextSection) : after
    // 生成测试的 json.loads(...) 单行可能超过数万字节，AssertionError 总是位于该失败块尾部。
    const block = section.length > 16384 ? section.slice(-16384) : section
    const assertLines = [...block.matchAll(/^E\s+AssertionError:\s*(.+)$/gm)]
    for (const m of assertLines) {
      const msg = m[1].trim()
      const args = parseInputArg(msg, tagged)
      if (args) return { args }
    }
  }
  const fullEscaped = testName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const summaryRe = new RegExp('^FAILED\\s+' + fullEscaped + '\\s+-\\s+AssertionError:\\s*(.+)$', 'm')
  const sm = summaryRe.exec(out)
  if (sm) {
    const msg = sm[1].trim()
    const args = parseInputArg(msg, tagged)
    if (args) return { args }
  }
  return null
}

// 仅在存在明确断言错误和可解析输入参数时登记故障证据；绝不猜测或伪造输入。
export function extractFaultEvidence(runner, output, failedTests, task) {
  if (!output || !Array.isArray(failedTests) || !failedTests.length) return []
  const out = clean(output)
  const records = []
  const seen = new Set()
  for (const testName of failedTests) {
    const added = task.added?.find(a => a.test === testName)
    if (!added?.method || !added.file) continue
    const {method,file,taggedInputs} = added
    const parsed = runner === 'node-test' ? extractNodeFault(out, testName, taggedInputs)
      : runner === 'pytest' ? extractPytestFault(out, testName, taggedInputs) : null
    if (!parsed) continue
    const rule = task.rules?.[testName]
    if (rule && rule.method === method) {
      try { parsed.expected = expected(rule, parsed.args) } catch { continue }
    }
    const key = method + '\0' + JSON.stringify(parsed.args)
    if (seen.has(key)) continue
    seen.add(key)
    records.push({
      test: testName,
      file,
      method,
      entry: added?.via || method.split('#')[0],
      args: parsed.args,
      ...(parsed.expected !== undefined ? { expected: parsed.expected } : {}),
      ...(parsed.actual !== undefined ? { actual: parsed.actual } : {}),
    })
    if (records.length >= 16) break
  }
  return records
}

const directory = (root, baselineId) => path.join(projectDir(root), 'faults', baselineId)

export function recordFaultInputs(root, baselineId, commit, faultRecords, fixedRun) {
  if (!baselineId || !revision.test(commit) || !Array.isArray(faultRecords) || !faultRecords.length) return 0
  const dir = directory(root, baselineId)
  let written = 0
  for (const rec of faultRecords) {
    if (!rec?.method || !Array.isArray(rec.args) || !rec.failedRun || !rec.blobs?.length || !rec.file) continue
    const payload = {
      commit,
      method: rec.method,
      entry: rec.entry || rec.method.split('#')[0],
      file: rec.file,
      blobs: rec.blobs,
      args: rec.args,
      ...(rec.expected !== undefined ? { expected: rec.expected } : {}),
      failedRun: rec.failedRun,
      fixedRun,
    }
    const name = commit + '-' + hash(JSON.stringify(payload)) + '.json'
    const dest = path.join(dir, name)
    if (fs.existsSync(dest)) continue
    try {
      publish(dir, name, payload)
      written++
    } catch (e) {
      if (!fs.existsSync(dest)) throw e
    }
  }
  return written
}

// 严格按当前提交祖先血缘继承故障输入；兄弟分支或未知提交绝不串用。
export function inheritedFaults(root, baseline, head, filter = null) {
  if (!baseline?.id || !revision.test(head) || !revision.test(baseline.commit)) return []
  const dir = directory(root, baseline.id)
  if (!fs.existsSync(dir)) return []
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
  if (!files.length) return []

  const lineage = new Set([head, baseline.commit])
  const commitOrder = new Map([[head, 0]])
  let orderIdx = 1
  if (head !== baseline.commit && files.some(f => !lineage.has(f.split('-')[0]))) {
    for (const id of git(root, '--no-replace-objects', 'rev-list', head, '^' + baseline.commit).trim().split('\n')) {
      const sha = id.trim()
      if (sha) {
        lineage.add(sha)
        if (!commitOrder.has(sha)) commitOrder.set(sha, orderIdx++)
      }
    }
  }
  if (!commitOrder.has(baseline.commit)) commitOrder.set(baseline.commit, orderIdx)

  // Sort candidates by NEWEST commit first (not hex SHA order!) so newer expectations
  // shadow obsolete ones and the 64-item cap never evicts recent faults.
  const candidates = []
  const filesByCommit = new Map()
  for (const file of files) {
    const commit = file.split('-')[0]
    if (!revision.test(commit) || !lineage.has(commit) || head === commit) continue
    let data
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
    } catch { continue }
    if (data?.commit !== commit || !data.method || !Array.isArray(data.args) ||
        typeof data.file !== 'string' || !Array.isArray(data.blobs)) continue
    const expectedName = commit + '-' + hash(JSON.stringify(data)) + '.json'
    if (file !== expectedName) continue
    if (filter?.methodIds && !filter.methodIds.has(data.method)) continue
    if (filter?.method && data.method !== filter.method) continue
    if (filter?.entry && data.entry !== filter.entry) continue
    candidates.push({ file, commit, data, order: commitOrder.get(commit) ?? Number.MAX_SAFE_INTEGER })
    if (!filesByCommit.has(commit)) filesByCommit.set(commit, new Set())
    filesByCommit.get(commit).add(data.file)
  }
  candidates.sort((a, b) => a.order - b.order || b.file.localeCompare(a.file))

  // Batch object checks per commit (1 git subprocess per commit instead of 1 per file).
  const objectsByCommit = new Map()
  for (const [commit, fileSet] of filesByCommit) {
    const ids = git(root, '--no-replace-objects', '--literal-pathspecs', 'rev-list', '--objects',
      '--no-object-names', head, '^' + commit, '--', ...fileSet).trim().split(/\r?\n/).filter(Boolean)
    objectsByCommit.set(commit, new Set(ids))
  }

  const results = []
  const seen = new Set()
  for (const { commit, data } of candidates) {
    const key = JSON.stringify([data.method, data.entry, data.args])
    if (seen.has(key)) continue
    const objSet = objectsByCommit.get(commit)
    if (!objSet || !data.blobs.some(id => objSet.has(id))) continue
    seen.add(key)
    results.push(data)
    if (results.length >= 64) break
  }
  return results
}
