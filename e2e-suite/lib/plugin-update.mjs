import { CHANNEL_MARKER } from './plugin-channel.mjs'
import { compareVersions, validate as validateSemver } from './vendor/compare-versions.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

// GitHub 正式版增量自更新：基于官方仓库 release tag + update-manifest.json，
// 逐文件 SHA-256 校验、原子写入与失败自动回滚；不执行下载脚本，不覆盖用户自定义文件。
const OFFICIAL_REPO = 'wang110-book/e2e-suite'
const DEFAULT_REPO = process.env.E2E_SUITE_UPDATE_REPO || OFFICIAL_REPO
const DEFAULT_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const INSTALLED_MANIFEST = '.e2e-suite-installed-manifest.json'
const TAGS_PER_PAGE = 100
const MAX_TAG_PAGES = 3
const NETWORK_TIMEOUT_MS = 20000
const MANIFEST_TARGETS = new Set(['plugin.json', '.zcode-plugin/plugin.json', '.codex-plugin/plugin.json'])
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin'
const normKey = rel => CASE_INSENSITIVE_FS ? rel.toLowerCase() : rel
let applying = false

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')
const BINARY_EXT = /\.(?:png|jpe?g|gif|ico|dll|exe|zip|gz|woff2?|ttf|eot|pdf|docx|xlsx|pptx|webp|avif|bmp|wasm|node|sqlite|db|mp4|mp3|tar|7z|pyc)$/i
function normalizedContent(buf, rel) {
  if (BINARY_EXT.test(rel) || buf.includes(0)) return buf
  try {
    return Buffer.from(UTF8_DECODER.decode(buf).replace(/\r\n/g, '\n'), 'utf8')
  } catch {
    return buf
  }
}
const semverParts = v => (typeof v === 'string' && validateSemver(v)) ? v : null
export function compareSemver(a, b) {
  if (!validateSemver(String(a || '')) || !validateSemver(String(b || ''))) return 0
  return compareVersions(String(a), String(b))
}

function formatNetworkError(err, kind = 'check') {
  const status = err?.status || 0
  if (status === 403 || status === 429) return 'GitHub 接口请求过于频繁（限流），请稍后重试。'
  if (status === 404) return kind === 'manifest' ? '该发布版本缺少 update-manifest.json 更新清单。' : '未找到对应的 GitHub 发布版本。'
  const msg = String(err?.message || err || '')
  if (/timeout|abort/i.test(msg)) return '连接 GitHub 超时，请检查网络或代理设置后重试。'
  if (/fetch failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|network/i.test(msg)) return '无法连接 GitHub，请检查网络或代理设置后重试。'
  if (status >= 500) return `GitHub 服务暂时异常（HTTP ${status}），请稍后重试。`
  return msg || '检查更新失败，请稍后重试。'
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

export function detectPluginLayout(pluginRoot) {
  const has = rel => fs.existsSync(path.join(pluginRoot, rel))
  // 只有「源码仓库工作区」才是 source：.git 位于本目录或上级仓库根（且上级有 marketplace 清单）。
  const hasGitHere = has('.git')
  const hasGitAbove = fs.existsSync(path.join(pluginRoot, '..', '.git'))
  const hasMarketAbove = fs.existsSync(path.join(pluginRoot, '..', '.claude-plugin', 'marketplace.json'))
  if (has('.antigravity-plugin/plugin.json') && (hasGitHere || hasGitAbove || hasMarketAbove)) return 'source'
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(pluginRoot, INSTALLED_MANIFEST), 'utf8'))
    if (['zcode', 'antigravity', 'codex'].includes(saved?.layout)) return saved.layout
  } catch {}
  if (process.env.E2E_SUITE_HOST === 'codex' && has('.codex-plugin/plugin.json')) return 'codex'
  if (has('.zcode-plugin/plugin.json')) return 'zcode'
  if (has('.codex-plugin/plugin.json')) return 'codex'
  if (has('plugin.json')) return 'antigravity'
  return 'unknown'
}

export function readInstalledVersion(pluginRoot, layout = detectPluginLayout(pluginRoot)) {
  const candidates = layout === 'antigravity'
    ? ['plugin.json']
    : ['.zcode-plugin/plugin.json', '.codex-plugin/plugin.json', '.antigravity-plugin/plugin.json']
  for (const rel of candidates) {
    const j = readJson(path.join(pluginRoot, rel))
    if (j && typeof j.version === 'string' && j.version) return j.version
  }
  return '0.0.0'
}

function safeRel(rel) {
  if (typeof rel !== 'string' || !rel) return null
  const norm = rel.replaceAll('\\', '/')
  if (norm.startsWith('/') || norm.includes('\0')) return null
  const parts = norm.split('/')
  if (parts.some(p => !p || p === '.' || p === '..')) return null
  return norm
}

function safeJoin(root, rel) {
  const norm = safeRel(rel)
  if (!norm) throw Error('unsafe-path: ' + rel)
  const base = path.resolve(root)
  const abs = path.resolve(base, norm)
  if (abs !== base && !abs.startsWith(base + path.sep)) throw Error('path-outside-root: ' + rel)
  let realBase = base
  try { realBase = fs.realpathSync.native(base) } catch {}
  const checkBase = CASE_INSENSITIVE_FS ? realBase.toLowerCase() : realBase
  const parts = norm.split('/')
  let cur = base
  for (const part of parts) {
    cur = path.join(cur, part)
    let stat = null
    try { stat = fs.lstatSync(cur) } catch {}
    if (!stat) break
    if (stat.isSymbolicLink()) {
      let realCur
      try { realCur = fs.realpathSync.native(cur) } catch { throw Error('symlink-outside-root: ' + rel) }
      const checkCur = CASE_INSENSITIVE_FS ? realCur.toLowerCase() : realCur
      if (checkCur !== checkBase && !checkCur.startsWith(checkBase + path.sep)) {
        throw Error('symlink-outside-root: ' + rel)
      }
    }
  }
  return abs
}

function mergePreservedManifestName(pluginRoot, target, buf) {
  if (!MANIFEST_TARGETS.has(target)) return buf
  try {
    const srcObj = JSON.parse(buf.toString('utf8'))
    const localAbs = safeJoin(pluginRoot, target)
    if (fs.existsSync(localAbs)) {
      const localObj = JSON.parse(fs.readFileSync(localAbs, 'utf8'))
      if (srcObj && localObj && typeof localObj.name === 'string' && localObj.name && localObj.name !== srcObj.name) {
        return normalizedContent(Buffer.from(JSON.stringify({ ...srcObj, name: localObj.name }, null, 2) + '\n', 'utf8'), target)
      }
    }
  } catch {}
  return buf
}

// 每个宿主安装布局对应的源路径 → 目标路径映射；返回 null 表示该文件不属于该宿主。
function mapTarget(layout, sourceRel) {
  if (layout === 'antigravity') {
    if (sourceRel === '.antigravity-plugin/plugin.json') return 'plugin.json'
    if (sourceRel.startsWith('.antigravity-plugin/') || sourceRel.startsWith('.zcode-plugin/') ||
        sourceRel.startsWith('.codex-plugin/') || sourceRel === '.mcp.json' ||
        sourceRel === 'hooks/hooks.json') return null
    return sourceRel
  }
  if (layout === 'zcode') {
    if (sourceRel.startsWith('.antigravity-plugin/') || sourceRel === 'hooks.json' || sourceRel === 'mcp_config.json') return null
    return sourceRel
  }
  if (layout === 'codex') {
    if (sourceRel.startsWith('.zcode-plugin/') || sourceRel.startsWith('.antigravity-plugin/') ||
        sourceRel === 'hooks.json' || sourceRel === 'hooks/hooks.json' ||
        sourceRel === '.mcp.json' || sourceRel === 'mcp_config.json') return null
    return sourceRel
  }
  return null
}

function validateManifest(raw) {
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1) return null
  if (typeof raw.version !== 'string' || !semverParts(raw.version)) return null
  if (!raw.files || typeof raw.files !== 'object') return null
  const files = {}
  for (const [rel, meta] of Object.entries(raw.files)) {
    const norm = safeRel(rel)
    if (!norm) return null
    if (!meta || typeof meta.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(meta.sha256)) return null
    if (!Number.isInteger(meta.size) || meta.size < 0) return null
    files[norm] = { sha256: meta.sha256.toLowerCase(), size: meta.size }
  }
  return {
    schemaVersion: 1,
    root: typeof raw.root === 'string' && safeRel(raw.root) ? raw.root : 'e2e-suite',
    version: raw.version,
    tag: typeof raw.tag === 'string' ? raw.tag : 'v' + raw.version,
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : '',
    notes: typeof raw.notes === 'string' ? raw.notes : '',
    files,
  }
}

async function fetchText(fetchImpl, url) {
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'e2e-suite-updater', Accept: 'application/json, text/plain, */*' },
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  })
  if (!res || !res.ok) {
    const err = Error('http-' + (res?.status || 'error'))
    err.status = res?.status || 0
    throw err
  }
  return await res.text()
}

async function fetchBytes(fetchImpl, url) {
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'e2e-suite-updater', Accept: '*/*' },
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  })
  if (!res || !res.ok) {
    const err = Error('http-' + (res?.status || 'error'))
    err.status = res?.status || 0
    throw err
  }
  if (typeof res.arrayBuffer === 'function') return Buffer.from(await res.arrayBuffer())
  return Buffer.from(await res.text(), 'utf8')
}

function buildTargets(layout, manifest) {
  const targets = new Map()
  for (const [source, meta] of Object.entries(manifest.files)) {
    const target = mapTarget(layout, source)
    if (!target) continue
    targets.set(source, { target, meta })
  }
  return targets
}

function readInstalledManifest(pluginRoot) {
  const data = readJson(path.join(pluginRoot, INSTALLED_MANIFEST))
  if (!data || data.schemaVersion !== 1 || !data.files || typeof data.files !== 'object') return null
  return data
}

function localManifestComparableHash(target, buf) {
  if (!MANIFEST_TARGETS.has(target)) return normalizedContent(buf, target)
  try {
    const obj = JSON.parse(buf.toString('utf8'))
    if (obj && typeof obj === 'object' && typeof obj.name === 'string') {
      return normalizedContent(Buffer.from(JSON.stringify({ ...obj, name: 'e2e-suite' }, null, 2) + '\n', 'utf8'), target)
    }
  } catch {}
  return normalizedContent(buf, target)
}

export function planUpdate(pluginRoot, layout, manifest) {
  const targets = buildTargets(layout, manifest)
  const targetPaths = new Set([...targets.values()].map(v => v.target))
  const targetKeys = new Set([...targetPaths].map(normKey))
  const added = [], updated = [], deleted = [], keptLocal = []
  let unchanged = 0
  for (const [source, { target, meta }] of targets) {
    const abs = safeJoin(pluginRoot, target)
    if (!fs.existsSync(abs)) { added.push({ path: target, source, sha256: meta.sha256, size: meta.size }); continue }
    const buf = fs.readFileSync(abs)
    const norm = normalizedContent(buf, target)
    const hash = sha256(norm)
    if (hash === meta.sha256 && norm.length === meta.size) { unchanged++; continue }
    if (MANIFEST_TARGETS.has(target)) {
      const cmpLocal = localManifestComparableHash(target, buf)
      if (sha256(cmpLocal) === meta.sha256 && cmpLocal.length === meta.size) { unchanged++; continue }
    }
    updated.push({ path: target, source, sha256: meta.sha256, size: meta.size })
  }
  const old = readInstalledManifest(pluginRoot)
  const renamedKeys = new Set()
  if (old && old.layout === layout) {
    for (const [oldPath, oldMeta] of Object.entries(old.files || {})) {
      const rel = safeRel(oldPath)
      if (!rel || targetPaths.has(rel)) continue
      const abs = safeJoin(pluginRoot, rel)
      if (!fs.existsSync(abs)) continue
      const isCaseRename = CASE_INSENSITIVE_FS && targetKeys.has(normKey(rel))
      if (isCaseRename) renamedKeys.add(normKey(rel))
      const expectedHash = typeof oldMeta?.sha256 === 'string' && oldMeta.sha256 ? oldMeta.sha256.toLowerCase() : null
      const current = sha256(normalizedContent(fs.readFileSync(abs), rel))
      if (isCaseRename || expectedHash === null || current === expectedHash) deleted.push({ path: rel, sha256: current, caseRename: isCaseRename })
      else keptLocal.push({ path: rel, reason: 'modified-locally' })
    }
  }
  if (renamedKeys.size) {
    for (const [source, { target, meta }] of targets) {
      if (!renamedKeys.has(normKey(target))) continue
      if (!added.some(x => x.path === target) && !updated.some(x => x.path === target)) {
        updated.push({ path: target, source, sha256: meta.sha256, size: meta.size })
        unchanged = Math.max(0, unchanged - 1)
      }
    }
  }
  const totalBytes = [...added, ...updated].reduce((sum, x) => sum + (Number.isFinite(x.size) ? x.size : 0), 0)
  return { added, updated, deleted, keptLocal, unchanged, totalBytes }
}

function measureInstalledBytes(pluginRoot) {
  let total = 0
  const walk = dir => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules') continue
      const abs = path.join(dir, e.name)
      let st
      try { st = fs.lstatSync(abs) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) walk(abs)
      else if (st.isFile()) total += st.size
    }
  }
  try { walk(pluginRoot) } catch { return 0 }
  return total
}

async function fetchLatestTag(fetchImpl, repo) {
  let nextUrl = `https://api.github.com/repos/${repo}/tags?per_page=${TAGS_PER_PAGE}`
  const seenTags = []
  for (let page = 0; page < MAX_TAG_PAGES && nextUrl; page++) {
    const res = await fetchImpl(nextUrl, {
      headers: { 'User-Agent': 'e2e-suite-updater', Accept: 'application/json, text/plain, */*' },
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    })
    if (!res || !res.ok) {
      const err = Error('http-' + (res?.status || 'error'))
      err.status = res?.status || 0
      throw err
    }
    const arr = JSON.parse(await res.text())
    if (!Array.isArray(arr)) break
    for (const x of arr) {
      const name = String(x?.name || '')
      if (/^v\d+\.\d+\.\d+$/.test(name)) seenTags.push(name)
    }
    const link = typeof res.headers?.get === 'function' ? res.headers.get('link') : null
    const nextMatch = link && /<([^>]+)>;\s*rel="next"/i.exec(link)
    nextUrl = arr.length >= TAGS_PER_PAGE && nextMatch ? nextMatch[1] : null
  }
  seenTags.sort((a, b) => compareSemver(b.slice(1), a.slice(1)))
  return seenTags[0] || null
}

async function fetchManifest(fetchImpl, repo, tag) {
  const text = await fetchText(fetchImpl, `https://raw.githubusercontent.com/${repo}/${tag}/update-manifest.json`)
  return validateManifest(JSON.parse(text))
}

export async function checkForPluginUpdate({ pluginRoot = DEFAULT_PLUGIN_ROOT, fetchImpl = globalThis.fetch, repo = DEFAULT_REPO } = {}) {
  const layout = detectPluginLayout(pluginRoot)
  const currentVersion = readInstalledVersion(pluginRoot, layout)
  const installedBytes = measureInstalledBytes(pluginRoot)
  const repoUrl = `https://github.com/${repo}`
  if (layout === 'source' || layout === 'unknown') {
    return { ok: true, updatable: false, reason: 'source-repo', layout, currentVersion, installedBytes, hasUpdate: false, repoUrl }
  }
  let latestTag
  try { latestTag = await fetchLatestTag(fetchImpl, repo) } catch (e) {
    return { ok: false, reason: 'network-error', error: formatNetworkError(e, 'tags'), layout, currentVersion, repoUrl }
  }
  if (!latestTag) {
    return { ok: false, reason: 'no-release-tags', error: 'GitHub 仓库尚无正式发布标签。', layout, currentVersion, repoUrl }
  }
  const latestVersion = latestTag.slice(1)
  const tagUrl = `${repoUrl}/tree/${latestTag}`
  if (compareSemver(latestVersion, currentVersion) <= 0) {
    return { ok: true, updatable: true, layout, currentVersion, installedBytes, latestVersion, latestTag, hasUpdate: false, repoUrl, tagUrl }
  }
  let manifest
  try { manifest = await fetchManifest(fetchImpl, repo, latestTag) } catch (e) {
    return {
      ok: false,
      reason: e.status === 404 ? 'manifest-missing' : 'network-error',
      error: formatNetworkError(e, 'manifest'),
      layout, currentVersion, latestVersion, latestTag, repoUrl, tagUrl,
    }
  }
  if (!manifest) {
    return { ok: false, reason: 'invalid-manifest', error: '远端更新清单格式无效或包含非法路径。', layout, currentVersion, latestVersion, latestTag, repoUrl, tagUrl }
  }
  if (compareSemver(manifest.version, latestVersion) !== 0) {
    return { ok: false, reason: 'invalid-manifest', error: '远端更新清单版本与标签不一致。', layout, currentVersion, latestVersion, latestTag, repoUrl, tagUrl }
  }
  const diff = planUpdate(pluginRoot, layout, manifest)
  return {
    ok: true,
    updatable: true,
    layout,
    currentVersion,
    installedBytes,
    latestVersion,
    latestTag,
    hasUpdate: true,
    notes: manifest.notes,
    generatedAt: manifest.generatedAt,
    diff,
    totalBytes: diff.totalBytes,
    planHash: planHash(pluginRoot, layout, diff, manifest.files),
    repoUrl,
    tagUrl,
  }
}

function atomicWrite(abs, data) {
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  const tmp = abs + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, abs) }
  finally { try { fs.rmSync(tmp, { force: true }) } catch {} }
}

function fileDigest(file) {
  return fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null
}

function planHash(root, layout, diff, source) {
  const actions = ['added', 'updated', 'deleted', 'keptLocal'].map(kind =>
    diff[kind].map(item => [item, fileDigest(safeJoin(root, item.path))]))
  return sha256(JSON.stringify([
    layout, source, actions,
    fileDigest(path.join(root, INSTALLED_MANIFEST)),
    fileDigest(path.join(root, CHANNEL_MARKER)),
  ]))
}
const stalePlan = () => ({ ok: false, reason: 'plan-stale', error: '安装目录在预览后发生变更，请重新检查更新。' })

function installFiles(root, diff, writes, manifest) {
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-suite-update-'))
  const saved = new Map()
  let keep = false
  function replace(rel, data) {
    const abs = safeJoin(root, rel)
    const before = fileDigest(abs)
    const dst = path.join(backupDir, rel)
    if (before !== null) {
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(abs, dst)
      if (fileDigest(dst) !== before) throw Error('备份不一致 ' + rel)
    }
    const after = data === null ? null : sha256(data)
    if (data === null) fs.unlinkSync(abs)
    else atomicWrite(abs, data)
    saved.set(rel, { abs, dst, before, after })
    if (fileDigest(abs) !== after) throw Error('写入校验失败 ' + rel)
  }
  try {
    for (const item of diff.deleted) replace(item.path, null)
    for (const { item, data } of writes) replace(item.path, data)
    replace(INSTALLED_MANIFEST, JSON.stringify(manifest, null, 2) + '\n')
    return {
      ok: true, applied: true,
      added: diff.added.length, updated: diff.updated.length, deleted: diff.deleted.length,
      keptLocal: diff.keptLocal.length, restartRequired: true,
    }
  } catch (error) {
    const rollbackErrors = []
    for (const [rel, { abs, dst, before, after }] of [...saved].reverse()) {
      try {
        if (fileDigest(abs) !== after) throw Error('目标已另行修改')
        if (before === null) fs.unlinkSync(abs)
        else atomicWrite(abs, fs.readFileSync(dst))
        if (fileDigest(abs) !== before) throw Error('还原校验失败')
      } catch (e) { rollbackErrors.push({ path: rel, error: e.message }) }
    }
    keep = rollbackErrors.length > 0
    return {
      ok: false, reason: 'apply-failed', rolledBack: !keep,
      error: error.message + (keep ? '。部分文件未还原，备份位于 ' + backupDir : ''),
      ...(keep ? { backupDir, rollbackErrors } : {}),
    }
  } finally {
    if (!keep) try { fs.rmSync(backupDir, { recursive: true, force: true }) } catch {}
  }
}

export async function applyPluginUpdate({ pluginRoot = DEFAULT_PLUGIN_ROOT, tag, expectedPlanHash, fetchImpl = globalThis.fetch, repo = DEFAULT_REPO } = {}) {
  const layout = detectPluginLayout(pluginRoot)
  const currentVersion = readInstalledVersion(pluginRoot, layout)
  if (layout === 'source' || layout === 'unknown') return { ok: false, reason: 'source-repo', layout, currentVersion }
  if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(tag)) return { ok: false, reason: 'invalid-tag', layout, currentVersion }
  if (applying) return { ok: false, reason: 'busy', error: '已有更新任务正在执行，请稍候。', layout, currentVersion }
  applying = true
  try {
    let manifest
    try { manifest = await fetchManifest(fetchImpl, repo, tag) } catch (e) {
      return {
        ok: false,
        reason: e.status === 404 ? 'manifest-missing' : 'network-error',
        error: formatNetworkError(e, 'manifest'),
        layout, currentVersion,
      }
    }
    if (!manifest) return { ok: false, reason: 'invalid-manifest', error: '远端更新清单格式无效或包含非法路径。', layout, currentVersion }
    if (compareSemver(manifest.version, currentVersion) <= 0) {
      return { ok: false, reason: 'not-newer', error: '目标版本不高于当前已安装版本。', layout, currentVersion, latestVersion: manifest.version }
    }
    const diff = planUpdate(pluginRoot, layout, manifest)
    const preview = planHash(pluginRoot, layout, diff, manifest.files)
    if (expectedPlanHash && preview !== expectedPlanHash) return stalePlan()
    const changes = diff.added.length + diff.updated.length + diff.deleted.length
    if (!changes) {
      return {
        ok: true, applied: false, reason: 'up-to-date', layout, currentVersion,
        latestVersion: manifest.version, added: 0, updated: 0, deleted: 0, keptLocal: diff.keptLocal.length,
        totalBytes: 0, restartRequired: false,
      }
    }
    try {
      const pendingWrites = []
      for (const item of [...diff.added, ...diff.updated]) {
        const rawUrl = `https://raw.githubusercontent.com/${repo}/${tag}/${manifest.root}/${item.source.split('/').map(encodeURIComponent).join('/')}`
        const buf = normalizedContent(await fetchBytes(fetchImpl, rawUrl), item.path)
        if (sha256(buf) !== item.sha256) throw Error('文件 SHA-256 校验不匹配：' + item.path)
        pendingWrites.push({ item, data: mergePreservedManifestName(pluginRoot, item.path, buf) })
      }
      if (planHash(pluginRoot, layout, planUpdate(pluginRoot, layout, manifest), manifest.files) !== preview) return stalePlan()
      const files = {}
      for (const [source, { target, meta }] of buildTargets(layout, manifest)) {
        files[target] = { source, sha256: meta.sha256, size: meta.size }
      }
      return {
        layout, currentVersion, latestVersion: manifest.version, version: manifest.version, tag,
        totalBytes: diff.totalBytes || 0,
        ...installFiles(pluginRoot, diff, pendingWrites, {
          schemaVersion: 1, version: manifest.version, tag, layout,
          updatedAt: new Date().toISOString(), files,
        }),
      }
    } catch (e) {
      return { ok: false, reason: 'apply-failed', error: e.message, rolledBack: true, layout, currentVersion }
    }
  } finally {
    applying = false
  }
}
