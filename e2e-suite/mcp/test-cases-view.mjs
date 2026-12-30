import fs from 'node:fs'
import path from 'node:path'
import { redactDiagnostic } from '../lib/diagnostics.mjs'
import { protectionFor } from '../lib/project-store.mjs'
import { inventory } from '../lib/task-assets.mjs'
import { detect } from '../lib/runner-detect.mjs'

function detectPlanRunner(root) {
  try { return detect(root)?.runner || null } catch { return null }
}

export function safeProjectRel(root, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) throw Error('文件路径无效')
  const base = path.resolve(root)
  const realBase = fs.realpathSync.native(base)
  const abs = path.resolve(root, rel)
  const normBase = process.platform === 'win32' ? base.toLowerCase() : base
  const normAbs = process.platform === 'win32' ? abs.toLowerCase() : abs
  if (!normAbs.startsWith(normBase + path.sep)) throw Error('文件路径必须在项目目录内')
  if (fs.existsSync(abs)) {
    const realAbs = fs.realpathSync.native(abs)
    const normRealBase = process.platform === 'win32' ? realBase.toLowerCase() : realBase
    const normRealAbs = process.platform === 'win32' ? realAbs.toLowerCase() : realAbs
    if (!normRealAbs.startsWith(normRealBase + path.sep)) throw Error('文件路径不能通过符号链接超出项目目录')
  }
  return { abs, rel: path.relative(root, abs).replaceAll('\\', '/') }
}

const TEST_PREVIEW_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec)\//i
const TEST_PREVIEW_NAME_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|test_[^/]+\.py|_test\.(?:py|go)|Tests\.cs)$/i
function isAllowedTestPreviewFile(root, rel, knownFiles) {
  const norm = rel.replaceAll('\\', '/')
  if (/(?:^|\/)\.(?:env|git)(?:\/|$|\.)/i.test(norm)) return false
  if (knownFiles.has(norm)) return true
  return TEST_PREVIEW_FILE_RE.test(norm) || TEST_PREVIEW_NAME_RE.test(norm)
}

function collectDynamicTestPatterns(root, tests) {
  const patterns = []
  for (const t of (tests || [])) {
    if (!t?.file || /\.py$/i.test(t.file)) continue
    let text
    try { text = fs.readFileSync(path.join(root, t.file), 'utf8') } catch { continue }
    for (const m of text.matchAll(/\b(?:test|it)\s*\(\s*`([^`]+)`/g)) {
      const tpl = m[1]
      const literalChars = tpl.replace(/\$\{[^}]*\}/g, '')
      if (literalChars.trim().length < 4) continue
      const reStr = '^' + tpl.split(/\$\{[^}]*\}/).map(seg => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*?') + '$'
      try { patterns.push({ file: t.file, re: new RegExp(reStr), weight: literalChars.length }) } catch {}
    }
    // 同时识别 `'固定前缀' + expr` 形式的动态用例名
    for (const m of text.matchAll(/\b(?:test|it)\s*\(\s*(['"])([^'"]{6,})\1\s*\+/g)) {
      const prefix = m[2]
      const reStr = '^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      try { patterns.push({ file: t.file, re: new RegExp(reStr), weight: prefix.length }) } catch {}
    }
  }
  patterns.sort((a, b) => b.weight - a.weight)
  return patterns
}

export function listTestCases(root) {
  const prot = protectionFor(root)
  const protectedSet = new Set(prot?.cases || [])
  const failingSet = new Set(prot?.failing || [])
  const caseFiles = prot?.caseFiles && typeof prot.caseFiles === 'object' ? prot.caseFiles : {}
  const map = new Map()
  const byName = new Map()
  const addEntry = (key, entry) => {
    map.set(key, entry)
    let bucket = byName.get(entry.name)
    if (!bucket) { bucket = []; byName.set(entry.name, bucket) }
    bucket.push(entry)
  }
  for (const name of protectedSet) {
    const knownFile = typeof caseFiles[name] === 'string' ? caseFiles[name] : ''
    addEntry(name + '\0' + knownFile, { name, file: knownFile, protected: true, failing: failingSet.has(name), l5: false, source: '保护基线' })
  }
  let assets = null
  try {
    assets = inventory(root, undefined, null, { skipMissing: true })
    for (const t of (assets.tests || [])) {
      for (const name of (t.names || [])) {
        const cleanName = String(name)
        const hit = (byName.get(cleanName) || []).find(x => !x.file || x.file === t.file)
        if (hit) { hit.file = hit.file || t.file; continue }
        addEntry(cleanName + '\0' + t.file, { name: cleanName, file: t.file, protected: protectedSet.has(cleanName), failing: failingSet.has(cleanName), l5: false, source: '项目测试' })
      }
    }
  } catch {}
  // 对静态引号正则未能命中的模板字符串/动态生成用例名，动态扫描测试文件中的 `test(\`...\${...}\`)` 模式定位源文件
  const unresolved = [...map.values()].filter(x => !x.file)
  if (unresolved.length && assets?.tests?.length) {
    const patterns = collectDynamicTestPatterns(root, assets.tests)
    for (const item of unresolved) {
      const hit = patterns.find(p => p.re.test(item.name))
      if (hit) item.file = hit.file
    }
  }
  return [...map.values()].sort((a, b) => (b.protected - a.protected) || a.file.localeCompare(b.file) || a.name.localeCompare(b.name))
}

export function testCaseDetail(root, file, name) {
  const prot = protectionFor(root)
  const allCases = listTestCases(root)
  const knownFiles = new Set(allCases.map(x => x.file).filter(Boolean))
  let targetFile = file || ''
  if (!targetFile && name) {
    const found = allCases.find(x => x.name === name && x.file)
    if (found) targetFile = found.file
    else {
      // 无基线缓存时也动态扫描测试文件中的模板字符串 / 前缀拼接用例名
      try {
        const hit = collectDynamicTestPatterns(root, inventory(root, undefined, null, { skipMissing: true }).tests || []).find(p => p.re.test(name))
        if (hit) targetFile = hit.file
      } catch {}
    }
  }
  if (!targetFile) throw Error('找不到该用例对应的测试文件')
  let { abs, rel } = safeProjectRel(root, targetFile)
  let text = ''
  if (!fs.existsSync(abs) && name) {
    const found = allCases.find(x => x.name === name && x.file)
    if (found) { ({ abs, rel } = safeProjectRel(root, found.file)) }
  }
  if (!isAllowedTestPreviewFile(root, rel, knownFiles)) {
    throw Error('仅允许预览项目内的测试文件')
  }
  try { text = fs.readFileSync(abs, 'utf8') } catch { throw Error('找不到用例所在文件：' + rel) }
  const lines = text.split('\n')
  const isPy = /\.py$/i.test(rel)
  let lineIdx = lines.findIndex(l => isPy
    ? l.includes('def ' + String(name).split('::').pop() + '(')
    : (l.includes(`('${name}'`) || l.includes(`("${name}"`) || l.includes(`'${name}'`) || l.includes(`"${name}"`)))
  if (lineIdx < 0 && !isPy && name) {
    lineIdx = lines.findIndex(l => {
      const m = l.match(/\b(?:test|it)\s*\(\s*`([^`]+)`/)
      if (m) {
        const tpl = m[1]
        const literalChars = tpl.replace(/\$\{[^}]*\}/g, '')
        if (literalChars.trim().length >= 4) {
          const reStr = '^' + tpl.split(/\$\{[^}]*\}/).map(seg => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*?') + '$'
          try { if (new RegExp(reStr).test(name)) return true } catch {}
        }
      }
      const p = l.match(/\b(?:test|it)\s*\(\s*(['"])([^'"]{6,})\1\s*\+/)
      if (p && String(name).startsWith(p[2])) return true
      return false
    })
  }
  if (lineIdx < 0) lineIdx = 0
  const start = Math.max(0, lineIdx - 3), end = Math.min(lines.length, lineIdx + 25)
  const snippet = redactDiagnostic(lines.slice(start, end).map((l, i) => `${start + i + 1}: ${l}`).join('\n'))
  return {
    name, file: rel, protected: Boolean(prot?.cases?.includes(name)), failing: Boolean(prot?.failing?.includes(name)),
    runner: prot?.runner || detectPlanRunner(root), startLine: start + 1, snippet,
  }
}
