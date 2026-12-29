/**
 * Universal Diff-Line Coverage (the `diff-cover` pattern).
 *
 * Intersects `git diff -U0` added/modified line numbers with V8 coverage
 * JSON already produced during test execution (zero extra test runs).
 * Works on any JS/TS file, class, async handler, or API route.
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { maskJsCode, analyzePyFiles } from './code-ast.mjs'
import parseDiff from './vendor/parse-diff.mjs'

const CODE_EXT_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i
const PY_EXT_RE = /\.py$/i
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:^|\/)(?:test\.[cm]?[jt]sx?|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|test_[^/]+\.py|[^/]+_test\.py)$/i

function unquoteGitPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return ''
  let s = rawPath.trim()
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1)
    const bytes = []
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && i + 1 < s.length) {
        const next = s[i + 1]
        if (/[0-7]/.test(next)) {
          const oct = s.slice(i + 1, i + 4)
          if (/^[0-7]{3}$/.test(oct)) {
            bytes.push(parseInt(oct, 8))
            i += 3
            continue
          }
        }
        const map = { n: 10, r: 13, t: 9, b: 8, f: 12, v: 11, a: 7, '\\': 92, '"': 34 }
        if (Object.hasOwn(map, next)) {
          bytes.push(map[next])
          i += 1
          continue
        }
      }
      const chunk = Buffer.from(s[i], 'utf8')
      for (const b of chunk) bytes.push(b)
    }
    return Buffer.from(bytes).toString('utf8').replace(/\\/g, '/')
  }
  return s.replace(/\\/g, '/')
}

function extractRawToPath(diffText) {
  const byIndex = []
  let cur = null
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('diff ')) {
      cur = { to: null }
      byIndex.push(cur)
    } else if (line.startsWith('+++ ') && cur) {
      const target = line.slice(4).trim()
      if (target === '/dev/null') cur.to = '/dev/null'
      else if (target.startsWith('"b/') && target.endsWith('"')) cur.to = unquoteGitPath('"' + target.slice(3))
      else if (target.startsWith('b/')) cur.to = unquoteGitPath(target.slice(2))
      else cur.to = unquoteGitPath(target)
    }
  }
  return byIndex
}

/**
 * Parse unified `git diff -U0` output into Map<relPath, Set<1-based line>>
 * using vendored MIT `parse-diff`.
 */
export function parseDiffChangedLines(diffText) {
  const result = new Map()
  if (typeof diffText !== 'string' || !diffText) return result
  const normalized = diffText.replace(/\r\n/g, '\n')
  const files = parseDiff(normalized)
  const rawTargets = extractRawToPath(normalized)
  for (let i = 0; i < files.length; i++) {
    const f = files[i]
    const rawTo = rawTargets[i]?.to
    const target = rawTo !== undefined ? rawTo : unquoteGitPath(f.to || '')
    if (!target || target === '/dev/null' || f.deleted || f.binary) continue
    const clean = target.replace(/^b\//, '').replace(/\\/g, '/')
    if (!clean) continue
    let lines = result.get(clean)
    if (!lines) {
      lines = new Set()
      result.set(clean, lines)
    }
    for (const chunk of f.chunks || []) {
      for (const ch of chunk.changes || []) {
        if (ch.type === 'add' && Number.isInteger(ch.ln) && ch.ln > 0) {
          lines.add(ch.ln)
        }
      }
    }
    if (lines.size === 0) result.delete(clean)
  }
  return result
}

function buildLineStarts(source) {
  const starts = [0]
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

function offsetToLine(lineStarts, offset) {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lineStarts[mid] <= offset) lo = mid + 1
    else hi = mid - 1
  }
  return Math.max(1, lo) // 1-indexed
}

function codeLineSet(file, source) {
  const masked = maskJsCode(source, { filename: file })
  const set = new Set()
  const lines = masked.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    // Ignore blank lines and pure structural braces/semicolons that V8 may not attribute uniquely.
    if (!trimmed || /^[{}[\](),;]+$/.test(trimmed)) continue
    set.add(i + 1)
  }
  return set
}

function canonicalRoot(root) {
  let r = path.resolve(root)
  try { r = fs.realpathSync.native(r) } catch {}
  return r.replace(/[\\/]+$/, '')
}

function urlToRepoRel(url, rootReal, rootCmp, isWin) {
  if (typeof url !== 'string' || !url.startsWith('file://')) return null
  let full
  try { full = fileURLToPath(url) } catch { return null }
  try { full = fs.realpathSync.native(full) } catch { full = path.resolve(full) }
  const cmp = isWin ? full.toLowerCase() : full
  if (!cmp.startsWith(rootCmp + path.sep)) return null
  const rel = path.relative(rootReal, full).replace(/\\/g, '/')
  if (!rel || rel.startsWith('node_modules/') || rel.includes('/node_modules/')) return null
  return rel
}

function listCovJsonFiles(dir, out = []) {
  if (!dir || !fs.existsSync(dir)) return out
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) listCovJsonFiles(full, out)
    else if (e.isFile() && e.name.endsWith('.json')) out.push(full)
  }
  return out
}

/**
 * Compute diff-line coverage from V8 coverage JSON files in `covDir` (or preloaded `covEntries`).
 */
export function computeV8DiffCoverage(projectRoot, covSource, changedLinesByFile, opts = {}) {
  const isWin = process.platform === 'win32'
  const rootReal = canonicalRoot(projectRoot)
  const rootCmp = isWin ? rootReal.toLowerCase() : rootReal
  const includeTests = opts.includeTests === true

  // Collect per-file V8 ranges across all worker JSONs.
  const rangesByFile = new Map()
  const consumeResult = scripts => {
    if (!Array.isArray(scripts)) return
    for (const s of scripts) {
      const rel = urlToRepoRel(s?.url, rootReal, rootCmp, isWin)
      if (!rel || !changedLinesByFile.has(rel)) continue
      if (!rangesByFile.has(rel)) rangesByFile.set(rel, [])
      const bucket = rangesByFile.get(rel)
      for (const fn of s.functions || []) {
        for (const r of fn.ranges || []) {
          if (typeof r.startOffset === 'number' && typeof r.endOffset === 'number' && typeof r.count === 'number') {
            bucket.push(r)
          }
        }
      }
    }
  }

  if (typeof covSource === 'string') {
    for (const jsonFile of listCovJsonFiles(covSource)) {
      try {
        const data = JSON.parse(fs.readFileSync(jsonFile, 'utf8'))
        consumeResult(data?.result)
      } catch {}
    }
  } else if (Array.isArray(covSource)) {
    for (const data of covSource) consumeResult(data?.result || data)
  }

  const files = []
  let totalChanged = 0
  let totalCovered = 0

  for (const [rel, rawLines] of changedLinesByFile) {
    if (!CODE_EXT_RE.test(rel)) continue
    if (!includeTests && TEST_FILE_RE.test(rel)) continue
    const abs = path.join(projectRoot, rel)
    let source
    try { source = fs.readFileSync(abs, 'utf8') } catch { continue }

    const executable = codeLineSet(rel, source)
    const targetLines = [...rawLines].filter(ln => executable.has(ln)).sort((a, b) => a - b)
    if (!targetLines.length) continue

    const lineStarts = buildLineStarts(source)
    const ranges = rangesByFile.get(rel) || []
    // V8 nests inner uncovered ranges (count=0) inside outer executed ranges (count>0).
    // Apply ranges sorted by span descending so innermost range determines line execution count.
    const sortedRanges = ranges.slice().sort((a, b) => (b.endOffset - b.startOffset) - (a.endOffset - a.startOffset))
    const lineCount = new Map()
    for (const r of sortedRanges) {
      const sLine = offsetToLine(lineStarts, r.startOffset)
      const eLine = offsetToLine(lineStarts, Math.max(r.startOffset, r.endOffset - 1))
      for (let ln = sLine; ln <= eLine; ln++) {
        if (rawLines.has(ln)) lineCount.set(ln, r.count)
      }
    }

    const coveredLines = []
    const uncoveredLines = []
    for (const ln of targetLines) {
      if ((lineCount.get(ln) || 0) > 0) coveredLines.push(ln)
      else uncoveredLines.push(ln)
    }

    totalChanged += targetLines.length
    totalCovered += coveredLines.length
    files.push({
      file: rel,
      changedLines: targetLines,
      coveredLines,
      uncoveredLines,
      ratio: Number((coveredLines.length / targetLines.length).toFixed(4)),
    })
  }

  return {
    files: files.sort((a, b) => a.file.localeCompare(b.file)),
    totalChanged,
    totalCovered,
    totalUncovered: totalChanged - totalCovered,
    ratio: totalChanged > 0 ? Number((totalCovered / totalChanged).toFixed(4)) : null,
  }
}

export function collectGitDiffChangedLines(projectRoot, baseCommit = 'HEAD') {
  if (!baseCommit || !/^(?:HEAD(?:~\d+)?|[0-9a-f]{7,64})$/i.test(baseCommit)) return null
  let diffText = ''
  try {
    diffText = execFileSync('git', ['--no-optional-locks', 'diff', '-U0', '--no-ext-diff', '--no-color', baseCommit, '--', '.'], {
      cwd: projectRoot,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
  const changed = parseDiffChangedLines(diffText)
  return changed.size > 0 ? changed : null
}

/**
 * Format sorted line numbers [3, 4, 5, 10, 12, 13] -> "3-5, 10, 12-13".
 */
export function formatUncoveredRanges(lines) {
  if (!Array.isArray(lines) || !lines.length) return ''
  const sorted = [...new Set(lines.filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
  if (!sorted.length) return ''
  const ranges = []
  let start = sorted[0]
  let end = sorted[0]
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === end + 1) {
      end = sorted[i]
    } else {
      ranges.push(start === end ? String(start) : `${start}-${end}`)
      start = end = sorted[i]
    }
  }
  ranges.push(start === end ? String(start) : `${start}-${end}`)
  return ranges.join(', ')
}

function normRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '')
}

function pythonExecutableLineSet(file, source, preMasked = null) {
  const masked = typeof preMasked === 'string' ? preMasked : source
  const set = new Set()
  const lines = masked.split(/\r?\n/)
  const rawLines = source.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    const rawTrimmed = (rawLines[i] || '').trim()
    if (!trimmed) continue
    // Skip pure structural keywords, bare closing brackets, and decorators (evaluated at def time).
    if (/^(?:else|try|finally)\s*:/.test(trimmed)) continue
    if (/^[)\]}:,;]+$/.test(trimmed)) continue
    if (/^@/.test(rawTrimmed)) continue
    set.add(i + 1)
  }
  return set
}

/**
 * Compute Python diff-line coverage from either:
 *   - `e2e_py_diff_cov.py` output: `{ executedLines: { "rel.py": [1, 2, ...] } }`, OR
 *   - standard `coverage.py` JSON (`coverage json`): `{ files: { "rel.py": { executed_lines: [1, 2, ...] } } }`.
 */
export function computePyDiffCoverage(projectRoot, covSource, changedLinesByFile, opts = {}) {
  const includeTests = opts.includeTests === true
  let payload = null
  if (typeof covSource === 'string') {
    try {
      if (!fs.existsSync(covSource)) return null
      payload = JSON.parse(fs.readFileSync(covSource, 'utf8'))
    } catch {
      return null
    }
  } else if (covSource && typeof covSource === 'object') {
    payload = covSource
  }
  if (!payload) return null

  const executedByFile = new Map()
  if (payload.executedLines && typeof payload.executedLines === 'object') {
    for (const [k, list] of Object.entries(payload.executedLines)) {
      if (Array.isArray(list)) executedByFile.set(normRelPath(k), new Set(list))
    }
  } else if (payload.files && typeof payload.files === 'object') {
    // Community coverage.py JSON format.
    for (const [k, info] of Object.entries(payload.files)) {
      const list = info?.executed_lines
      if (Array.isArray(list)) executedByFile.set(normRelPath(k), new Set(list))
    }
  }

  const targets = []
  for (const [rawRel, rawLines] of changedLinesByFile) {
    const rel = normRelPath(rawRel)
    if (!PY_EXT_RE.test(rel)) continue
    if (!includeTests && TEST_FILE_RE.test(rel)) continue
    const abs = path.join(projectRoot, rel)
    let source
    try { source = fs.readFileSync(abs, 'utf8') } catch { continue }
    targets.push({ file: rel, source, rawLines })
  }
  if (!targets.length) {
    return { files: [], totalChanged: 0, totalCovered: 0, totalUncovered: 0, ratio: null }
  }

  const astResults = analyzePyFiles(targets.map(t => ({ file: t.file, source: t.source })))
  const files = []
  let totalChanged = 0
  let totalCovered = 0

  for (const { file, source, rawLines } of targets) {
    const executable = pythonExecutableLineSet(file, source, astResults[file]?.masked)
    const targetLines = [...rawLines].filter(ln => executable.has(ln)).sort((a, b) => a - b)
    if (!targetLines.length) continue
    const executedSet = executedByFile.get(file) || new Set()
    const coveredLines = []
    const uncoveredLines = []
    for (const ln of targetLines) {
      if (executedSet.has(ln)) coveredLines.push(ln)
      else uncoveredLines.push(ln)
    }
    totalChanged += targetLines.length
    totalCovered += coveredLines.length
    files.push({
      file,
      changedLines: targetLines,
      coveredLines,
      uncoveredLines,
      ratio: Number((coveredLines.length / targetLines.length).toFixed(4)),
    })
  }

  return {
    files: files.sort((a, b) => a.file.localeCompare(b.file)),
    totalChanged,
    totalCovered,
    totalUncovered: totalChanged - totalCovered,
    ratio: totalChanged > 0 ? Number((totalCovered / totalChanged).toFixed(4)) : null,
  }
}

export function compactDiffCoverage(report) {
  if (!report || !Number.isInteger(report.totalChanged) || report.totalChanged <= 0) return null
  return {
    totalChanged: report.totalChanged,
    totalCovered: report.totalCovered,
    totalUncovered: report.totalUncovered,
    ratio: report.ratio,
    files: (report.files || [])
      .filter(f => f.uncoveredLines?.length > 0)
      .slice(0, 8)
      .map(f => ({
        file: f.file,
        uncoveredLines: f.uncoveredLines.slice(0, 20),
        changedCount: f.changedLines.length,
        coveredCount: f.coveredLines.length,
      })),
  }
}

/**
 * Convenience helper: run `git diff -U0 <baseCommit>` and intersect with V8 coverage.
 */
export function analyzeDiffCoverage(projectRoot, covSource, baseCommit = 'HEAD', opts = {}) {
  if (!covSource) return null
  const changed = collectGitDiffChangedLines(projectRoot, baseCommit)
  if (!changed) return null
  return computeV8DiffCoverage(projectRoot, covSource, changed, opts)
}
