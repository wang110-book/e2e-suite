import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { stateFor, projectDir, atomicWriteJson, withFileLock } from './store-primitives.mjs'
import { protectionFor, resetProtection, listRuns, runDetail } from './project-store.mjs'
import { isCodePath, checkNamespace, readSampleIfSource } from './gate-namespace.mjs'
import { detect, explicitSuiteFiles } from './runner-detect.mjs'
import { getGitStatusSync, invalidateGitStatusCache, readGitHeadFast } from './git-status-cache.mjs'
import { inspectTestHygiene } from './test-hygiene.mjs'
import { clearFileCache } from './test-cache.mjs'

export function log(st, msg) {
  try {
    fs.mkdirSync(st.stateDir, { recursive: true, mode: 0o700 })
    if (fs.existsSync(st.logPath) && fs.statSync(st.logPath).size > 262144) fs.truncateSync(st.logPath, 0)
    fs.appendFileSync(st.logPath, `${new Date().toISOString()} ${msg}\n`, { mode: 0o600 })
  } catch {}
}

export function markEdit(projectRoot, filePath) {
  const st = stateFor(projectRoot)
  let rootReal = path.resolve(projectRoot)
  try { rootReal = fs.realpathSync.native(rootReal) } catch {}
  let abs = path.resolve(rootReal, filePath)
  try { abs = fs.realpathSync.native(abs) } catch {}
  // On systems with junctioned home/temp dirs (e.g. GitHub Windows runners), realpath of a not-yet-existing
  // child may resolve through a different parent alias than rootReal. Fall back to lexical path inside projectRoot.
  let rel = path.relative(rootReal, abs).replace(/\\/g, '/')
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('../')) {
    const lexical = path.relative(path.resolve(projectRoot), path.resolve(projectRoot, filePath)).replace(/\\/g, '/')
    if (!path.isAbsolute(lexical) && lexical !== '..' && !lexical.startsWith('../')) {
      abs = path.resolve(projectRoot, filePath)
      rel = lexical
    }
  }
  if (process.platform === 'win32') {
    // Windows NTFS paths are case-insensitive; realpath casing of junction targets can differ.
    const prefix = rootReal.replace(/\\/g, '/')
    const absNorm = abs.replace(/\\/g, '/')
    if (absNorm.toLowerCase().startsWith((prefix.endsWith('/') ? prefix : prefix + '/').toLowerCase())) {
      rel = absNorm.slice(prefix.length + (prefix.endsWith('/') ? 0 : 1))
    }
  }
  // 跨盘符时 path.relative 返回绝对路径；允许合法的 ..foo.js 文件名
  const inside = !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('../')
  let marked = false
  if (inside && isCodePath(rel)) {
    fs.mkdirSync(st.stateDir, { recursive: true, mode: 0o700 })
    let existing = ''
    try { existing = fs.readFileSync(st.markerPath, 'utf8') } catch {}
    const lines = existing.split('\n').filter(Boolean)
    if (!lines.includes(rel)) {
      if (lines.length < 5000) fs.appendFileSync(st.markerPath, rel + '\n', { mode: 0o600 })
    }
    marked = true
    invalidateGitStatusCache(projectRoot)
    const head = headRevision(projectRoot)
    if (head) {
      // The working tree can be clean after a commit without ever having been tested.
      let since = head
      try { since = JSON.parse(fs.readFileSync(st.obligationPath, 'utf8')).since || head } catch {}
      atomicWriteJson(st.obligationPath, { since, edit: crypto.randomUUID() })
      try { fs.writeFileSync(st.markerHeadPath, head + '\n', { mode: 0o600 }) } catch {}
    }
  }
  // 写时命名空间校验：读刚写完的文件内容做判定（路径不足以区分测试与普通文件）
  let nsWarning = null
  let hygieneWarnings = []
  if (inside) {
    const content = readSampleIfSource(abs)
    const explicitFiles = explicitSuiteFiles(projectRoot)
    nsWarning = content === null ? checkNamespace(rel, { explicitFiles }) : checkNamespace(rel, { content, explicitFiles })
    if (content !== null && process.env.TEST_GATE_HYGIENE !== '0') {
      try { hygieneWarnings = inspectTestHygiene(projectRoot, rel, content) } catch { hygieneWarnings = [] }
    }
  }
  return { marked, nsWarning, hygieneWarnings }
}

// ── 基线 ────────────────────────────────────────────────────────────────
// 字段：failing（归一化失败名）、count、partial（是否由 TIA 子集跑测建立）、scope（子集目标）、
//       failedCount（测试器报告的失败数，用于识别"解析不全"）、signature（输出签名）。
export function loadBaseline(st) {
  try {
    const d = JSON.parse(fs.readFileSync(st.baselinePath, 'utf8'))
    return d && typeof d === 'object' && !Array.isArray(d) && Array.isArray(d.failing) ? d : null
  } catch { return null }
}
export function saveBaseline(st, projectRoot, extra) {
  try {
    atomicWriteJson(st.baselinePath, {
      at: new Date().toISOString(), project: projectRoot,
      failing: extra.failing || [], count: (extra.failing || []).length,
      partial: !!extra.partial, scope: extra.scope || null,
      buildOnly: !!extra.buildOnly,
      failedCount: extra.failedCount ?? null, signature: extra.signature || null,
    })
  } catch (e) { log(st, '无法保存基线：' + e.message) }
}

// ── 抖动隔离（QAPractices 口径的 hook 场景简化版）──────────────
// 结构 { [testName]: { flakyHits, greenStreak, quarantinedAt } }
// 规则：基线外新增失败 → 重跑一次；翻绿 = 一次 flakyHit；flakyHits ≥ 2 → 隔离（不拦，登记可见）。
//       隔离期每遇到一次"全绿回合"greenStreak+1；≥10 出隔离（Reintegrate）。重跑仍红 = 真回归，照常打回。
export const FLAKY_HITS_TO_QUARANTINE = 2
export const REINTEGRATE_GREEN_STREAK = 10
export function loadQuarantine(st) {
  try {
    const d = JSON.parse(fs.readFileSync(st.quarantinePath, 'utf8'))
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {}
  } catch { return {} }
}
export function saveQuarantine(st, q) {
  try { atomicWriteJson(st.quarantinePath, q) }
  catch (e) { log(st, '无法保存隔离记录：' + e.message) }
}
export function quarantinedNames(q) { return Object.keys(q).filter(k => q[k] && typeof q[k] === 'object' && q[k].quarantinedAt) }

// -z 保留中文、空格等路径，限制到当前项目。与写时标记合并，覆盖外部新增文件。
export function gitChanges(projectRoot, context, gitSnap = null) {
  if (process.env.TEST_GATE_GIT_CHECK === '0') return []
  const snap = gitSnap || getGitStatusSync(projectRoot, { fresh: true, needPrefix: true })
  if (snap.error || (snap.status !== 0 && snap.status !== 128)) {
    if (snap.error?.code !== 'ENOENT' && fs.existsSync(path.join(projectRoot, '.git'))) context.gitError = true
    return []
  }
  if (snap.status !== 0) return []
  if (!snap.entries.length) return []
  if (snap.head) context.commit = snap.head
  return snap.entries.filter(e => e.exactPrefixMatch).map(e => e.relPath).filter(isCodePath)
}

export function headRevision(root) {
  if (process.env.TEST_GATE_GIT_CHECK === '0') return null
  const fast = readGitHeadFast(root)
  if (fast !== undefined) return fast
  const git = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: root, encoding: 'utf8', timeout: 2000, windowsHide: true,
  })
  return git.status === 0 ? git.stdout.trim() : null
}

export function pruneStaleMarker(root, st, gitSnap = null) {
  if (!fs.existsSync(st.markerPath) || process.env.TEST_GATE_GIT_CHECK === '0') return
  const snap = gitSnap || getGitStatusSync(root, { fresh: true })
  if (!snap.isRepo || !snap.head) return
  if (snap.ok && snap.clean) {
    try { fs.unlinkSync(st.markerPath) } catch {}
    try { fs.unlinkSync(st.markerHeadPath) } catch {}
    log(st, '工作区已恢复干净，清理脏标记')
  }
}

export function readSelectionRecall(projectRoot) {
  try {
    const file = path.join(stateFor(projectRoot).stateDir, 'recall-stats.json')
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    const caught = Number(data?.caught) || 0
    const escaped = Number(data?.escaped) || 0
    const total = caught + escaped
    return {
      caught,
      escaped,
      total,
      recall: total > 0 ? caught / total : 1,
      updatedAt: data?.updatedAt || null,
    }
  } catch {
    return { caught: 0, escaped: 0, total: 0, recall: 1, updatedAt: null }
  }
}

export function recordSelectionRecall(projectRoot, { failingFiles = [], workspace = projectRoot, moduleRel = '.' } = {}) {
  const uniqFailing = [...new Set((failingFiles || []).filter(f => typeof f === 'string' && f))]
  if (!uniqFailing.length) return null
  try {
    const recent = listRuns(workspace, { limit: 6 }).items || []
    let prevSubset = null
    for (const s of recent) {
      if ((s.module || '.') !== moduleRel) continue
      if (s.scope === 'subset' && s.testResult === 'passed') {
        try { prevSubset = runDetail(workspace, s.id) } catch {}
        if (prevSubset) break
      }
      if (s.scope === 'full') break
    }
    if (!prevSubset) return null
    const targetSet = new Set()
    for (const t of prevSubset.verifiedTargets || []) if (typeof t === 'string') targetSet.add(t.replace(/\\/g, '/'))
    for (const a of prevSubset.attempts || []) {
      for (const t of a?.targets || []) if (typeof t === 'string') targetSet.add(t.replace(/\\/g, '/'))
    }
    if (!targetSet.size) return null
    let deltaCaught = 0
    let deltaEscaped = 0
    for (const f of uniqFailing) {
      if (targetSet.has(f.replace(/\\/g, '/'))) deltaCaught += 1
      else deltaEscaped += 1
    }
    const file = path.join(stateFor(projectRoot).stateDir, 'recall-stats.json')
    return withFileLock(file, () => {
      let cur = { caught: 0, escaped: 0 }
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
        cur = { caught: Number(parsed?.caught) || 0, escaped: Number(parsed?.escaped) || 0 }
      } catch {}
      const caught = cur.caught + deltaCaught
      const escaped = cur.escaped + deltaEscaped
      const total = caught + escaped
      const recall = total > 0 ? caught / total : 1
      const next = { caught, escaped, total, recall, updatedAt: new Date().toISOString() }
      atomicWriteJson(file, next, { mode: 0o600 })
      return next
    })
  } catch {
    return null
  }
}

export function hasAncestor(root, before, current) {
  if (!current || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(before)) return false
  if (current === before) return true
  return spawnSync('git', ['merge-base', '--is-ancestor', before, current],
    { cwd: root, windowsHide: true, timeout: 3000 }).status === 0
}

export function status(projectRoot, opts = {}) {
  const st = stateFor(projectRoot)
  pruneStaleMarker(projectRoot, st, opts.gitSnap || null)
  const plan = opts.plan !== undefined ? opts.plan : detect(projectRoot)
  let dirty = []
  try { dirty = [...new Set(fs.readFileSync(st.markerPath, 'utf8').trim().split('\n').filter(Boolean))] } catch {}
  let baseline = null
  try { baseline = JSON.parse(fs.readFileSync(st.baselinePath, 'utf8')) } catch {}
  let everGreen = null
  try { everGreen = fs.readFileSync(st.everGreenPath, 'utf8').trim() } catch {}
  const q = loadQuarantine(st)
  let logTail = []
  try { logTail = fs.readFileSync(st.logPath, 'utf8').trim().split('\n').slice(-8) } catch {}
  // 改动面分类（联动测试提示）：后端侧与前端侧同轮都命中 → 提示触发 e2e 联动回归（只提示不自动跑）
  // 注意：React/Vue 等前端源码也常放 src/，所以 backend 判据排除前端扩展名与前端目录，
  // 否则改一个 src/App.tsx 会同时命中两侧、把 jointE2eSuggested 误报成 true。
  const FRONTEND_EXT = /\.(html|htm|css|scss|less|vue|svelte|jsx|tsx)$/i
  const FRONTEND_DIR = /^(webui|ui|front|frontend|client|www|static|public|pages|components|styles|assets)\//i
  const backendHit = dirty.some(f => /^(server|api|backend)\//i.test(f)
    || (/^(src|lib|pkg|cmd)\//i.test(f) && !FRONTEND_EXT.test(f) && !FRONTEND_DIR.test(f)))
  const frontendHit = dirty.some(f => FRONTEND_DIR.test(f) || FRONTEND_EXT.test(f))
  let protection = null, protectionError = null
  try { protection = protectionFor(projectRoot) }
  catch (e) { protectionError = String(e?.message || e) }
  return { projectRoot, stateDir: st.stateDir, detectedRunner: plan ? plan.runner : null, protection,
    ...(protectionError ? { protectionError } : {}),
    dirty, baseline: baseline ? {
      at: baseline.at, count: baseline.count, failing: baseline.failing,
      partial: !!baseline.partial, scope: baseline.scope || null,
    } : null,
    everGreen, logTail,
    quarantine: Object.keys(q).length ? q : null,
    changeSurface: dirty.length ? { backend: backendHit, frontend: frontendHit, jointE2eSuggested: backendHit && frontendHit } : null }
}

export function reset(projectRoot) {
  const st = stateFor(projectRoot)
  const removed = []
  // Bump generation epoch so an in-flight auto-baseline started before reset cannot publish its old result.
  try {
    const epochFile = path.join(projectDir(projectRoot), 'baseline-epoch')
    fs.mkdirSync(path.dirname(epochFile), { recursive: true, mode: 0o700 })
    fs.writeFileSync(epochFile, String(Date.now()) + '-' + crypto.randomUUID().slice(0, 8), { mode: 0o600 })
  } catch {}
  if (resetProtection(projectRoot)) removed.push('protection')
  for (const [f, name] of [[st.baselinePath, 'baseline'], [st.everGreenPath, 'ever-green'], [st.markerPath, 'marker'], [st.markerHeadPath, 'marker-head'], [st.obligationPath, 'pending-edit'], [st.quarantinePath, 'quarantine'], [st.lastRunPath, 'last-run'], [path.join(projectDir(projectRoot), 'auto-baseline.json'), 'auto-baseline']]) {
    try { fs.unlinkSync(f); removed.push(name) } catch {}
  }
  try { clearFileCache(projectRoot); removed.push('file-cache') } catch {}
  log(st, 'RESET — 基线/绿史/脏标记/隔离区已清')
  invalidateGitStatusCache(projectRoot)
  return { removed }
}
