import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { atomicWriteFile } from './store-primitives.mjs'

const KEYCHAIN_SERVICE = 'e2e-suite.gate-model'
const EXEC_TIMEOUT_MS = 10_000
const cache = new Map()

const DPAPI_PROTECT_CMD = Buffer.from(
  'Add-Type -AssemblyName System.Security; ' +
  '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
  '[Console]::Out.Write([Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)))',
  'utf16le',
).toString('base64')

const DPAPI_UNPROTECT_CMD = Buffer.from(
  'Add-Type -AssemblyName System.Security; ' +
  '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
  '[Console]::Out.Write([Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)))',
  'utf16le',
).toString('base64')

const BACKEND_LABELS = {
  'win-dpapi': 'Windows DPAPI 系统加密',
  'macos-keychain': 'macOS 钥匙串',
  'linux-secret-service': 'Linux Secret Service',
  'file-0600': '受限权限文件 (0600)',
  env: '环境变量（零落盘）',
}

export function secretBackendLabel(backend) {
  return BACKEND_LABELS[backend] || '未保存'
}

export function maskKeyPreview(key) {
  if (typeof key !== 'string' || !key.length) return null
  if (key.length < 12) return '***'
  return key.slice(0, 3) + '***' + key.slice(-4)
}

export function clearSecretCache() {
  cache.clear()
}

function accountIdFor(secretPath) {
  return crypto.createHash('sha256').update(path.resolve(secretPath).toLowerCase()).digest('hex').slice(0, 32)
}

function powershellBin(env) {
  const sysRoot = env?.SystemRoot || process.env.SystemRoot
  if (sysRoot) {
    const candidate = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (fs.existsSync(candidate)) return candidate
  }
  return 'powershell.exe'
}

function defaultExec(cmd, args, opts) {
  return spawnSync(cmd, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: EXEC_TIMEOUT_MS,
    ...opts,
  })
}

function dpapiProtect(apiKey, { exec, env }) {
  const b64 = Buffer.from(apiKey, 'utf8').toString('base64')
  const res = exec(powershellBin(env), ['-NoProfile', '-NonInteractive', '-EncodedCommand', DPAPI_PROTECT_CMD], {
    input: b64,
    encoding: 'utf8',
    windowsHide: true,
    timeout: EXEC_TIMEOUT_MS,
  })
  if (res?.status !== 0 || !res.stdout?.trim()) throw Error('dpapi-protect-failed')
  return res.stdout.trim()
}

function dpapiUnprotect(ciphertext, { exec, env }) {
  const res = exec(powershellBin(env), ['-NoProfile', '-NonInteractive', '-EncodedCommand', DPAPI_UNPROTECT_CMD], {
    input: String(ciphertext || '').trim(),
    encoding: 'utf8',
    windowsHide: true,
    timeout: EXEC_TIMEOUT_MS,
  })
  if (res?.status !== 0 || !res.stdout?.trim()) throw Error('dpapi-unprotect-failed')
  return Buffer.from(res.stdout.trim(), 'base64').toString('utf8')
}

function macKeychainWrite(account, apiKey, { exec }) {
  const b64 = Buffer.from(apiKey, 'utf8').toString('base64')
  // Pass secret strictly via stdin interactive mode so it never appears in process argv.
  const cmdLine = `add-generic-password -U -a ${account} -s ${KEYCHAIN_SERVICE} -w ${b64}\n`
  const res = exec('/usr/bin/security', ['-i'], {
    input: cmdLine,
    encoding: 'utf8',
    timeout: EXEC_TIMEOUT_MS,
  })
  if (res?.status !== 0 || /\S/.test(String(res?.stderr || ''))) throw Error('keychain-write-failed')
}

function macKeychainRead(account, { exec }) {
  const res = exec('/usr/bin/security', ['find-generic-password', '-a', account, '-s', KEYCHAIN_SERVICE, '-w'], {
    encoding: 'utf8',
    timeout: EXEC_TIMEOUT_MS,
  })
  if (res?.status !== 0 || !res.stdout?.trim()) throw Error('keychain-read-failed')
  return Buffer.from(res.stdout.trim(), 'base64').toString('utf8')
}

function macKeychainDelete(account, { exec }) {
  try {
    exec('/usr/bin/security', ['delete-generic-password', '-a', account, '-s', KEYCHAIN_SERVICE], {
      encoding: 'utf8',
      timeout: EXEC_TIMEOUT_MS,
    })
  } catch {}
}

function linuxSecretWrite(account, apiKey, { exec }) {
  const b64 = Buffer.from(apiKey, 'utf8').toString('base64')
  const res = exec('secret-tool', ['store', '--label=e2e-suite gate-model API key', 'service', KEYCHAIN_SERVICE, 'account', account], {
    input: b64,
    encoding: 'utf8',
    timeout: EXEC_TIMEOUT_MS,
  })
  if (res?.status !== 0) throw Error('secret-tool-write-failed')
}

function linuxSecretRead(account, { exec }) {
  const res = exec('secret-tool', ['lookup', 'service', KEYCHAIN_SERVICE, 'account', account], {
    encoding: 'utf8',
    timeout: EXEC_TIMEOUT_MS,
  })
  if (res?.status !== 0 || !res.stdout?.trim()) throw Error('secret-tool-read-failed')
  return Buffer.from(res.stdout.trim(), 'base64').toString('utf8')
}

function linuxSecretDelete(account, { exec }) {
  try {
    exec('secret-tool', ['clear', 'service', KEYCHAIN_SERVICE, 'account', account], {
      encoding: 'utf8',
      timeout: EXEC_TIMEOUT_MS,
    })
  } catch {}
}

function resolveOpts(opts = {}) {
  const env = opts.env || process.env
  return {
    platform: opts.platform || process.platform,
    env,
    exec: opts.exec || defaultExec,
  }
}

export function writeSecret(secretPath, apiKey, opts = {}) {
  const { platform, env, exec } = resolveOpts(opts)
  const key = path.resolve(secretPath)
  const value = String(apiKey || '')
  const preview = maskKeyPreview(value)
  const updatedAt = new Date().toISOString()
  const forced = env?.E2E_SUITE_SECRET_BACKEND
  let record = null

  if (forced !== 'file-0600') {
    if (platform === 'win32') {
      try {
        const ciphertext = dpapiProtect(value, { exec, env })
        record = { schemaVersion: 2, backend: 'win-dpapi', ciphertext, preview, updatedAt }
      } catch {}
    } else if (platform === 'darwin') {
      try {
        const account = accountIdFor(key)
        macKeychainWrite(account, value, { exec })
        record = { schemaVersion: 2, backend: 'macos-keychain', service: KEYCHAIN_SERVICE, account, preview, updatedAt }
      } catch {}
    } else if (platform === 'linux' && env?.DBUS_SESSION_BUS_ADDRESS) {
      try {
        const account = accountIdFor(key)
        linuxSecretWrite(account, value, { exec })
        record = { schemaVersion: 2, backend: 'linux-secret-service', service: KEYCHAIN_SERVICE, account, preview, updatedAt }
      } catch {}
    }
  }

  if (!record) {
    record = { schemaVersion: 2, backend: 'file-0600', apiKey: value, preview, updatedAt }
  }
  const raw = JSON.stringify(record, null, 2)
  atomicWriteFile(key, raw, { mode: 0o600 })
  cache.set(key, { raw, apiKey: value, backend: record.backend, updatedAt })
  return { backend: record.backend, preview, updatedAt }
}

export function readSecretMeta(secretPath, opts = {}) {
  const key = path.resolve(secretPath)
  let raw
  try { raw = fs.readFileSync(key, 'utf8') }
  catch (e) {
    if (e.code === 'ENOENT') { cache.delete(key); return null }
    throw Error('无法读取密钥文件，请检查格式或文件权限')
  }
  let data
  try { data = JSON.parse(raw.replace(/^\uFEFF/, '')) }
  catch { return null }
  if (!data || typeof data !== 'object') return null
  if (data.schemaVersion === 2 && data.backend && typeof data.preview === 'string') {
    return {
      hasApiKey: Boolean(data.preview),
      apiKeyPreview: data.preview,
      backend: data.backend,
      updatedAt: data.updatedAt || null,
    }
  }
  const sec = readSecret(secretPath, opts)
  if (!sec?.apiKey) return null
  const preview = maskKeyPreview(sec.apiKey)
  if (data.schemaVersion === 2 && data.backend && typeof data.preview !== 'string') {
    try {
      const upgraded = JSON.stringify({ ...data, preview }, null, 2)
      atomicWriteFile(key, upgraded, { mode: 0o600 })
      cache.set(key, { raw: upgraded, apiKey: sec.apiKey, backend: sec.backend, updatedAt: sec.updatedAt })
    } catch {}
  }
  return { hasApiKey: true, apiKeyPreview: preview, backend: sec.backend, updatedAt: sec.updatedAt }
}

export function readSecret(secretPath, opts = {}) {
  const { platform, env, exec } = resolveOpts(opts)
  const key = path.resolve(secretPath)
  let raw
  try { raw = fs.readFileSync(key, 'utf8') }
  catch (e) {
    if (e.code === 'ENOENT') { cache.delete(key); return null }
    throw Error('无法读取密钥文件，请检查格式或文件权限')
  }
  const cached = cache.get(key)
  if (cached && cached.raw === raw) {
    return { apiKey: cached.apiKey, backend: cached.backend, updatedAt: cached.updatedAt }
  }
  let data
  try { data = JSON.parse(raw.replace(/^\uFEFF/, '')) }
  catch { return null }
  if (!data || typeof data !== 'object') return null

  const updatedAt = data.updatedAt || null
  let apiKey = ''
  let backend = data.backend || null

  if (backend === 'win-dpapi') {
    if (!data.ciphertext) return null
    try { apiKey = dpapiUnprotect(data.ciphertext, { exec, env }) } catch { return null }
  } else if (backend === 'macos-keychain') {
    const account = data.account || accountIdFor(key)
    try { apiKey = macKeychainRead(account, { exec }) } catch { return null }
  } else if (backend === 'linux-secret-service') {
    const account = data.account || accountIdFor(key)
    try { apiKey = linuxSecretRead(account, { exec }) } catch { return null }
  } else if (backend === 'file-0600') {
    if (typeof data.apiKey !== 'string') return null
    apiKey = data.apiKey
  } else if (!backend && typeof data.apiKey === 'string') {
    // Legacy plaintext format: return value and best-effort migrate to active OS backend.
    apiKey = data.apiKey
    backend = 'file-0600'
    if (apiKey) {
      try {
        const migrated = writeSecret(key, apiKey, { platform, env, exec })
        return { apiKey, backend: migrated.backend, updatedAt: migrated.updatedAt }
      } catch {}
    }
  } else {
    return null
  }

  if (!apiKey) return null
  cache.set(key, { raw, apiKey, backend, updatedAt })
  return { apiKey, backend, updatedAt }
}

export function deleteSecret(secretPath, opts = {}) {
  const { exec } = resolveOpts(opts)
  const key = path.resolve(secretPath)
  try {
    const raw = fs.readFileSync(key, 'utf8')
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''))
    const account = data?.account || accountIdFor(key)
    if (data?.backend === 'macos-keychain') macKeychainDelete(account, { exec })
    else if (data?.backend === 'linux-secret-service') linuxSecretDelete(account, { exec })
  } catch {}
  try { fs.rmSync(key, { force: true }) } catch {}
  cache.delete(key)
}
