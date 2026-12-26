import { readChannelMarker, CHANNEL_MARKER } from './plugin-channel.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

// 面板自更新：基于发布 tag + update-manifest.json 做增量同步（只写变化文件、只删旧托管文件）。
// 注意：不执行下载脚本；不触碰用户自定义文件；源码仓库布局（同时有多个宿主清单）只读检查、拒绝覆盖。
const OFFICIAL_REPO = 'wang110-book/e2e-suite'
const DEFAULT_REPO = process.env.E2E_SUITE_UPDATE_REPO || OFFICIAL_REPO
// Dual public-key slots (primary + offline backup rotation key).
// Populate with `node tools/sign-manifest.mjs --keygen --out-dir <outside-repo>` before cutting signed releases.
export const OFFICIAL_PUBLIC_KEYS = Object.freeze([
  Object.freeze({
    id: 'primary',
    spkiPem: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA9tFjGdSJawV3KW29vlZtcNuhx4PlpbyvDvNU6Pz0Jqo=\n-----END PUBLIC KEY-----\n',
  }),
  Object.freeze({
    id: 'backup',
    spkiPem: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAjuKyEdURp+FBs3XgrkgJqFIamkRQThxVUMGhbxET1lE=\n-----END PUBLIC KEY-----\n',
  }),
])

function parseEnvPublicKeys(env = process.env) {
  const raw = env?.E2E_SUITE_UPDATE_PUBLIC_KEYS
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    const valid = parsed.filter(k => k && typeof k.id === 'string' && typeof k.spkiPem === 'string' && k.spkiPem.includes('PUBLIC KEY'))
    return valid.length ? valid : null
  } catch {
    return null
  }
}

export function signManifestBytes(rawBytes, privateKeyPem, keyId = 'primary') {
  const payload = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes)
  const signature = crypto.sign(null, payload, privateKeyPem).toString('base64')
  return JSON.stringify({ schemaVersion: 1, algorithm: 'ed25519', keyId, signature }, null, 2) + '\n'
}

export function verifyManifestSignature(rawBytes, sigText, publicKeys) {
  if (!Array.isArray(publicKeys) || !publicKeys.length) return { ok: false, reason: 'signature-invalid' }
  let sig
  try { sig = JSON.parse(String(sigText || '')) } catch { return { ok: false, reason: 'signature-invalid' } }
  if (!sig || sig.schemaVersion !== 1 || sig.algorithm !== 'ed25519' || typeof sig.signature !== 'string' || !sig.signature.trim()) {
    return { ok: false, reason: 'signature-invalid' }
  }
  const sigBuf = Buffer.from(sig.signature, 'base64')
  if (!sigBuf.length) return { ok: false, reason: 'signature-invalid' }
  const payload = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes)
  const validKeys = publicKeys.filter(k => k && typeof k.id === 'string' && typeof k.spkiPem === 'string' && k.spkiPem.includes('PUBLIC KEY'))
  const ordered = typeof sig.keyId === 'string'
    ? [...validKeys.filter(k => k.id === sig.keyId), ...validKeys.filter(k => k.id !== sig.keyId)]
    : validKeys
  for (const key of ordered) {
    try {
      if (crypto.verify(null, payload, key.spkiPem, sigBuf)) {
        return { ok: true, keyId: key.id }
      }
    } catch {}
  }
  return { ok: false, reason: 'signature-invalid' }
}
const DEFAULT_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const INSTALLED_MANIFEST = '.e2e-suite-installed-manifest.json'
const TAGS_PER_PAGE = 100
const MAX_TAG_PAGES = 3
const NETWORK_TIMEOUT_MS = 20000
const DEV_MANIFEST_TARGETS = new Set(['plugin.json', '.zcode-plugin/plugin.json', '.codex-plugin/plugin.json'])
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
  // 只有「源码仓库工作区」才是 source：.git 位于本目录或上级仓库根（且上级有 marketplace 清单）。
  // 注意：ZCode 官方安装缓存目录也会同时包含 .zcode-plugin/.antigravity-plugin 目录，不能仅因有 .antigravity-plugin 就判为 source。
  const hasGitHere = has('.git')
  const hasGitAbove = fs.existsSync(path.join(pluginRoot, '..', '.git'))
  const hasMarketAbove = fs.existsSync(path.join(pluginRoot, '..', '.claude-plugin', 'marketplace.json'))
  if (has('.antigravity-plugin/plugin.json') && (hasGitHere || hasGitAbove || hasMarketAbove)) return 'source'
  // 已安装清单记录了真实宿主布局，优先尊重以避免多清单目录下误判或二次更新自翻转。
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
  if (!DEV_MANIFEST_TARGETS.has(target)) return buf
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
    schemaVersion: 1, root: typeof raw.root === 'string' && safeRel(raw.root) ? raw.root : 'e2e-suite',
    version: raw.version, tag: typeof raw.tag === 'string' ? raw.tag : 'v' + raw.version,
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : '',
    notes: typeof raw.notes === 'string' ? raw.notes : '', files,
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

function localManifestComparableHash(pluginRoot, target, buf) {
  if (!DEV_MANIFEST_TARGETS.has(target)) return normalizedContent(buf, target)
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
    if (DEV_MANIFEST_TARGETS.has(target)) {
      const cmpLocal = localManifestComparableHash(pluginRoot, target, buf)
      // If manifest differs only by preserved local track name, avoid spurious update loops.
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
      // Case-only rename on case-insensitive FS: old entry shares normKey with a new target entry.
      // Queue it in deleted so it is unlinked BEFORE the new-cased target is written, and force-queue the new target.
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
  return { added, updated, deleted, keptLocal, unchanged }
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
  const rawBytes = Buffer.from(text, 'utf8')
  return { manifest: validateManifest(JSON.parse(text)), rawBytes }
}

async function fetchManifestSignature(fetchImpl, repo, tag) {
  try {
    const text = await fetchText(fetchImpl, `https://raw.githubusercontent.com/${repo}/${tag}/update-manifest.sig`)
    return { found: true, text }
  } catch (e) {
    if (e?.status === 404) return { found: false, text: null }
    throw e
  }
}

async function verifyRemoteManifestSignature({ fetchImpl, repo, tag, rawBytes, publicKeys, requireSignature }) {
  const activeKeys = Array.isArray(publicKeys) ? publicKeys : (parseEnvPublicKeys() || OFFICIAL_PUBLIC_KEYS)
  if (!activeKeys.length) return { ok: true, status: 'unconfigured' }
  const isOfficial = String(repo || '').trim().toLowerCase() === OFFICIAL_REPO
  const mustVerify = requireSignature === true || (requireSignature !== false && isOfficial)
  if (!mustVerify) return { ok: true, status: 'skipped-custom-repo' }
  let fetched
  try {
    fetched = await fetchManifestSignature(fetchImpl, repo, tag)
  } catch (e) {
    return { ok: false, reason: 'network-error', error: String(e.message || e) }
  }
  if (!fetched.found) {
    return { ok: false, reason: 'signature-missing', error: '更新清单缺少 Ed25519 签名文件 update-manifest.sig' }
  }
  const v = verifyManifestSignature(rawBytes, fetched.text, activeKeys)
  if (!v.ok) {
    return { ok: false, reason: 'signature-invalid', error: '更新清单 Ed25519 签名校验失败，已拒绝更新' }
  }
  return { ok: true, status: 'verified', keyId: v.keyId }
}

export async function checkForPluginUpdate({ pluginRoot = DEFAULT_PLUGIN_ROOT, fetchImpl = globalThis.fetch, repo = DEFAULT_REPO, publicKeys, requireSignature } = {}) {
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
  let fetched
  try { fetched = await fetchManifest(fetchImpl, repo, latestTag) } catch (e) {
    return { ok: false, reason: e.status === 404 ? 'manifest-missing' : 'network-error', error: String(e.message || e), layout, currentVersion, latestVersion, latestTag }
  }
  const { manifest, rawBytes } = fetched
  if (!manifest) return { ok: false, reason: 'invalid-manifest', layout, currentVersion, latestVersion, latestTag }
  if (compareSemver(manifest.version, latestVersion) !== 0) {
    return { ok: false, reason: 'invalid-manifest', layout, currentVersion, latestVersion, latestTag }
  }
  const sig = await verifyRemoteManifestSignature({ fetchImpl, repo, tag: latestTag, rawBytes, publicKeys, requireSignature })
  if (!sig.ok) return { ok: false, reason: sig.reason, error: sig.error, layout, currentVersion, latestVersion, latestTag }
  const diff = planUpdate(pluginRoot, layout, manifest)
  return {
    ok: true, updatable: true, layout, currentVersion, latestVersion, latestTag, hasUpdate: true,
    notes: manifest.notes, generatedAt: manifest.generatedAt, diff, planHash: planHash(pluginRoot, layout, diff, manifest.files),
    signatureStatus: sig.status, ...(sig.keyId ? { signatureKeyId: sig.keyId } : {}),
  }
}

function atomicWrite(abs, data) {
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  const tmp = abs + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, abs) }
  finally { try { fs.rmSync(tmp, { force:true }) } catch {} }
}

function fileDigest(file) {
  return fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null
}

// Bind both sides of the preview, including edits to files already scheduled for replacement.
function planHash(root, layout, diff, source) {
  const actions = ['added','updated','deleted','keptLocal'].map(kind =>
    diff[kind].map(item => [item, fileDigest(safeJoin(root,item.path))]))
  return sha256(JSON.stringify([layout, source, actions,
    fileDigest(path.join(root, INSTALLED_MANIFEST)), fileDigest(path.join(root, CHANNEL_MARKER))]))
}
const stalePlan = () => ({ok:false, reason:'plan-stale', error:'安装目录或源码在预览后变化，请重新检查更新'})

// All bytes are staged before the first mutation. Verify each restoration and keep incomplete backups.
function installFiles(root, diff, writes, manifest) {
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(),'e2e-suite-update-'))
  const saved = new Map()
  let keep = false
  function replace(rel, data) {
    const abs = safeJoin(root, rel)
    const before = fileDigest(abs)
    const dst = path.join(backupDir, rel)
    if (before !== null) {
      fs.mkdirSync(path.dirname(dst), {recursive:true})
      fs.copyFileSync(abs,dst)
      if (fileDigest(dst) !== before) throw Error('备份不一致 ' + rel)
    }
    const after = data === null ? null : sha256(data)
    if (data === null) fs.unlinkSync(abs)
    else atomicWrite(abs, data)
    saved.set(rel, {abs, dst, before, after})
    if (fileDigest(abs) !== after) throw Error('写入校验失败 ' + rel)
  }
  try {
    for (const item of diff.deleted) replace(item.path,null)
    for (const {item,data} of writes) replace(item.path,data)
    replace(INSTALLED_MANIFEST,JSON.stringify(manifest,null,2)+'\n')
    return {ok:true, applied:true, added:diff.added.length, updated:diff.updated.length, deleted:diff.deleted.length,
      keptLocal:diff.keptLocal.length, restartRequired:true}
  } catch (error) {
    const rollbackErrors = []
    for (const [rel,{abs,dst,before,after}] of [...saved].reverse()) {
      try {
        if (fileDigest(abs) !== after) throw Error('目标已另行修改')
        if (before === null) fs.unlinkSync(abs)
        else atomicWrite(abs,fs.readFileSync(dst))
        if (fileDigest(abs) !== before) throw Error('还原校验失败')
      } catch (e) { rollbackErrors.push({path:rel,error:e.message}) }
    }
    keep = rollbackErrors.length > 0
    return {ok:false, reason:'apply-failed', rolledBack:!keep, error: error.message +
      (keep ? '。部分文件未还原，备份位于 ' + backupDir : ''), ...(keep ? {backupDir,rollbackErrors} : {})}
  } finally {
    if (!keep) try { fs.rmSync(backupDir,{recursive:true,force:true}) } catch {}
  }
}

export async function applyPluginUpdate({ pluginRoot = DEFAULT_PLUGIN_ROOT, tag, expectedPlanHash, fetchImpl = globalThis.fetch, repo = DEFAULT_REPO, publicKeys, requireSignature } = {}) {
  const layout = detectPluginLayout(pluginRoot)
  const currentVersion = readInstalledVersion(pluginRoot, layout)
  if (layout === 'source' || layout === 'unknown') return { ok: false, reason: 'source-repo', layout, currentVersion }
  if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(tag)) return { ok: false, reason: 'invalid-tag', layout, currentVersion }
  if (applying) return { ok: false, reason: 'busy', layout, currentVersion }
  applying = true
  try {
    let fetched
    try { fetched = await fetchManifest(fetchImpl, repo, tag) } catch (e) {
      return { ok: false, reason: e.status === 404 ? 'manifest-missing' : 'network-error', error: String(e.message || e), layout, currentVersion }
    }
    const { manifest, rawBytes } = fetched
    if (!manifest) return { ok: false, reason: 'invalid-manifest', layout, currentVersion }
    if (compareSemver(manifest.version, currentVersion) <= 0) {
      return { ok: false, reason: 'not-newer', layout, currentVersion, latestVersion: manifest.version }
    }
    const sig = await verifyRemoteManifestSignature({ fetchImpl, repo, tag, rawBytes, publicKeys, requireSignature })
    if (!sig.ok) return { ok: false, reason: sig.reason, error: sig.error, layout, currentVersion }
    const diff = planUpdate(pluginRoot, layout, manifest)
    const preview = planHash(pluginRoot,layout,diff,manifest.files)
    if (expectedPlanHash && preview !== expectedPlanHash) return stalePlan()
    const changes = diff.added.length + diff.updated.length + diff.deleted.length
    if (!changes) {
      return { ok: true, applied: false, reason: 'up-to-date', layout, currentVersion, latestVersion: manifest.version, added: 0, updated: 0, deleted: 0, keptLocal: diff.keptLocal.length, signatureStatus: sig.status, ...(sig.keyId ? { signatureKeyId: sig.keyId } : {}) }
    }
    try {
      const pendingWrites = []
      for (const item of [...diff.added, ...diff.updated]) {
        const rawUrl = `https://raw.githubusercontent.com/${repo}/${tag}/${manifest.root}/${item.source.split('/').map(encodeURIComponent).join('/')}`
        const buf = normalizedContent(await fetchBytes(fetchImpl, rawUrl), item.path)
        if (sha256(buf) !== item.sha256) throw Error('checksum-mismatch: ' + item.path)
        pendingWrites.push({ item, data: mergePreservedManifestName(pluginRoot, item.path, buf) })
      }
      if (planHash(pluginRoot,layout,planUpdate(pluginRoot,layout,manifest),manifest.files) !== preview) return stalePlan()
      const files = {}
      for (const [source, { target, meta }] of buildTargets(layout, manifest)) {
        files[target] = { source, sha256:meta.sha256, size:meta.size }
      }
      return { layout,currentVersion,latestVersion:manifest.version,version:manifest.version,tag,
        signatureStatus: sig.status, ...(sig.keyId ? { signatureKeyId: sig.keyId } : {}),
        ...installFiles(pluginRoot,diff,pendingWrites,{schemaVersion:1, version:manifest.version,tag,layout,updatedAt:new Date().toISOString(),files}) }
    } catch (e) { return {ok:false,reason:'apply-failed',error:e.message,rolledBack:true,layout,currentVersion} }
  } finally {
    applying = false
  }
}

// 开发版通道：从本机仓库源码目录同步托管文件（只同步托管代码与官方技能，不触碰数据目录、用户自定义文件和 channel 标记）
const DEV_EXCLUDE_DIRS = new Set(['node_modules', '.git'])
function collectDevFiles(devSourceDir,layout) {
  const files = {}
  function walk(dir, base) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (DEV_EXCLUDE_DIRS.has(e.name)) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full, base)
      else if (e.isFile()) {
        const rel = path.relative(base, full).replaceAll('\\', '/')
        if (rel === CHANNEL_MARKER || rel === INSTALLED_MANIFEST) continue
        const buf = normalizedContent(fs.readFileSync(full), rel)
        files[rel] = { sha256: sha256(buf), size: buf.length }
      }
    }
  }
  // 源目录若是仓库根（含 e2e-suite/ 子目录），取 e2e-suite/ 作为插件源根
  const srcRoot = fs.existsSync(path.join(devSourceDir, 'e2e-suite', 'mcp', 'project.html'))
    ? path.join(devSourceDir, 'e2e-suite') : devSourceDir
  // 只收集托管目录与托管清单文件（不收集用户自定义插件配置目录下非官方文件，但收集 skills/ 顶层入口与 catalog/skills 官方目录）
  const descriptor = '.' + layout + '-plugin/plugin.json'
  const identity = readJson(path.join(srcRoot, descriptor))
  if (identity?.name !== 'e2e-suite' || !/^\d+\.\d+\.\d+$/.test(identity.version)) return null
  walk(srcRoot, srcRoot)
  if (![descriptor,'mcp/server.mjs','mcp/project.html','lib/gate-core.mjs'].every(rel => files[rel]?.size > 0)) return null
  const allowedTop = new Set(['lib', 'mcp', 'hooks', 'assets', 'skills', 'catalog', '.zcode-plugin', '.antigravity-plugin', '.codex-plugin'])
  const filtered = {}
  for (const [rel, meta] of Object.entries(files)) {
    const top = rel.split('/')[0]
    if (allowedTop.has(top)) filtered[rel] = meta
    else if (['hooks.json', '.mcp.json', 'mcp_config.json'].includes(rel)) filtered[rel] = meta
  }
  return { srcRoot, files: Object.fromEntries(Object.entries(filtered).sort(([a], [b]) => a.localeCompare(b))) }
}

// 开发版轨道清单身份保护：plugin.json 的 name 决定轨道身份（如 e2e-suite-dev，且反重力要求目录名==name），
// 差异同步以源清单为基础合并本地 name，既不覆盖轨道身份，也不因 name 不同误报永久差异。
function computeDevFileBytes(pluginRoot, srcRoot, source, target) {
  const raw = normalizedContent(fs.readFileSync(safeJoin(srcRoot, source)), target)
  return mergePreservedManifestName(pluginRoot, target, raw)
}

function computeDevBuildHash(sourceTargets) {
  const mappedFiles = {}
  for (const { source, target, meta } of sourceTargets) {
    mappedFiles[target] = { source, sha256: meta.sha256, size: meta.size }
  }
  mappedFiles.__sorted = undefined
  const ordered = Object.fromEntries(Object.entries(mappedFiles).filter(([, v]) => v).sort(([a], [b]) => a.localeCompare(b)))
  return { mappedFiles: ordered, buildHash: crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex').slice(0, 12) }
}

function planDevUpdate(pluginRoot, layout, srcRoot, files) {
  // 把源文件按当前宿主布局映射到目标路径（复用 mapTarget，源本身若已是 zcode 布局直接按 layout 过滤）
  const sourceTargets = []
  for (const [source] of Object.entries(files)) {
    const target = mapTarget(layout, source)
    if (!target) continue
    const buf = computeDevFileBytes(pluginRoot, srcRoot, source, target)
    sourceTargets.push({ source, target, meta: { sha256: sha256(buf), size: buf.length } })
  }
  const targetSet = new Set(sourceTargets.map(x => x.target))
  const targetKeys = new Set(sourceTargets.map(x => normKey(x.target)))
  const added = [], updated = [], deleted = [], keptLocal = []
  for (const { source, target, meta } of sourceTargets) {
    const abs = safeJoin(pluginRoot, target)
    if (!fs.existsSync(abs)) added.push({ path: target, source, sha256: meta.sha256, size: meta.size })
    else {
      const buf = normalizedContent(fs.readFileSync(abs), target)
      if (sha256(buf) !== meta.sha256 || buf.length !== meta.size) updated.push({ path: target, source, sha256: meta.sha256, size: meta.size })
    }
  }
  const old = readInstalledManifest(pluginRoot)
  const renamedKeys = new Set()
  if (old && old.layout === layout && old.files) {
    for (const [oldPath, oldMeta] of Object.entries(old.files)) {
      const rel = safeRel(oldPath)
      if (!rel || targetSet.has(rel)) continue
      const abs = safeJoin(pluginRoot, rel)
      if (!fs.existsSync(abs)) continue
      // 只删除上次托管清单中记录且本地未改动的文件；大小写重命名时旧路径必须先删再写新路径。
      const isCaseRename = CASE_INSENSITIVE_FS && targetKeys.has(normKey(rel))
      if (isCaseRename) renamedKeys.add(normKey(rel))
      const expectedHash = typeof oldMeta?.sha256 === 'string' && oldMeta.sha256 ? oldMeta.sha256.toLowerCase() : null
      const current = sha256(normalizedContent(fs.readFileSync(abs), rel))
      if (isCaseRename || expectedHash === null || current === expectedHash) deleted.push({ path: rel, sha256: current, caseRename: isCaseRename })
      else keptLocal.push({ path: rel, reason: 'modified-locally' })
    }
  }
  if (renamedKeys.size) {
    for (const { source, target, meta } of sourceTargets) {
      if (!renamedKeys.has(normKey(target))) continue
      if (!added.some(x => x.path === target) && !updated.some(x => x.path === target)) {
        updated.push({ path: target, source, sha256: meta.sha256, size: meta.size })
      }
    }
  }
  return { added, updated, deleted, keptLocal, sourceTargets }
}

export async function checkChannelUpdate({ pluginRoot = DEFAULT_PLUGIN_ROOT, channel, devSourceDir, fetchImpl = globalThis.fetch, repo = DEFAULT_REPO } = {}) {
  const resolvedChannel = channel || readChannelMarker(pluginRoot).channel || 'stable'
  if (resolvedChannel === 'dev') {
    const source = devSourceDir || readChannelMarker(pluginRoot).devSourceDir || null
    const currentVersion = readInstalledVersion(pluginRoot)
    if (!source || !fs.existsSync(source)) return { ok: false, reason: 'dev-source-missing', channel: 'dev', currentVersion }
    const layout = detectPluginLayout(pluginRoot)
    if (layout === 'source' || layout === 'unknown') return { ok: true, updatable: false, reason: 'source-repo', channel: 'dev', layout, currentVersion, hasUpdate: false }
    const src = collectDevFiles(source,layout)
    if (!src) return { ok:false, reason:'invalid-dev-source', error:'开发源缺少有效插件清单、面板、MCP 入口或门禁核心，已停止同步' }
    const { srcRoot, files } = src
    const sourceVersion = readInstalledVersion(srcRoot, 'source')
    const targetVersion = sourceVersion && sourceVersion !== '0.0.0' ? sourceVersion : currentVersion
    const diff = planDevUpdate(pluginRoot, layout, srcRoot, files)
    const hasUpdate = diff.added.length + diff.updated.length + diff.deleted.length > 0
    const { buildHash } = computeDevBuildHash(diff.sourceTargets)
    return {
      ok: true, updatable: true, channel: 'dev', layout, currentVersion,
      latestVersion: targetVersion, latestTag: 'dev-' + buildHash, buildHash,
      planHash: planHash(pluginRoot,layout,diff,buildHash), hasUpdate, notes: `本机开发版同步（源码：${srcRoot}）`,
      diff: { added: diff.added, updated: diff.updated, deleted: diff.deleted, keptLocal: diff.keptLocal },
    }
  }
  const res = await checkForPluginUpdate({ pluginRoot, fetchImpl, repo })
  return { ...res, channel: 'stable' }
}

export async function applyChannelUpdate({ pluginRoot = DEFAULT_PLUGIN_ROOT, channel, devSourceDir, tag, expectedBuildHash, expectedPlanHash, fetchImpl = globalThis.fetch, repo = DEFAULT_REPO } = {}) {
  const marker = readChannelMarker(pluginRoot)
  const resolvedChannel = channel || marker.channel || 'stable'
  if (resolvedChannel === 'stable') {
    const res = await applyPluginUpdate({ pluginRoot, tag, expectedPlanHash, fetchImpl, repo })
    return { ...res, channel: 'stable' }
  }
  const layout = detectPluginLayout(pluginRoot)
  const currentVersion = readInstalledVersion(pluginRoot, layout)
  if (layout === 'source' || layout === 'unknown') {
    return { ok: false, reason: 'source-repo', channel: 'dev', layout, currentVersion }
  }
  const source = devSourceDir || marker.devSourceDir
  if (!source || !fs.existsSync(source)) return { ok: false, reason: 'dev-source-missing', channel: 'dev', currentVersion }
  if (applying) return { ok: false, reason: 'busy', channel: 'dev', layout, currentVersion }
  applying = true
  try {
    const src = collectDevFiles(source,layout)
    if (!src) return { ok:false, reason:'invalid-dev-source', error:'开发源缺少有效插件清单、面板、MCP 入口或门禁核心，已停止同步' }
    const { srcRoot, files } = src
    const sourceVersion = readInstalledVersion(srcRoot, 'source')
    const targetVersion = sourceVersion && sourceVersion !== '0.0.0' ? sourceVersion : currentVersion
    const diff = planDevUpdate(pluginRoot, layout, srcRoot, files)
    const { mappedFiles, buildHash } = computeDevBuildHash(diff.sourceTargets)
    if (expectedPlanHash && planHash(pluginRoot,layout,diff,buildHash) !== expectedPlanHash) return stalePlan()
    if (expectedBuildHash && expectedBuildHash !== buildHash) {
      return { ok: false, reason: 'plan-stale', error: '源码在预览后已变化，请重新检查更新', channel: 'dev', layout, currentVersion }
    }
    if (!diff.added.length && !diff.updated.length && !diff.deleted.length) {
      return { ok: true, applied: false, reason: 'up-to-date', channel: 'dev', layout, currentVersion, added: 0, updated: 0, deleted: 0, keptLocal: diff.keptLocal.length, restartRequired: false }
    }
    try {
      const pendingWrites = []
      for (const item of [...diff.added, ...diff.updated]) {
        const { target, source: s } = diff.sourceTargets.find(x => x.target === item.path)
        const data = computeDevFileBytes(pluginRoot, srcRoot, s, target)
        if (sha256(data) !== item.sha256 || data.length !== item.size) throw Error('checksum-mismatch: ' + target)
        pendingWrites.push({ item, data })
      }
      return { channel:'dev',layout,currentVersion,version:targetVersion,buildHash,
        ...installFiles(pluginRoot,diff,pendingWrites,{schemaVersion:1,version:targetVersion,tag:'dev-'+buildHash,channel:'dev',layout,updatedAt:new Date().toISOString(),files:mappedFiles}) }
    } catch (e) { return {ok:false,reason:'apply-failed',error:e.message,rolledBack:true,channel:'dev',layout,currentVersion} }
  } finally {
    applying = false
  }
}
