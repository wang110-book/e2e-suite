import { resolveEffectiveDataHome } from './plugin-channel.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {redactDiagnostic} from './diagnostics.mjs'

export const defaults = {
  gateMode: 'smart', foregroundBudgetMs: 1200000,
  autoBaseline: true, namespaceWarnings: true,
}

export const UNLIMITED_BUDGET_MS = 2147483647

const LEGACY_KEYS = new Set(['level', 'mode', 'profile', 'deliveryMode', 'testScope', 'taskRepair', 'repairLimit', 'autoRepair'])

export const fields = {
  gateMode: { enum: ['smart', 'standard', 'strict'] },
  foregroundBudgetMs: { type: 'integer', minimum: 1, maximum: 3600000 },
  autoBaseline: { type: 'boolean' },
  namespaceWarnings: { type: 'boolean' },
}

export function migrateLegacySettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const key of Object.keys(fields)) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) out[key] = raw[key]
  }
  const hasLegacy = Object.keys(raw).some(k => LEGACY_KEYS.has(k))
  if (!Object.hasOwn(out, 'gateMode') && hasLegacy) {
    if (raw.profile === 'strict' || raw.testScope === 'full') {
      out.gateMode = 'strict'
    } else if (raw.profile === 'balanced' && (raw.deliveryMode === 'adaptive' || (typeof raw.level === 'number' && raw.level >= 4))) {
      out.gateMode = 'smart'
    } else if (Object.hasOwn(raw, 'level') || Object.hasOwn(raw, 'profile') || Object.hasOwn(raw, 'mode') || Object.hasOwn(raw, 'deliveryMode')) {
      out.gateMode = 'standard'
    }
  }
  return out
}

export function validateSettings(values, allowReset = false) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw Error('设置必须是对象')
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(fields, key)) throw Error('未知设置 ' + key)
    if (value === null && allowReset) continue
    const spec = fields[key]
    if (key === 'foregroundBudgetMs') {
      if (value !== UNLIMITED_BUDGET_MS && (!Number.isInteger(value) || value < 1 || value > 3600000)) {
        throw Error('foregroundBudgetMs 必须是 1 至 3600000 的整数')
      }
      continue
    }
    if (spec.enum && !spec.enum.includes(value)) throw Error(key + ' 可选 ' + spec.enum.join('、'))
    if (spec.type === 'boolean' && typeof value !== 'boolean') throw Error(key + ' 必须是布尔值')
    if (spec.type === 'integer' && (!Number.isInteger(value) || value < spec.minimum || value > spec.maximum)) {
      throw Error(key + ' 必须是 ' + spec.minimum + ' 至 ' + spec.maximum + ' 的整数')
    }
  }
  return values
}

export function projectIdentity(root) {
  let dir = path.resolve(root)
  try { dir = fs.realpathSync.native(dir) } catch { /* 允许按路径清理已移除的项目 */ }
  return process.platform === 'win32' ? dir.toLowerCase().replaceAll('\\', '/') : dir
}

const digest = value => createHash('sha256').update(value).digest('hex')
export const home = () => {
  const dir = resolveEffectiveDataHome()
  if (process.env.E2E_SUITE_HOME && !path.isAbsolute(process.env.E2E_SUITE_HOME)) throw Error('E2E_SUITE_HOME 必须为绝对路径')
  if (!path.isAbsolute(dir)) throw Error('E2E_SUITE_HOME 必须为绝对路径')
  return dir
}
export const projectDir = root => path.join(home(), 'projects', digest(projectIdentity(root)))
export function stateFor(projectRoot) {
  const normalized = projectIdentity(projectRoot)
  const key = createHash('sha1').update(normalized).digest('hex').slice(0, 12)
  let stateDir
  try { stateDir = path.join(projectDir(projectRoot), 'gate-state') }
  catch {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
    stateDir = path.join(os.tmpdir(), 'e2e-suite-gate-' + uid, key)
  }
  return {
    key, stateDir,
    markerPath: path.join(stateDir, 'dirty'),
    obligationPath: path.join(stateDir, 'pending-edit.json'),
    markerHeadPath: path.join(stateDir, 'dirty.head'),
    baselinePath: path.join(stateDir, 'baseline.json'),
    everGreenPath: path.join(stateDir, 'ever-green'),
    quarantinePath: path.join(stateDir, 'quarantine.json'),
    logPath: path.join(stateDir, 'gate.log'),
    lastRunPath: path.join(stateDir, 'last-run.json'),
  }
}
export const sessionKey = id => id ? digest(id) : null
export const hostSession = () => process.env.E2E_SUITE_SESSION_ID || undefined

const MISSING = Symbol('missing')

function read(file, fallback) {
  for (let attempt = 1; ; attempt++) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) }
    catch (e) {
      if (e.code === 'ENOENT') return fallback
      if (attempt < 3 && ['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        sleepSync(15 * attempt)
        continue
      }
      throw Error('无法读取 ' + path.basename(file) + '，请检查格式或文件权限')
    }
  }
}

function list(dir, pattern) {
  try { return fs.readdirSync(dir).filter(name => pattern.test(name)).sort().reverse() }
  catch (e) { if (e.code === 'ENOENT') return []; throw e }
}

export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms))
}

export function safeRmSync(target, opts = {}) {
  try { fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100, ...opts }) } catch {}
}

export function atomicWriteFile(file, content, { mode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', mode })
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(temp, file)
        break
      } catch (e) {
        if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e
        sleepSync(20 * attempt)
      }
    }
  } finally {
    try { fs.rmSync(temp, { force: true }) } catch {}
  }
}

export function atomicWriteJson(file, value, opts = {}) {
  atomicWriteFile(file, JSON.stringify(value, null, 2), opts)
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e?.code !== 'ESRCH'
  }
}

// Atomic cross-process file lock modeled on proper-lockfile:
// open('wx') + PID liveness probe + stale TTL reclamation.
export function withFileLock(targetPath, fn, { staleMs = 30_000, waitMs = 5_000, retryMs = 25 } = {}) {
  const lockPath = targetPath + '.lock'
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 })
  const token = randomUUID()
  const deadline = Date.now() + Math.max(100, waitMs)
  let acquired = false

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600)
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }), 'utf8')
      } finally {
        fs.closeSync(fd)
      }
      acquired = true
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e
      let reclaim = false
      try {
        const raw = fs.readFileSync(lockPath, 'utf8')
        const info = JSON.parse(raw)
        const age = Date.now() - (Number(info?.at) || 0)
        if (age > staleMs || !isPidAlive(Number(info?.pid))) reclaim = true
      } catch (readErr) {
        if (readErr?.code === 'ENOENT') continue
        try {
          const st = fs.statSync(lockPath)
          if (Date.now() - st.mtimeMs > staleMs) reclaim = true
        } catch {}
      }
      if (reclaim) {
        try { fs.unlinkSync(lockPath) } catch {}
        continue
      }
      if (Date.now() >= deadline) {
        throw Error('等待文件锁超时：' + path.basename(targetPath))
      }
      sleepSync(retryMs)
    }
  }

  try {
    return fn()
  } finally {
    try {
      const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
      if (cur?.token === token) fs.unlinkSync(lockPath)
    } catch {}
  }
}

// 在同一目录发布完整版本。并发进程竞争同一版本时只有一个硬链接能成功。
export function publish(dir, name, value) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const dest = path.join(dir, name)
  const payload = JSON.stringify(value)
  const temp = path.join(dir, randomUUID() + '.tmp')
  try {
    fs.writeFileSync(temp, payload, { flag: 'wx', mode: 0o600 })
    try {
      fs.linkSync(temp, dest)
    } catch (e) {
      if (['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS'].includes(e.code)) {
        fs.writeFileSync(dest, payload, { flag: 'wx', mode: 0o600 })
      } else {
        throw e
      }
    }
  } catch (e) {
    if (e.code === 'EEXIST') throw Error('设置已变化，请刷新后重试')
    throw e
  } finally {
    try { fs.rmSync(temp, { force: true }) } catch {}
  }
}

function sharedSettings(root) {
  const file = path.join(root, '.e2e-suite', 'config.json')
  const doc = read(file, undefined)
  if (doc === undefined) return {}
  if (doc?.schemaVersion !== 1) throw Error('项目共享配置 schemaVersion 必须为 1')
  const groups = {
    autonomy: ['level', 'mode'],
    gate: ['gateMode', 'profile', 'foregroundBudgetMs', 'namespaceWarnings', 'testScope', 'autoBaseline', 'deliveryMode'],
  }
  const values = {}
  for (const [group, section] of Object.entries(doc)) {
    if (group === 'schemaVersion') continue
    if (!Object.hasOwn(groups, group) || !section || typeof section !== 'object' || Array.isArray(section)) {
      throw Error('项目共享配置包含无效分组 ' + group)
    }
    for (const [key, value] of Object.entries(section)) {
      if (!groups[group].includes(key)) continue
      values[key] = value
    }
  }
  return validateSettings(migrateLegacySettings(values))
}

function locations(root) {
  const project = projectDir(root)
  return {
    global: path.join(home(), 'global'),
    project: path.join(project, 'settings'),
  }
}

function readLayer(dir, history) {
  const names = list(dir, /^\d{12}\.json$/)
  if (!names.length) return { revision: 0, values: {}, changes: [] }
  const latest = read(path.join(dir, names[0]))
  if (latest?.schemaVersion !== 1 || latest.revision !== Number.parseInt(names[0], 10)) throw Error('设置版本损坏')
  const changes = [latest]
  if (history) {
    for (const name of names.slice(1, 20)) {
      try {
        const entry = read(path.join(dir, name))
        if (entry?.schemaVersion === 1) changes.push(entry)
      } catch { /* 旧历史损坏不影响当前有效配置读取 */ }
    }
  }
  return { revision: latest.revision, values: validateSettings(migrateLegacySettings(latest.after)), changes }
}

export function capabilities(settings, hasRunner = true, protectedProject = false) {
  const mode = settings?.gateMode || 'smart'
  const reasons = []
  if (!hasRunner) reasons.push('未识别到项目根目录的测试入口')
  return { mode, automatic: Boolean(hasRunner), protectedProject: Boolean(protectedProject), reasons }
}

export function settingsFor(root, _session = hostSession(), _once = {}, history = false) {
  const dirs = locations(root)
  const global = readLayer(dirs.global, history)
  const project = readLayer(dirs.project, history)
  const shared = sharedSettings(root)
  const layers = { defaults, global: global.values, shared, project: project.values }
  const values = {}, sources = {}
  for (const [scope, layer] of Object.entries(layers)) {
    Object.assign(values, layer)
    for (const field of Object.keys(layer)) sources[field] = scope
  }
  const revision = digest(JSON.stringify([projectIdentity(root), global.revision, shared, project.revision]))
  const changes = { global: global.changes, project: project.changes }
  return { values, sources, revision, layers, changes, capabilities: capabilities(values) }
}

export function changeSettings(root, _session, request) {
  const { scope = 'project', revision, operationId, changeId, patch } = request
  const dirs = locations(root)
  if (typeof scope !== 'string' || !Object.hasOwn(dirs, scope)) throw Error('仅支持 project 或 global 作用域')
  if (typeof operationId !== 'string' || !operationId.trim() || operationId.length > 100) throw Error('需要有效操作 ID')
  const current = settingsFor(root, undefined, {}, true)
  const changes = current.changes[scope]
  const ordered = patch && Object.keys(patch).sort().map(k => [k, patch[k]])
  const signature = digest(JSON.stringify({ revision, scope, ordered, changeId, project: projectIdentity(root) }))
  const duplicate = changes.find(c => c.operationId === operationId)
  if (duplicate) {
    if (duplicate.signature !== signature) throw Error('操作 ID 已被使用')
    return duplicate
  }
  if (revision !== current.revision) throw Error('设置已变化，请刷新后重试')
  const before = current.layers[scope]
  let after = { ...before }
  if (changeId !== undefined) {
    if (!changes.length || changes[0].id !== changeId) throw Error('只能撤销当前作用域最近的一次变更')
    after = validateSettings(migrateLegacySettings(changes[0].before))
  } else {
    for (const [field, value] of Object.entries(validateSettings(patch, true))) {
      if (value === null) delete after[field]
      else after[field] = value
    }
  }
  if (Object.keys(fields).every(key => before[key] === after[key])) throw Error('当前作用域的设置没有变化')
  const next = (changes[0]?.revision || 0) + 1
  const event = { schemaVersion: 1, id: randomUUID(), revision: next, at: new Date().toISOString(),
    scope, before, after, operationId, signature, reverts: changeId }
  const filename = String(next).padStart(12, '0') + '.json'
  try {
    publish(dirs[scope], filename, event)
  } catch (error) {
    const winner = read(path.join(dirs[scope], filename))
    if (winner?.operationId === operationId && winner.signature === signature) return winner
    throw error
  }
  return event
}

export function appendRun(root, session, run) {
  const id = Date.now() + '-' + randomUUID()
  const record = { ...run, id, session: sessionKey(session), at: new Date().toISOString() }
  if (record.tail) record.tail = redactDiagnostic(record.tail)
  const runsDir = path.join(projectDir(root), 'runs')
  publish(runsDir, id + '.json', record)
  try {
    const parsedMax = Number(process.env.E2E_SUITE_MAX_RUNS)
    const maxRuns = Number.isInteger(parsedMax) && parsedMax >= 50 ? parsedMax : 200
    const files = list(runsDir, /^\d{13}-[0-9a-f-]{36}\.json$/)
    if (files.length > maxRuns) {
      const reviewsDir = path.join(projectDir(root), 'reviews')
      for (let i = maxRuns; i < files.length; i++) {
        const name = files[i]
        const reviewFile = path.join(reviewsDir, name)
        const hasReview = fs.existsSync(reviewFile)
        if (!hasReview || i >= maxRuns * 2) {
          try { fs.rmSync(path.join(runsDir, name), { force: true }) } catch {}
          try { fs.rmSync(path.join(runsDir, name.replace('.json', '.evidence.json')), { force: true }) } catch {}
          if (hasReview && i >= maxRuns * 2) {
            try { fs.rmSync(path.join(reviewsDir,name.replace('.json','.human.json')), {force:true}) } catch {}
            try { fs.rmSync(reviewFile, { force: true }) } catch {}
          }
        }
      }
    }
  } catch { /* 清理失败不影响已保存的运行记录 */ }
  return record
}

// 预先采集的证据独立于临时门禁状态。重复准备必须显式重置，不能用新红覆盖旧基线。
const protectionPath = root => path.join(projectDir(root), 'protection.json')
export function protectionFor(root) {
  const data = read(protectionPath(root), MISSING)
  if (data === MISSING) return null
  if (!data || typeof data !== 'object') throw Error('保护基线格式异常')
  if (data.schemaVersion !== 1 || !/^[a-f0-9-]{36}$/.test(data.id) || !Array.isArray(data.cases) || !Array.isArray(data.failing) ||
      !data.commit || !data.runner || !(data.total > 0)) throw Error('保护基线格式异常')
  const recovered = new Set(list(path.join(projectDir(root), 'recovered', data.id), /^[a-f0-9]{64}$/))
  return { ...data, failing: data.failing.filter(name => !recovered.has(digest(name))) }
}

const protectionHistoryDir = root => path.join(projectDir(root), 'protection-history')
function archiveCurrentProtection(root, reason) {
  const cur = read(protectionPath(root), null)
  if (!cur || !cur.id) return
  const histDir = protectionHistoryDir(root)
  const existing = list(histDir, /^\d{13}-[a-f0-9]+\.json$/)
  const latestTs = existing[0] ? Number(existing[0].slice(0, 13)) : 0
  const ts = Math.max(Date.now(), latestTs + 1)
  const historyId = String(ts).padStart(13, '0') + '-' + cur.id.slice(0, 8)
  const entry = { ...cur, archivedAt: new Date().toISOString(), reason, historyId }
  publish(histDir, entry.historyId + '.json', entry)
  const names = list(histDir, /^\d{13}-[a-f0-9]+\.json$/)
  for (const name of names.slice(20)) {
    try { fs.rmSync(path.join(histDir, name), { force: true }) } catch {}
  }
}
const protectionBranchDir = root => path.join(projectDir(root), 'protection-branches')

export function currentGitBranch(root) {
  try {
    const r = spawnSync('git', ['--no-optional-locks', 'symbolic-ref', '--short', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    })
    if (r.status !== 0) return null
    const name = String(r.stdout || '').trim()
    return name || null
  } catch {
    return null
  }
}

function saveBranchSnapshot(root, branch, doc) {
  if (!branch || !doc || !doc.id) return
  try {
    const dir = protectionBranchDir(root)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    atomicWriteJson(path.join(dir, digest(branch) + '.json'), { ...doc, branch })
  } catch {}
}

// 默认不可变保护（已有基线时抛错，防止任务特征或并发基线静默覆盖）。显式 overwrite:true 才会归档旧基线并替换。
export function publishProtection(root, data, opts = {}) {
  const target = protectionPath(root)
  return withFileLock(target, () => {
    const branch = data.branch || currentGitBranch(root)
    const doc = { ...data, ...(branch ? { branch } : {}), schemaVersion: 1, id: randomUUID(), at: new Date().toISOString() }
    if (opts.overwrite === true) {
      archiveCurrentProtection(root, 'replaced')
      atomicWriteJson(target, doc)
    } else {
      publish(projectDir(root), 'protection.json', doc)
    }
    if (branch) saveBranchSnapshot(root, branch, doc)
    return doc
  })
}

export function resolveProtectionForHead(root, head, hasAncestorFn) {
  const current = protectionFor(root)
  if (!current || !head || typeof hasAncestorFn !== 'function') {
    return { protection: current, switched: false }
  }
  if (hasAncestorFn(root, current.commit, head)) {
    return { protection: current, switched: false }
  }
  const branch = currentGitBranch(root)
  const candidates = []
  const bDir = protectionBranchDir(root)
  for (const name of list(bDir, /^[a-f0-9]{64}\.json$/)) {
    try {
      const doc = read(path.join(bDir, name), null)
      if (doc && doc.id && doc.commit && doc.runner && Array.isArray(doc.cases) && doc.total > 0) {
        candidates.push(doc)
      }
    } catch {}
  }
  for (const hist of listProtectionHistory(root)) {
    if (hist && hist.id && hist.commit && hist.runner && Array.isArray(hist.cases) && hist.total > 0) {
      candidates.push(hist)
    }
  }
  const matching = candidates.filter(c => {
    if (branch && c.branch === branch && hasAncestorFn(root, c.commit, head)) return true
    return hasAncestorFn(root, c.commit, head)
  })
  if (!matching.length) {
    return { protection: current, switched: false, unrelated: true }
  }
  matching.sort((a, b) => {
    const aBranch = branch && a.branch === branch ? 1 : 0
    const bBranch = branch && b.branch === branch ? 1 : 0
    if (aBranch !== bBranch) return bBranch - aBranch
    return String(b.at || '').localeCompare(String(a.at || ''))
  })
  const chosen = matching[0]
  const target = protectionPath(root)
  const activated = withFileLock(target, () => {
    if (current.branch) saveBranchSnapshot(root, current.branch, current)
    const cleanDoc = { ...chosen }
    delete cleanDoc.archivedAt
    delete cleanDoc.reason
    delete cleanDoc.historyId
    atomicWriteJson(target, cleanDoc)
    return protectionFor(root)
  })
  return { protection: activated, switched: true }
}

export function recordRecoveries(root, protection, passed) {
  const dir = path.join(projectDir(root), 'recovered', protection.id)
  for (const name of protection.failing) {
    if (!passed.has(name)) continue
    try { publish(dir, digest(name), { at: new Date().toISOString() })
    } catch (e) { if (!fs.existsSync(path.join(dir, digest(name)))) throw e }
  }
}

export function resetProtection(root) {
  const target = protectionPath(root)
  return withFileLock(target, () => {
    const existed = fs.existsSync(target)
    if (existed) archiveCurrentProtection(root, 'reset')
    try { fs.unlinkSync(target); return true }
    catch (e) { if (e.code !== 'ENOENT') throw e; return false }
  })
}

export function listProtectionHistory(root) {
  const names = list(protectionHistoryDir(root), /^\d{13}-[a-f0-9]+\.json$/)
  const out = []
  for (const name of names.slice(0, 20)) {
    try { out.push(read(path.join(protectionHistoryDir(root), name), null)) } catch {}
  }
  return out.filter(Boolean)
}

export function protectionDetail(root, historyId = null) {
  if (historyId === null || historyId === undefined) {
    const p = protectionFor(root)
    if (!p) return null
    const failingSet = new Set(p.failing)
    const rawFailing = new Set(read(protectionPath(root), { failing: [] }).failing || [])
    return {
      ...p, isCurrent: true,
      recoveredCount: Math.max(0, rawFailing.size - failingSet.size),
      caseDetails: p.cases.map(name => ({ name, status: failingSet.has(name) ? 'failing' : rawFailing.has(name) ? 'recovered' : 'passed' })),
    }
  }
  const entry = listProtectionHistory(root).find(h => h.historyId === historyId || h.id === historyId)
  if (!entry) throw Error('找不到对应的历史保护基线')
  const failingSet = new Set(entry.failing || [])
  return {
    ...entry, isCurrent: false,
    recoveredCount: 0,
    caseDetails: (entry.cases || []).map(name => ({ name, status: failingSet.has(name) ? 'failing' : 'passed' })),
  }
}

const runRecordCache = new Map()
const MAX_RUN_CACHE = 256
const casesTailCache = new Map()
const MAX_TAIL_CACHE = 32

function readCachedRunFile(file) {
  const st = fs.statSync(file)
  const cached = runRecordCache.get(file)
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    runRecordCache.delete(file)
    runRecordCache.set(file, cached)
    return cached.record
  }
  const record = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  if (runRecordCache.size >= MAX_RUN_CACHE) {
    const oldest = runRecordCache.keys().next().value
    if (oldest !== undefined) runRecordCache.delete(oldest)
  }
  runRecordCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, record })
  return record
}

export function runDetail(root, id) {
  if (typeof id !== 'string' || !/^\d{13}-[0-9a-f-]{36}$/.test(id)) throw Error('运行 ID 无效')
  const file = path.join(projectDir(root), 'runs', id + '.json')
  let record
  try { record = readCachedRunFile(file) }
  catch (e) {
    if (e.code === 'ENOENT') { runRecordCache.delete(file); record = null }
    else throw Error('无法读取 ' + path.basename(file) + '，请检查格式或文件权限')
  }
  if (!record || record.id !== id) throw Error('当前项目中找不到这次运行')
  const reviews = path.join(projectDir(root),'reviews')
  const review = read(path.join(reviews,id+'.human.json'),null) || read(path.join(reviews,id+'.json'),null)
  return {
    ...record,
    ...(record.tail ? { tail: redactDiagnostic(record.tail) } : {}),
    ...(review ? { review } : {}),
  }
}

export function saveRunEvidence(root, id, bundle) {
  if (typeof id !== 'string' || !/^\d{13}-[0-9a-f-]{36}$/.test(id)) throw Error('运行 ID 无效')
  const runsDir = path.join(projectDir(root), 'runs')
  publish(runsDir, id + '.evidence.json', bundle)
}

export function readRunEvidence(root, id) {
  if (typeof id !== 'string' || !/^\d{13}-[0-9a-f-]{36}$/.test(id)) throw Error('运行 ID 无效')
  return read(path.join(projectDir(root), 'runs', id + '.evidence.json'), null)
}

export function listRuns(root, { session, offset = 0, limit = 10, decision, module, from, until, unreviewed = false, reason: reasonFilter } = {}, observe) {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw Error('分页参数无效')
  }
  if (typeof unreviewed !== 'boolean') throw Error('unreviewed 必须是布尔值')
  if (module !== undefined && typeof module !== 'string') throw Error('模块路径无效')
  if (reasonFilter !== undefined && (typeof reasonFilter !== 'string' || reasonFilter.length > 80)) throw Error('原因参数无效')
  for (const boundary of [from, until]) {
    if (boundary !== undefined && !Number.isSafeInteger(boundary)) throw Error('时间范围应为毫秒时间戳')
  }
  if (from >= until) throw Error('结束时间必须晚于开始时间')
  const pDir = projectDir(root)
  const runsDir = path.join(pDir, 'runs')
  const reviewsDir = path.join(pDir, 'reviews')
  let reviewFiles
  try { reviewFiles = new Set(fs.readdirSync(reviewsDir)) }
  catch { reviewFiles = new Set() }
  const files = list(runsDir, /^\d{13}-[0-9a-f-]{36}\.json$/)
  const items = []
  let unreadable = 0
  let index = offset
  while (index < files.length && items.length < limit) {
    const fname = files[index++]
    const runId = fname.slice(0, -5)
    // Pre-filter by 13-digit ms timestamp in filename before reading/parsing JSON (with 1s slack for record.at skew).
    const fileTs = Number(fname.slice(0, 13))
    if (until !== undefined && Number.isFinite(fileTs) && fileTs >= until + 1000) continue
    if (from !== undefined && Number.isFinite(fileTs) && fileTs < from - 1000) break
    let baseRecord
    try {
      baseRecord = readCachedRunFile(path.join(runsDir, fname))
      if (!baseRecord || baseRecord.id !== runId) throw Error('invalid')
    } catch { unreadable++; continue }
    let review = null
    if (reviewFiles.has(runId + '.human.json')) {
      try { review = read(path.join(reviewsDir, runId + '.human.json'), null) } catch {}
    } else if (reviewFiles.has(runId + '.json')) {
      try { review = read(path.join(reviewsDir, runId + '.json'), null) } catch {}
    }
    const record = review ? { ...baseRecord, review } : baseRecord
    if (session && record.session !== sessionKey(session)) continue
    if (unreviewed && (record.decision !== 'block' || record.review)) continue
    if (decision && record.decision !== decision) continue
    if (reasonFilter && record.reason !== reasonFilter) continue
    if (module && record.module !== module) continue
    const atMs = Date.parse(record.at)
    if ((from !== undefined || until !== undefined) && !Number.isFinite(atMs)) continue
    if (atMs < from || atMs >= until) continue
    const { id, at, runner, reason, testResult, scope, durationMs } = record
    observe?.(record)
    items.push({ id, at, runner, reason, testResult, scope, durationMs, decision: record.decision, module: record.module,
      pending: record.pending, trigger: record.trigger, issue: record.issue, review: record.review,
      messages: record.messages, referenceOnly: record.referenceOnly, nextAction: record.nextAction })
  }
  return { items, next: index < files.length ? index : null, unreadable }
}

const localOwner = randomUUID()
const progressDir = root => path.join(projectDir(root),'gate-state','progress')
export function runningProgressPath(root, owner=localOwner) {
  if (!/^[a-f0-9-]{36}$/.test(owner)) throw Error('运行标识无效')
  return path.join(progressDir(root),owner+'.json')
}
export function writeRunningProgress(root, data, owner=localOwner) {
  try {
    atomicWriteJson(runningProgressPath(root,owner), { ...data, owner, pid:process.pid,
      updatedAt:new Date().toISOString(), expiresAt:Date.now()+86400000 })
  } catch {}
}
export function clearRunningProgress(root, owner=localOwner) {
  if (!root) return
  try {
    const file = runningProgressPath(root, owner)
    try {
      const item = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (item?.casesFile) casesTailCache.delete(item.casesFile)
    } catch {}
    fs.unlinkSync(file)
  } catch {}
}
export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    try {
      const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true, timeout: 5000, stdio: 'ignore',
      })
      if (r.status === 0) return
    } catch {}
    try { process.kill(pid, 'SIGKILL') } catch {}
    return
  }
  try { process.kill(-pid, 'SIGTERM') } catch {
    try { process.kill(pid, 'SIGTERM') } catch {}
  }
}

export function findActiveRun(root, { excludePid = process.pid, excludeOwner = null } = {}) {
  if (!root) return null
  let files
  try {
    files = fs.readdirSync(progressDir(root))
      .filter(f => /^[a-f0-9-]{36}\.json$/.test(f))
      .map(f => path.join(progressDir(root), f))
  } catch { return null }
  let best = null
  for (const file of files) {
    try {
      const item = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!item || !item.active || item.expiresAt <= Date.now() || path.basename(file) !== item.owner + '.json') {
        try { fs.unlinkSync(file) } catch {}
        continue
      }
      if (excludeOwner && item.owner === excludeOwner) continue
      if (excludePid && item.pid === excludePid) continue
      if (!Number.isInteger(item.pid) || item.pid <= 0) continue
      try {
        process.kill(item.pid, 0)
      } catch (e) {
        if (e?.code === 'ESRCH') {
          try { fs.unlinkSync(file) } catch {}
          continue
        }
      }
      if (!best || String(item.updatedAt || '') > String(best.updatedAt || '')) best = item
    } catch {}
  }
  return best
}

export function readRunningProgress(root, owner) {
  if (!root) return null
  let files
  try { files = owner ? [runningProgressPath(root,owner)] :
    fs.readdirSync(progressDir(root)).filter(f=>/^[a-f0-9-]{36}\.json$/.test(f)).map(f=>path.join(progressDir(root),f)) }
  catch { return null }
  let data
  for (const file of files) {
    try {
      const item=JSON.parse(fs.readFileSync(file,'utf8'))
      if (!item.active || item.expiresAt <= Date.now() || path.basename(file)!==item.owner+'.json') continue
      try { process.kill(item.pid,0) } catch (e) { if(e.code==='ESRCH') continue }
      if (!data || item.updatedAt>data.updatedAt) data=item
    } catch {}
  }
  if (!data) return null
  let completed = 0, passed = 0, failed = 0, currentFile = null
  if (data.casesFile) {
    try {
      const st = fs.statSync(data.casesFile)
      let state = casesTailCache.get(data.casesFile)
      if (!state || st.size < state.offset) {
        state = { offset: 0, partial: '', completed: 0, passed: 0, failed: 0, currentFile: null }
      }
      if (st.size > state.offset) {
        const len = st.size - state.offset
        const buf = Buffer.allocUnsafe(len)
        const fd = fs.openSync(data.casesFile, 'r')
        try {
          fs.readSync(fd, buf, 0, len, state.offset)
        } finally {
          fs.closeSync(fd)
        }
        const chunkText = state.partial + buf.toString('utf8')
        const lines = chunkText.split('\n')
        // Keep trailing incomplete line until the next newline arrives.
        state.partial = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          try {
            const ev = JSON.parse(line)
            if (!ev) continue
            state.completed++
            if (ev.outcome === 'passed') state.passed++
            else if (ev.outcome === 'failing') state.failed++
            if (ev.file) state.currentFile = path.basename(String(ev.file))
          } catch {}
        }
        state.offset = st.size
      }
      if (casesTailCache.size >= MAX_TAIL_CACHE && !casesTailCache.has(data.casesFile)) {
        const oldest = casesTailCache.keys().next().value
        if (oldest !== undefined) casesTailCache.delete(oldest)
      }
      casesTailCache.set(data.casesFile, state)
      completed = state.completed
      passed = state.passed
      failed = state.failed
      currentFile = state.currentFile
    } catch {}
  }
  const total = Number.isFinite(data.expectedTotal) && data.expectedTotal > 0 ? data.expectedTotal : null
  const percent = total ? (completed > 0 ? Math.min(99, Math.round((completed / total) * 100)) : 0) : null
  return {
    active: true,
    startedAt: data.startedAt || null,
    runner: data.runner || null,
    scope: data.scope || 'full',
    label: data.label || null,
    completed,
    passed,
    failed,
    total,
    percent,
    currentFile,
    cancellable: Boolean(owner && owner === data.owner && data.cancellable),
    progressId:data.owner,
  }
}

export function reviewRun(root, id, verdict, note = '', options = {}) {
  const run = runDetail(root, id)
  const allowed = run.decision === 'block'
    ? ['confirmed', 'false-block']
    : run.decision === 'pass' && run.testResult === 'passed'
      ? ['confirmed', 'missed', 'false-green']
      : ['confirmed', 'missed']
  if (!allowed.includes(verdict) || typeof note !== 'string' || note.length > 500) throw Error('复核结论或备注无效')
  const fromModel = options?.source === 'gate-model'
  const prior = run.review
  if (prior) {
    if (prior.verdict === verdict && prior.note === note && (prior.source === 'gate-model') === fromModel) return prior
    // Only model-written reviews can be corrected by a human. Human verdicts remain immutable.
    if (prior.source !== 'gate-model' || fromModel) {
      throw Error('该次运行已有复核结论')
    }
    const next = {
      verdict, note, at: new Date().toISOString(),
      overridden: { verdict: prior.verdict, note: prior.note, at: prior.at, source: prior.source },
    }
    // Immutable acceptance also covers an unchanged model suggestion. Competing humans cannot both win.
    publish(path.join(projectDir(root),'reviews'),id+'.human.json',next)
    return next
  }
  const review = { verdict, note, at: new Date().toISOString(), ...(fromModel ? { source: 'gate-model' } : {}) }
  publish(path.join(projectDir(root), 'reviews'), id + '.json', review)
  return review
}

// 固定最近 50 次运行的窗口；分母只包含实际有复核结论的拦截。
export function qualitySummary(page) {
  const runs = page.items
  const waits = runs.filter(r => r.trigger === 'stop' && Number.isFinite(r.durationMs))
    .map(r => r.durationMs).sort((a, b) => a - b)
  const blocks = runs.filter(r => r.decision === 'block')
  const reviewed = blocks.filter(r => r.review && r.review.source !== 'gate-model')
  const model = blocks.filter(r => r.review?.source === 'gate-model')
  const falseBlocks = reviewed.filter(r=>r.review.verdict === 'false-block').length
  const count = verdict => runs.filter(r => r.review?.verdict === verdict).length
  return { samples: runs.length, unreadable: page.unreadable, stopSamples: waits.length,
    p95Ms: waits[Math.ceil(waits.length * 0.95) - 1] ?? null,
    reviewed: reviewed.length, modelReviewed:model.length, unreviewed: blocks.length - reviewed.length - model.length,
    modelFalseBlocks:model.filter(r=>r.review.verdict==='false-block').length,
    falseBlocks, falseBlockRate: reviewed.length ? falseBlocks / reviewed.length : null,
    missed: count('missed'), falseGreen: count('false-green') }
}
