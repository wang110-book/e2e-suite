import fs from 'node:fs'
import path from 'node:path'
import { execFile, spawnSync } from 'node:child_process'

const DEFAULT_TTL_MS = 1500
const MAX_TTL_MS = 30_000
const MAX_CACHE_ENTRIES = 64
const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024

const STATUS_ARGS = [
  '--no-optional-locks',
  'status',
  '--porcelain=v2',
  '--branch',
  '--no-ahead-behind',
  '-z',
  '--no-renames',
  '--untracked-files=all',
  '--',
  '.',
]

const OID_RE = /^([0-9a-f]{40}|[0-9a-f]{64})$/i
const BRANCH_OID_RE = /^# branch\.oid ([0-9a-f]{40}|[0-9a-f]{64})$/
const ORDINARY_RE = /^1 ([.MADRCU?!]{2}) [^ ]+ \d+ \d+ \d+ [0-9a-f]+ [0-9a-f]+ (.+)$/s
const UNMERGED_RE = /^u ([.MADRCU?!]{2}) [^ ]+ \d+ \d+ \d+ \d+ [0-9a-f]+ [0-9a-f]+ [0-9a-f]+ (.+)$/s
const RENAME_COPY_RE = /^2 ([.MADRCU?!]{2}) [^ ]+ \d+ \d+ \d+ [0-9a-f]+ [0-9a-f]+ [^ ]+ (.+)$/s

const cache = new Map()
const prefixCache = new Map()
const epochs = new Map()
const inflight = new Map()
let globalEpoch = 0

const stats = {
  hits: 0,
  misses: 0,
  coalesced: 0,
  invalidations: 0,
  fingerprintMisses: 0,
  fastHeads: 0,
}

export function getGitStatusCacheStats() {
  return { ...stats, cacheSize: cache.size, inflightSize: inflight.size }
}

export function resetGitStatusCacheStats() {
  stats.hits = 0
  stats.misses = 0
  stats.coalesced = 0
  stats.invalidations = 0
  stats.fingerprintMisses = 0
  stats.fastHeads = 0
}

function hasCustomGitEnv() {
  return Boolean(process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE)
}

function resolveTtlMs(override) {
  const raw = override !== undefined ? override : process.env.E2E_SUITE_GIT_STATUS_TTL_MS
  if (raw === undefined || raw === '') return DEFAULT_TTL_MS
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(MAX_TTL_MS, Math.floor(n))
}

function normalizeRootKey(root) {
  let dir = path.resolve(root)
  try { dir = fs.realpathSync.native(dir) } catch {}
  return process.platform === 'win32' ? dir.toLowerCase().replaceAll('\\', '/') : dir
}

function currentEpoch(key) {
  return `${globalEpoch}:${epochs.get(key) || 0}`
}

function setBounded(map, key, value, max = MAX_CACHE_ENTRIES) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export function invalidateGitStatusCache(root) {
  stats.invalidations++
  if (root === undefined || root === null || root === '') {
    globalEpoch++
    cache.clear()
    prefixCache.clear()
    inflight.clear()
    return
  }
  const key = normalizeRootKey(root)
  if (epochs.size >= 256 && !epochs.has(key)) {
    const oldest = epochs.keys().next().value
    if (oldest !== undefined) epochs.delete(oldest)
  }
  epochs.set(key, (epochs.get(key) || 0) + 1)
  cache.delete(key)
  for (const pk of [...prefixCache.keys()]) {
    if (pk.startsWith(key + '|') || pk === key) prefixCache.delete(pk)
  }
}

export function resolveGitDirs(root) {
  if (!root || hasCustomGitEnv()) return null
  let cur = path.resolve(root)
  try { cur = fs.realpathSync.native(cur) } catch {}
  const start = cur
  for (;;) {
    const dotGit = path.join(cur, '.git')
    let st = null
    try { st = fs.lstatSync(dotGit) } catch {}
    if (st) {
      let gitDir = dotGit
      if (st.isFile()) {
        try {
          const text = fs.readFileSync(dotGit, 'utf8')
          const m = /^gitdir:\s*(.+)$/mi.exec(text)
          if (!m) return null
          gitDir = path.resolve(cur, m[1].trim())
        } catch {
          return null
        }
      } else if (!st.isDirectory()) {
        return null
      }
      let commonDir = gitDir
      try {
        const commonRel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()
        if (commonRel) commonDir = path.resolve(gitDir, commonRel)
      } catch {}
      const isRepoRoot = normalizeRootKey(start) === normalizeRootKey(cur)
      return { workTreeRoot: cur, gitDir, commonDir, isRepoRoot }
    }
    const parent = path.dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}

function isSafeRefName(ref) {
  if (!ref || path.isAbsolute(ref) || /[\\\0\r\n]/.test(ref)) return false
  const parts = ref.split('/')
  return parts.every(p => p && p !== '.' && p !== '..')
}

function readLooseRef(gitDirs, refName) {
  if (!isSafeRefName(refName)) return undefined
  const candidates = [path.join(gitDirs.gitDir, refName)]
  if (gitDirs.commonDir && gitDirs.commonDir !== gitDirs.gitDir) {
    candidates.push(path.join(gitDirs.commonDir, refName))
  }
  for (const file of candidates) {
    try {
      const value = fs.readFileSync(file, 'utf8').trim()
      if (OID_RE.test(value)) return value.toLowerCase()
    } catch {}
  }
  return undefined
}

const packedRefsCache = new Map()
function readPackedRef(gitDirs, refName) {
  const dirs = [gitDirs.gitDir]
  if (gitDirs.commonDir && gitDirs.commonDir !== gitDirs.gitDir) dirs.push(gitDirs.commonDir)
  for (const dir of dirs) {
    const file = path.join(dir, 'packed-refs')
    const sig = statSignature(file)
    if (sig === 'missing') continue
    let table = packedRefsCache.get(file)
    if (!table || table.sig !== sig) {
      try {
        const refs = new Map()
        for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
          if (!raw || raw.startsWith('#') || raw.startsWith('^')) continue
          const sp = raw.indexOf(' ')
          if (sp > 0) {
            const oid = raw.slice(0, sp).trim().toLowerCase()
            const name = raw.slice(sp + 1).trim()
            if (OID_RE.test(oid) && name) refs.set(name, oid)
          }
        }
        table = { sig, refs }
        if (packedRefsCache.size >= 32) packedRefsCache.delete(packedRefsCache.keys().next().value)
        packedRefsCache.set(file, table)
      } catch {
        continue
      }
    }
    if (table.refs.has(refName)) return table.refs.get(refName)
  }
  return undefined
}

export function readGitHeadFast(root) {
  if (process.env.TEST_GATE_GIT_CHECK === '0') return null
  const gitDirs = resolveGitDirs(root)
  if (!gitDirs) return undefined
  try {
    const headText = fs.readFileSync(path.join(gitDirs.gitDir, 'HEAD'), 'utf8').trim()
    if (OID_RE.test(headText)) {
      stats.fastHeads++
      return headText.toLowerCase()
    }
    const refMatch = /^ref:\s*(.+)$/.exec(headText)
    if (!refMatch) return undefined
    const refName = refMatch[1].trim()
    const sha = readLooseRef(gitDirs, refName) || readPackedRef(gitDirs, refName)
    if (sha) {
      stats.fastHeads++
      return sha
    }
  } catch {}
  return undefined
}

function statSignature(file) {
  try {
    const st = fs.statSync(file)
    return `${st.mtimeMs}:${st.size}:${st.ctimeMs}`
  } catch {
    return 'missing'
  }
}

export function readGitIndexSignature(root) {
  const gitDirs = resolveGitDirs(root)
  if (!gitDirs) return null
  return statSignature(path.join(gitDirs.gitDir, 'index'))
}

function readGitFingerprint(gitDirs) {
  if (!gitDirs) return null
  try {
    const headText = fs.readFileSync(path.join(gitDirs.gitDir, 'HEAD'), 'utf8').trim()
    let refPart = ''
    if (headText.startsWith('ref:')) {
      const refName = headText.slice(4).trim()
      if (!isSafeRefName(refName)) return null
      refPart = readLooseRef(gitDirs, refName) || 'packed-or-missing'
    }
    const indexSig = statSignature(path.join(gitDirs.gitDir, 'index'))
    const packedSig = statSignature(path.join(gitDirs.commonDir, 'packed-refs'))
    return `${headText}|${refPart}|${indexSig}|${packedSig}`
  } catch {
    return null
  }
}

export function parsePorcelainV2(stdout) {
  const tokens = String(stdout || '').split('\0')
  let head = null
  let unparsed = false
  const entries = []
  for (let i = 0; i < tokens.length; i++) {
    const row = tokens[i]
    if (!row) continue
    if (row.startsWith('# ')) {
      const m = BRANCH_OID_RE.exec(row)
      if (m) head = m[1]
      continue
    }
    if (row.startsWith('? ')) {
      const repoPath = row.slice(2)
      entries.push({ xy: '??', repoPath, v1Row: '?? ' + repoPath })
      continue
    }
    let m = ORDINARY_RE.exec(row)
    if (m) {
      const xy = m[1].replace(/\./g, ' ')
      const repoPath = m[2]
      entries.push({ xy, repoPath, v1Row: `${xy} ${repoPath}` })
      continue
    }
    m = UNMERGED_RE.exec(row)
    if (m) {
      const xy = m[1].replace(/\./g, ' ')
      const repoPath = m[2]
      entries.push({ xy, repoPath, v1Row: `${xy} ${repoPath}` })
      continue
    }
    m = RENAME_COPY_RE.exec(row)
    if (m) {
      const xy = m[1].replace(/\./g, ' ')
      const repoPath = m[2]
      entries.push({ xy, repoPath, v1Row: `${xy} ${repoPath}` })
      if (i + 1 < tokens.length) i++
      continue
    }
    unparsed = true
  }
  return { head, entries, unparsed, clean: entries.length === 0 && !unparsed }
}

function attachPrefix(rawEntries, prefix) {
  const hasPrefix = Boolean(prefix)
  const prefixLower = hasPrefix ? prefix.toLowerCase() : ''
  return rawEntries.map(entry => {
    const exactPrefixMatch = !hasPrefix
      || entry.repoPath.startsWith(prefix)
      || (process.platform === 'win32' && entry.repoPath.toLowerCase().startsWith(prefixLower))
    const relPath = exactPrefixMatch ? entry.repoPath.slice(prefix.length) : entry.repoPath
    return { ...entry, relPath, exactPrefixMatch }
  })
}

function resolvePrefixSync(root, key, gitDirs) {
  if (gitDirs?.isRepoRoot === true) return ''
  const pKey = `${key}|${gitDirs?.gitDir || ''}`
  if (!hasCustomGitEnv() && prefixCache.has(pKey)) return prefixCache.get(pKey)
  const res = spawnSync('git', ['rev-parse', '--show-prefix'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  })
  if (res.error || res.status !== 0) return null
  const prefix = (res.stdout || '').replace(/\r?\n$/, '')
  if (!hasCustomGitEnv()) setBounded(prefixCache, pKey, prefix)
  return prefix
}

function resolvePrefixAsync(root, key, gitDirs) {
  if (gitDirs?.isRepoRoot === true) return Promise.resolve('')
  const pKey = `${key}|${gitDirs?.gitDir || ''}`
  if (!hasCustomGitEnv() && prefixCache.has(pKey)) return Promise.resolve(prefixCache.get(pKey))
  return new Promise(resolve => {
    execFile('git', ['rev-parse', '--show-prefix'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    }, (err, stdout) => {
      if (err) {
        resolve(null)
        return
      }
      const prefix = String(stdout || '').replace(/\r?\n$/, '')
      if (!hasCustomGitEnv()) setBounded(prefixCache, pKey, prefix)
      resolve(prefix)
    })
  })
}

function disabledSnapshot() {
  return {
    disabled: true,
    ok: true,
    isRepo: false,
    head: null,
    prefix: '',
    hasPrefix: true,
    clean: true,
    unparsed: false,
    entries: [],
    error: null,
    status: 0,
  }
}

function buildSnapshot(ok, isRepo, parsed, prefix, hasPrefix, error, status) {
  const entries = parsed ? attachPrefix(parsed.entries, prefix) : []
  return {
    disabled: false,
    ok,
    isRepo,
    head: parsed?.head ?? null,
    prefix: prefix ?? '',
    hasPrefix,
    clean: Boolean(ok && isRepo && parsed?.clean),
    unparsed: Boolean(parsed?.unparsed),
    entries,
    error: error || null,
    status,
  }
}

function tryCacheHit(key, opts, curEpoch, ttlMs) {
  if (opts.fresh || ttlMs <= 0 || hasCustomGitEnv()) return null
  const item = cache.get(key)
  if (!item) return null
  if (Date.now() - item.at >= ttlMs) {
    cache.delete(key)
    return null
  }
  if (item.epoch !== curEpoch) {
    cache.delete(key)
    return null
  }
  if (opts.needPrefix && !item.snapshot.hasPrefix) return null
  const fp = readGitFingerprint(item.gitDirs)
  if (fp === null || item.fingerprint === null || fp !== item.fingerprint) {
    stats.fingerprintMisses++
    cache.delete(key)
    return null
  }
  stats.hits++
  return item.snapshot
}

function storeCache(key, curEpoch, gitDirs, snapshot, fingerprint) {
  if (hasCustomGitEnv() || !snapshot.ok || !snapshot.isRepo || currentEpoch(key) !== curEpoch) return
  if (fingerprint === null) return
  setBounded(cache, key, {
    at: Date.now(),
    epoch: curEpoch,
    gitDirs,
    fingerprint,
    snapshot,
  })
}

export function getGitStatusSync(root, opts = {}) {
  if (process.env.TEST_GATE_GIT_CHECK === '0') return disabledSnapshot()
  const key = normalizeRootKey(root)
  const curEpoch = currentEpoch(key)
  const ttlMs = resolveTtlMs(opts.ttlMs)
  const hit = tryCacheHit(key, opts, curEpoch, ttlMs)
  if (hit) return hit

  stats.misses++
  const gitDirs = resolveGitDirs(root)
  const fingerprint = readGitFingerprint(gitDirs)
  const r = spawnSync('git', STATUS_ARGS, {
    cwd: root,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: DEFAULT_MAX_BUFFER,
  })
  if (r.error) {
    return buildSnapshot(false, Boolean(gitDirs), null, '', false, r.error, null)
  }
  if (r.status === 128) {
    return buildSnapshot(false, false, null, '', true, null, 128)
  }
  if (r.status !== 0) {
    return buildSnapshot(false, Boolean(gitDirs), null, '', false, null, r.status)
  }
  const parsed = parsePorcelainV2(r.stdout)
  let prefix = ''
  let hasPrefix = true
  if (parsed.entries.length > 0 || opts.needPrefix) {
    if (gitDirs?.isRepoRoot === true) {
      prefix = ''
      hasPrefix = true
    } else {
      const resolved = resolvePrefixSync(root, key, gitDirs)
      if (resolved === null) {
        return buildSnapshot(false, true, parsed, '', false, Error('无法解析模块 Git 前缀'), 0)
      }
      prefix = resolved
      hasPrefix = true
    }
  } else if (gitDirs?.isRepoRoot !== true) {
    hasPrefix = false
  }
  const snapshot = buildSnapshot(true, true, parsed, prefix, hasPrefix, null, 0)
  storeCache(key, curEpoch, gitDirs, snapshot, fingerprint)
  return snapshot
}

function normalizeExecFileError(err) {
  if (!err) return { error: null, status: 0 }
  if (typeof err.code === 'number') {
    return { error: null, status: err.code }
  }
  if (err.killed && !err.code) {
    return { error: Object.assign(new Error(err.message || '执行超时'), { code: 'ETIMEDOUT' }), status: null }
  }
  return { error: err, status: typeof err.status === 'number' ? err.status : null }
}

export function getGitStatusAsync(root, opts = {}) {
  if (process.env.TEST_GATE_GIT_CHECK === '0') return Promise.resolve(disabledSnapshot())
  const key = normalizeRootKey(root)
  const curEpoch = currentEpoch(key)
  const ttlMs = resolveTtlMs(opts.ttlMs)
  const hit = tryCacheHit(key, opts, curEpoch, ttlMs)
  if (hit) return Promise.resolve(hit)

  const existing = inflight.get(key)
  if (existing && !opts.fresh && existing.epoch === curEpoch && (!opts.needPrefix || existing.needPrefix)) {
    stats.coalesced++
    return existing.promise
  }

  stats.misses++
  const gitDirs = resolveGitDirs(root)
  const fingerprint = readGitFingerprint(gitDirs)
  const needPrefix = Boolean(opts.needPrefix)

  const promise = new Promise(resolve => {
    execFile('git', STATUS_ARGS, {
      cwd: root,
      encoding: 'utf8',
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: DEFAULT_MAX_BUFFER,
    }, async (err, stdout) => {
      if (err) {
        const { error, status } = normalizeExecFileError(err)
        if (status === 128 && !error) {
          resolve(buildSnapshot(false, false, null, '', true, null, 128))
        } else {
          resolve(buildSnapshot(false, Boolean(gitDirs), null, '', false, error, status))
        }
        return
      }
      const parsed = parsePorcelainV2(stdout)
      let prefix = ''
      let hasPrefix = true
      if (parsed.entries.length > 0 || needPrefix) {
        if (gitDirs?.isRepoRoot === true) {
          prefix = ''
          hasPrefix = true
        } else {
          const resolved = await resolvePrefixAsync(root, key, gitDirs)
          if (resolved === null) {
            resolve(buildSnapshot(false, true, parsed, '', false, Error('无法解析模块 Git 前缀'), 0))
            return
          }
          prefix = resolved
          hasPrefix = true
        }
      } else if (gitDirs?.isRepoRoot !== true) {
        hasPrefix = false
      }
      const snapshot = buildSnapshot(true, true, parsed, prefix, hasPrefix, null, 0)
      storeCache(key, curEpoch, gitDirs, snapshot, fingerprint)
      resolve(snapshot)
    })
  })

  const record = { epoch: curEpoch, needPrefix, promise }
  if (!opts.fresh) {
    inflight.set(key, record)
    promise.finally(() => {
      if (inflight.get(key) === record) inflight.delete(key)
    })
  }
  return promise
}
