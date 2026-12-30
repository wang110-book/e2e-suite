import { resolveEffectiveDataHome } from './plugin-channel.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

export function projectIdentity(root) {
  let dir = path.resolve(root)
  try { dir = fs.realpathSync.native(dir) } catch { /* 允许按路径清理已移除的项目 */ }
  return process.platform === 'win32' ? dir.toLowerCase().replaceAll('\\', '/') : dir
}

export const digest = value => createHash('sha256').update(value).digest('hex')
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
