/**
 * Structured output parsers for test runners (eliminates brittle locale-dependent regexes).
 *
 * Supports:
 *   - Go:     `go test -json` NDJSON
 *   - Vitest: `--reporter=json` JSON
 *   - Jest:   `--json` JSON
 *   - Mocha:  `--reporter=json` JSON
 *   - pytest: `--junitxml=<file>` JUnit XML
 *   - .NET:   `--logger trx` TRX XML
 *
 * Every parser returns `{ structured: false }` when input does not match that
 * structured format so callers can fall back cleanly to legacy text parsing.
 */

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, n) => String.fromCodePoint(parseInt(n, 16)))
}

function parseXmlAttrs(attrText) {
  const attrs = Object.create(null)
  for (const m of String(attrText || '').matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[m[1]] = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3])
  }
  return attrs
}

export function parseGoJson(out) {
  const lines = String(out || '').split(/\r?\n/).filter(l => l.trim().startsWith('{'))
  if (!lines.length) return { structured: false }
  const events = []
  for (const line of lines) {
    try {
      const obj = JSON.parse(line)
      if (obj && typeof obj === 'object' && typeof obj.Action === 'string') {
        events.push(obj)
      }
    } catch {
      return { structured: false }
    }
  }
  if (!events.length) return { structured: false }
  const failures = []
  const passed = []
  const seenFail = new Set()
  const seenPass = new Set()
  let skipped = 0
  let total = 0
  for (const ev of events) {
    if (ev.Action === 'fail' && ev.Test) {
      total += 1
      if (!seenFail.has(ev.Test)) {
        seenFail.add(ev.Test)
        failures.push({ name: ev.Test, pkg: ev.Package || '' })
      }
    } else if (ev.Action === 'fail' && !ev.Test && ev.FailedBuild) {
      const name = `${ev.FailedBuild} [build failed]`
      if (!seenFail.has(name)) {
        seenFail.add(name)
        failures.push({ name, pkg: ev.Package || ev.FailedBuild })
      }
    } else if (ev.Action === 'pass' && ev.Test) {
      total += 1
      if (!seenPass.has(ev.Test)) {
        seenPass.add(ev.Test)
        passed.push(ev.Test)
      }
    } else if (ev.Action === 'skip' && ev.Test) {
      total += 1
      skipped += 1
    } else if (ev.Action === 'output' && typeof ev.Output === 'string') {
      const m = /^FAIL\s+(\S+)\s+\[(?:build|setup) failed\]/m.exec(ev.Output)
      if (m) {
        const name = `${m[1]} [build failed]`
        if (!seenFail.has(name)) {
          seenFail.add(name)
          failures.push({ name, pkg: ev.Package || m[1] })
        }
      }
    }
  }
  return { structured: true, failures, passed, total, skipped }
}

function parseJestOrVitestJson(jsonText) {
  const raw = String(jsonText || '').trim()
  if (!raw.startsWith('{')) return { structured: false }
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    // Handle trailing/leading log lines around a single JSON object
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start < 0 || end <= start) return { structured: false }
    try { data = JSON.parse(raw.slice(start, end + 1)) } catch { return { structured: false } }
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.testResults)) return { structured: false }
  const failures = []
  const passed = []
  const files = []
  let total = Number.isFinite(data.numTotalTests) ? data.numTotalTests : 0
  let skipped = (Number.isFinite(data.numPendingTests) ? data.numPendingTests : 0) +
    (Number.isFinite(data.numTodoTests) ? data.numTodoTests : 0)
  let computedTotal = 0
  let computedSkipped = 0
  for (const suite of data.testResults) {
    if (!suite || typeof suite !== 'object') continue
    const file = typeof suite.name === 'string' ? suite.name.replace(/\\/g, '/') : ''
    if (file) files.push(file)
    const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : []
    for (const a of assertions) {
      if (!a || typeof a !== 'object') continue
      computedTotal += 1
      const title = a.fullName || [...(a.ancestorTitles || []), a.title].filter(Boolean).join(' > ')
      if (a.status === 'failed') {
        failures.push({ name: title, ...(file ? { file } : {}) })
      } else if (a.status === 'passed') {
        passed.push(title)
      } else if (a.status === 'pending' || a.status === 'skipped' || a.status === 'todo') {
        computedSkipped += 1
      }
    }
    if (!assertions.length && suite.status === 'failed' && file) {
      failures.push({ name: file, file })
    }
  }
  if (!total && computedTotal) total = computedTotal
  if (!skipped && computedSkipped) skipped = computedSkipped
  return { structured: true, failures, passed, total, skipped, files }
}

export const parseVitestJson = parseJestOrVitestJson
export const parseJestJson = parseJestOrVitestJson

export function parseMochaJson(jsonText) {
  const raw = String(jsonText || '').trim()
  if (!raw.startsWith('{')) return { structured: false }
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    return { structured: false }
  }
  if (!data || typeof data !== 'object' || !data.stats || !Array.isArray(data.failures)) {
    return { structured: false }
  }
  const failures = data.failures.map(f => ({
    name: String(f?.fullTitle || f?.title || '').trim(),
    ...(f?.file ? { file: String(f.file).replace(/\\/g, '/') } : {}),
  })).filter(f => f.name)
  const passed = Array.isArray(data.passes)
    ? data.passes.map(p => String(p?.fullTitle || p?.title || '').trim()).filter(Boolean)
    : []
  const total = Number.isFinite(data.stats.tests) ? data.stats.tests : (passed.length + failures.length + (Number(data.stats.pending) || 0))
  const skipped = Number.isFinite(data.stats.pending) ? data.stats.pending : 0
  return { structured: true, failures, passed, total, skipped }
}

export function parseJunitXml(xmlText) {
  const raw = String(xmlText || '')
  if (!/<testsuites?\b/i.test(raw)) return { structured: false }
  const failures = []
  const passed = []
  let total = 0
  let skipped = 0
  const testcaseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gi
  for (const m of raw.matchAll(testcaseRe)) {
    const attrs = parseXmlAttrs(m[1])
    const body = m[2] || ''
    const cls = attrs.classname || ''
    const name = attrs.name || ''
    const id = cls && name ? `${cls}::${name}` : (name || cls)
    if (!id) continue
    total += 1
    const file = attrs.file ? attrs.file.replace(/\\/g, '/') : ''
    if (/<(?:failure|error)\b/i.test(body)) {
      failures.push({ name: id, ...(file ? { file } : {}) })
    } else if (/<skipped\b/i.test(body)) {
      skipped += 1
    } else {
      passed.push(id)
    }
  }
  return { structured: true, failures, passed, total, skipped }
}

export function parseDotnetTrx(xmlText) {
  const raw = String(xmlText || '')
  if (!/<TestRun\b/i.test(raw) || !/<UnitTestResult\b/i.test(raw)) return { structured: false }
  const failures = []
  const passed = []
  let total = 0
  let skipped = 0
  const re = /<UnitTestResult\b([^>]*?)(?:\/>|>[\s\S]*?<\/UnitTestResult>)/gi
  for (const m of raw.matchAll(re)) {
    const attrs = parseXmlAttrs(m[1])
    const name = attrs.testName || ''
    const outcome = String(attrs.outcome || '').toLowerCase()
    if (!name) continue
    total += 1
    if (outcome === 'failed' || outcome === 'error' || outcome === 'timeout' || outcome === 'aborted') {
      failures.push({ name })
    } else if (outcome === 'notexecuted' || outcome === 'inconclusive') {
      skipped += 1
    } else if (outcome === 'passed') {
      passed.push(name)
    }
  }
  return { structured: true, failures, passed, total, skipped }
}
