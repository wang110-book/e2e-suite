import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

// 面板自更新：基于发布 tag + update-manifest.json 做增量同步（只写变化文件、只删旧托管文件）。
// 注意：不执行下载脚本；不触碰用户自定义文件；源码仓库布局（同时有多个宿主清单）只读检查、拒绝覆盖。
const DEFAULT_REPO = process.env.E2E_SUITE_UPDATE_REPO || 'wang110-book/e2e-suite'
const DEFAULT_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const INSTALLED_MANIFEST = '.e2e-suite-installed-manifest.json'
const TAGS_PER_PAGE = 30
let applying = false

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')
const BINARY_EXT = /\.(?:png|jpe?g|gif|ico|dll|exe|zip|gz|woff2?|ttf|eot|pdf|docx|xlsx|pptx)$/i
function normalizedContent(buf, rel) {
  if (BINARY_EXT.test(rel)) return buf
  return Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
}
const semverParts = v => { const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '')); return m ? m.slice(1).map(Number) : null }
function compareSemver(a, b) {
  const pa = semverParts(a), pb = semverParts(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i]
  return 0
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

export function detectPluginLayout(pluginRoot) {
  const has = rel => fs.existsSync(path.join(pluginRoot, rel))
  // 源码仓库的 e2e-suite/ 同时包含 .antigravity-plugin（安装后该目录会被映射成根 plugin.json）
  if (has('.antigravity-plugin/plugin.json')) return 'source'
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
  const abs = path.resolve(root, norm)
  const base = path.resolve(root)
  if (abs !== base && !abs.startsWith(base + path.sep)) throw Error('path-outside-root: ' + rel)
  return abs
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
  if (layout === 'codex') return sourceRel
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
    schemaVersion: 1, root: typeof raw.root === 'string' && safeRel(raw.root) ? raw.root : 'e2e-suite',
    version: raw.version, tag: typeof raw.tag === 'string' ? raw.tag : 'v' + raw.version,
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : '',
    notes: typeof raw.notes === 'string' ? raw.notes : '', files,
  }
}

async function fetchText(fetchImpl, url) {
  const res = await fetchImpl(url, { headers: { 'User-Agent': 'e2e-suite-updater', Accept: 'application/json, text/plain, */*' } })
  if (!res || !res.ok) {
    const err = Error('http-' + (res?.status || 'error'))
    err.status = res?.status || 0
    throw err
  }
  return await res.text()
}

async function fetchBytes(fetchImpl, url) {
  const res = await fetchImpl(url, { headers: { 'User-Agent': 'e2e-suite-updater', Accept: '*/*' } })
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

export function planUpdate(pluginRoot, layout, manifest) {
  const targets = buildTargets(layout, manifest)
  const targetPaths = new Set([...targets.values()].map(v => v.target))
  const added = [], updated = [], deleted = [], keptLocal = []
  let unchanged = 0
  for (const [source, { target, meta }] of targets) {
    const abs = safeJoin(pluginRoot, target)
    if (!fs.existsSync(abs)) { added.push({ path: target, source, sha256: meta.sha256, size: meta.size }); continue }
    const buf = fs.readFileSync(abs)
    const norm = normalizedContent(buf, target)
    const hash = sha256(norm)
    if (hash === meta.sha256 && norm.length === meta.size) { unchanged++; continue }
    updated.push({ path: target, source, sha256: meta.sha256, size: meta.size })
  }
  const old = readInstalledManifest(pluginRoot)
  if (old && old.layout === layout) {
    for (const [oldPath, oldMeta] of Object.entries(old.files || {})) {
      const rel = safeRel(oldPath)
      if (!rel || targetPaths.has(rel)) continue
      const abs = safeJoin(pluginRoot, rel)
      if (!fs.existsSync(abs)) continue
      const current = sha256(normalizedContent(fs.readFileSync(abs), rel))
      if (current === String(oldMeta?.sha256 || '').toLowerCase()) deleted.push({ path: rel, sha256: current })
      else keptLocal.push({ path: rel, reason: 'modified-locally' })
    }
  }
  return { added, updated, deleted, keptLocal, unchanged }
}

async function fetchLatestTag(fetchImpl, repo) {
  const text = await fetchText(fetchImpl, `https://api.github.com/repos/${repo}/tags?per_page=${TAGS_PER_PAGE}`)
  const arr = JSON.parse(text)
  if (!Array.isArray(arr)) return null
  const tags = arr.map(x => String(x?.name || '')).filter(t => /^v\d+\.\d+\.\d+$/.test(t))
  tags.sort((a, b) => compareSemver(b.slice(1), a.slice(1)))
  return tags[0] || null
}

async function fetchManifest(fetchImpl, repo, tag) {
  const text = await fetchText(fetchImpl, `https://raw.githubusercontent.com/${repo}/${tag}/update-manifest.json`)
  return validateManifest(JSON.parse(text))
}

export async function checkForPluginUpdate({ pluginRoot = DEFAULT_PLUGIN_ROOT, fetchImpl = globalThis.fetch, repo = DEFAULT_REPO } = {}) {
  const layout = detectPluginLayout(pluginRoot)
  const currentVersion = readInstalledVersion(pluginRoot, layout)
  if (layout === 'source' || layout === 'unknown') {
    return { ok: true, updatable: false, reason: 'source-repo', layout, currentVersion, hasUpdate: false }
  }
  let latestTag
  try { latestTag = await fetchLatestTag(fetchImpl, repo) } catch (e) {
    return { ok: false, reason: 'network-error', error: String(e.message || e), layout, currentVersion }
  }
  if (!latestTag) return { ok: false, reason: 'no-release-tags', layout, currentVersion }
  const latestVersion = latestTag.slice(1)
  if (compareSemver(latestVersion, currentVersion) <= 0) {
    return { ok: true, updatable: true, layout, currentVersion, latestVersion, latestTag, hasUpdate: false }
  }
  let manifest
  try { manifest = await fetchManifest(fetchImpl, repo, latestTag) } catch (e) {
    return { ok: false, reason: e.status === 404 ? 'manifest-missing' : 'network-error', error: String(e.message || e), layout, currentVersion, latestVersion, latestTag }
  }
  if (!manifest) return { ok: false, reason: 'invalid-manifest', layout, currentVersion, latestVersion, latestTag }
  if (compareSemver(manifest.version, latestVersion) !== 0) {
    return { ok: false, reason: 'invalid-manifest', layout, currentVersion, latestVersion, latestTag }
  }
  const diff = planUpdate(pluginRoot, layout, manifest)
  return {
    ok: true, updatable: true, layout, currentVersion, latestVersion, latestTag, hasUpdate: true,
    notes: manifest.notes, generatedAt: manifest.generatedAt, diff,
  }
}

function atomicWrite(abs, data) {
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  const tmp = abs + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  fs.writeFileSync(tmp, data)
  try { fs.renameSync(tmp, abs) } catch (e) {
    try { fs.rmSync(abs, { force: true }); fs.renameSync(tmp, abs) } catch { fs.rmSync(tmp, { force: true }); throw e }
  }
}

export async function applyPluginUpdate({ pluginRoot = DEFAULT_PLUGIN_ROOT, tag, fetchImpl = globalThis.fetch, repo = DEFAULT_REPO } = {}) {
  const layout = detectPluginLayout(pluginRoot)
  const currentVersion = readInstalledVersion(pluginRoot, layout)
  if (layout === 'source' || layout === 'unknown') return { ok: false, reason: 'source-repo', layout, currentVersion }
  if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(tag)) return { ok: false, reason: 'invalid-tag', layout, currentVersion }
  if (applying) return { ok: false, reason: 'busy', layout, currentVersion }
  applying = true
  try {
    let manifest
    try { manifest = await fetchManifest(fetchImpl, repo, tag) } catch (e) {
      return { ok: false, reason: e.status === 404 ? 'manifest-missing' : 'network-error', error: String(e.message || e), layout, currentVersion }
    }
    if (!manifest) return { ok: false, reason: 'invalid-manifest', layout, currentVersion }
    if (compareSemver(manifest.version, currentVersion) <= 0) {
      return { ok: false, reason: 'not-newer', layout, currentVersion, latestVersion: manifest.version }
    }
    const diff = planUpdate(pluginRoot, layout, manifest)
    const changes = diff.added.length + diff.updated.length + diff.deleted.length
    if (!changes) {
      return { ok: true, applied: false, reason: 'up-to-date', layout, currentVersion, latestVersion: manifest.version, added: 0, updated: 0, deleted: 0, keptLocal: diff.keptLocal.length }
    }
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-suite-update-'))
    const oldManifestRaw = fs.existsSync(path.join(pluginRoot, INSTALLED_MANIFEST)) ? fs.readFileSync(path.join(pluginRoot, INSTALLED_MANIFEST), 'utf8') : null
    const existed = new Set()
    const created = []
    const backup = rel => {
      const abs = safeJoin(pluginRoot, rel)
      if (!fs.existsSync(abs)) return
      existed.add(rel)
      const dst = path.join(backupDir, ...rel.split('/'))
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(abs, dst)
    }
    for (const item of diff.updated) backup(item.path)
    for (const item of diff.deleted) backup(item.path)
    try {
      for (const item of [...diff.added, ...diff.updated]) {
        const rawUrl = `https://raw.githubusercontent.com/${repo}/${tag}/${manifest.root}/${item.source.split('/').map(encodeURIComponent).join('/')}`
        const buf = normalizedContent(await fetchBytes(fetchImpl, rawUrl), item.path)
        if (sha256(buf) !== item.sha256) throw Error('checksum-mismatch: ' + item.path)
        if (!existed.has(item.path)) created.push(item.path)
        atomicWrite(safeJoin(pluginRoot, item.path), buf)
      }
      for (const item of diff.deleted) {
        const abs = safeJoin(pluginRoot, item.path)
        if (fs.existsSync(abs) && sha256(normalizedContent(fs.readFileSync(abs), item.path)) === item.sha256) fs.unlinkSync(abs)
      }
      const files = {}
      for (const [source, { target, meta }] of buildTargets(layout, manifest)) {
        files[target] = { source, sha256: meta.sha256, size: meta.size }
      }
      atomicWrite(path.join(pluginRoot, INSTALLED_MANIFEST), JSON.stringify({
        schemaVersion: 1, version: manifest.version, tag, layout, updatedAt: new Date().toISOString(), files,
      }, null, 2) + '\n')
      fs.rmSync(backupDir, { recursive: true, force: true })
      return {
        ok: true, applied: true, layout, version: manifest.version, tag,
        added: diff.added.length, updated: diff.updated.length, deleted: diff.deleted.length,
        keptLocal: diff.keptLocal.length, restartRequired: true,
      }
    } catch (e) {
      // 回滚：恢复备份文件、删除本次新增文件、恢复旧清单
      for (const rel of existed) {
        const src = path.join(backupDir, ...rel.split('/'))
        try { atomicWrite(safeJoin(pluginRoot, rel), fs.readFileSync(src)) } catch {}
      }
      for (const rel of created) {
        if (existed.has(rel)) continue
        try { fs.rmSync(safeJoin(pluginRoot, rel), { force: true }) } catch {}
      }
      try {
        if (oldManifestRaw === null) fs.rmSync(path.join(pluginRoot, INSTALLED_MANIFEST), { force: true })
        else atomicWrite(path.join(pluginRoot, INSTALLED_MANIFEST), oldManifestRaw)
      } catch {}
      fs.rmSync(backupDir, { recursive: true, force: true })
      return { ok: false, reason: 'apply-failed', error: String(e.message || e), rolledBack: true, layout, currentVersion }
    }
  } finally {
    applying = false
  }
}
