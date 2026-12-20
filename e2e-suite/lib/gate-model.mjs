import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { projectDir, runDetail } from './project-store.mjs'
import { l5Summary, recordExtraSummaryCall } from './l5-assets.mjs'

const PROVIDERS = ['openai-compatible', 'anthropic', 'gemini', 'custom-bearer']
const AUTH_MODES = ['api-key', 'env', 'authorized-host']
const DATA_SCOPES = ['summary-only', 'diff-and-errors']
const DEFAULTS = {
  enabled: false,
  provider: 'openai-compatible',
  authMode: 'api-key',
  baseUrl: '',
  model: '',
  apiKeyEnv: '',
  dataScope: 'summary-only',
  maxCallsPerDay: 20,
  timeoutMs: 15000,
  maxOutputTokens: 1024,
  maxInputChars: 12000,
}

function homeDir() {
  const dir = process.env.E2E_SUITE_HOME || path.join(os.homedir(), '.e2e-suite')
  if (!path.isAbsolute(dir)) throw Error('E2E_SUITE_HOME 必须为绝对路径')
  return dir
}

function pathsFor(root, scope) {
  const dir = scope === 'global' ? path.join(homeDir(), 'global') : projectDir(root)
  return {
    dir,
    config: path.join(dir, 'gate-model.json'),
    secret: path.join(dir, 'gate-model.secret.json'),
    usage: path.join(projectDir(root), 'l5', 'gate-model-usage.json'),
    analyses: path.join(projectDir(root), 'l5', 'analyses.json'),
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (e) {
    if (e.code === 'ENOENT') return fallback
    throw Error('读取配置失败：' + path.basename(file))
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 })
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

function maskKey(key) {
  if (typeof key !== 'string' || !key.length) return null
  if (key.length <= 6) return '***'
  return key.slice(0, 3) + '***' + key.slice(-4)
}

function validateBaseUrl(raw) {
  if (raw === '' || raw === null || raw === undefined) return ''
  if (typeof raw !== 'string') throw Error('baseUrl 必须是字符串')
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  let parsed
  try { parsed = new URL(trimmed) } catch { throw Error('baseUrl 不是合法 URL') }
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if (parsed.protocol === 'https:') return trimmed
  if (parsed.protocol === 'http:' && isLocal) return trimmed
  throw Error('baseUrl 必须使用 https://（仅本机 localhost/127.0.0.1 允许 http://）')
}

function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('配置必须是对象')
  const out = {}
  const allowed = new Set([
    'scope', 'enabled', 'provider', 'authMode', 'baseUrl', 'model',
    'apiKey', 'apiKeyEnv', 'clearApiKey', 'dataScope',
    'maxCallsPerDay', 'timeoutMs', 'maxOutputTokens', 'maxInputChars',
  ])
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) throw Error('未知 gate_model 字段：' + key)
  }
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') throw Error('enabled 必须是布尔值')
    out.enabled = patch.enabled
  }
  if (patch.provider !== undefined) {
    if (!PROVIDERS.includes(patch.provider)) throw Error('provider 可选 ' + PROVIDERS.join('、'))
    out.provider = patch.provider
  }
  if (patch.authMode !== undefined) {
    if (!AUTH_MODES.includes(patch.authMode)) throw Error('authMode 可选 ' + AUTH_MODES.join('、'))
    out.authMode = patch.authMode
  }
  if (patch.baseUrl !== undefined) out.baseUrl = validateBaseUrl(patch.baseUrl)
  if (patch.model !== undefined) {
    if (typeof patch.model !== 'string' || patch.model.trim().length > 120) throw Error('model 必须是不超过 120 字符的字符串')
    out.model = patch.model.trim()
  }
  if (patch.apiKeyEnv !== undefined) {
    const v = String(patch.apiKeyEnv || '').trim()
    if (v && !/^[A-Z_][A-Z0-9_]*$/i.test(v)) throw Error('apiKeyEnv 必须是合法环境变量名')
    out.apiKeyEnv = v
  }
  if (patch.dataScope !== undefined) {
    if (!DATA_SCOPES.includes(patch.dataScope)) throw Error('dataScope 可选 ' + DATA_SCOPES.join('、'))
    out.dataScope = patch.dataScope
  }
  const intField = (name, min, max) => {
    if (patch[name] === undefined) return
    const v = patch[name]
    if (!Number.isInteger(v) || v < min || v > max) throw Error(`${name} 必须是 ${min} 至 ${max} 的整数`)
    out[name] = v
  }
  intField('maxCallsPerDay', 1, 500)
  intField('timeoutMs', 1000, 60000)
  intField('maxOutputTokens', 64, 4096)
  intField('maxInputChars', 500, 40000)
  return out
}

function todayKey() {
  return new Date().toISOString().slice(0, 10)
}

function readUsage(root) {
  const file = pathsFor(root, 'project').usage
  const data = readJson(file, { day: todayKey(), count: 0 })
  if (data.day !== todayKey()) return { day: todayKey(), count: 0 }
  return data
}

function incrementUsage(root) {
  const usage = readUsage(root)
  usage.count += 1
  writeJson(pathsFor(root, 'project').usage, usage)
  recordExtraSummaryCall(root)
  return usage
}

function resolveRaw(root) {
  const globalCfg = readJson(pathsFor(root, 'global').config, {})
  const projectCfg = readJson(pathsFor(root, 'project').config, {})
  const merged = { ...DEFAULTS }
  const sources = {}
  for (const key of Object.keys(DEFAULTS)) sources[key] = 'defaults'
  for (const [k, v] of Object.entries(globalCfg)) {
    if (Object.hasOwn(DEFAULTS, k)) { merged[k] = v; sources[k] = 'global' }
  }
  for (const [k, v] of Object.entries(projectCfg)) {
    if (Object.hasOwn(DEFAULTS, k)) { merged[k] = v; sources[k] = 'project' }
  }
  const projectSecret = readJson(pathsFor(root, 'project').secret, null)
  const globalSecret = readJson(pathsFor(root, 'global').secret, null)
  const storedKey = projectSecret?.apiKey || globalSecret?.apiKey || ''
  const secretSource = projectSecret?.apiKey ? 'project' : globalSecret?.apiKey ? 'global' : null
  const envKey = merged.authMode === 'env' && merged.apiKeyEnv ? (process.env[merged.apiKeyEnv] || '') : ''
  const activeKey = merged.authMode === 'env' ? envKey : storedKey
  return { merged, sources, storedKey, secretSource, activeKey }
}

export function gateModelConfig(root) {
  const { merged, sources, storedKey, secretSource, activeKey } = resolveRaw(root)
  const usage = readUsage(root)
  const recent = readJson(pathsFor(root, 'project').analyses, []).slice(-5)
  return {
    ...merged,
    sources,
    hasApiKey: !!activeKey,
    apiKeyPreview: maskKey(merged.authMode === 'env' ? activeKey : storedKey),
    apiKeySource: merged.authMode === 'env' ? (activeKey ? 'env:' + merged.apiKeyEnv : null) : secretSource,
    callsToday: usage.count,
    remainingCallsToday: Math.max(0, merged.maxCallsPerDay - usage.count),
    recentAnalyses: recent,
  }
}

export function configureGateModel(root, patch = {}) {
  const scope = patch.scope === 'global' ? 'global' : 'project'
  if (patch.scope !== undefined && !['project', 'global'].includes(patch.scope)) {
    throw Error('scope 可选 project 或 global')
  }
  const cleaned = validatePatch(patch)
  const target = pathsFor(root, scope)
  const prev = readJson(target.config, {})
  const next = { ...prev, ...cleaned }
  const current = resolveRaw(root).merged
  const effective = { ...current, ...next }
  if (effective.enabled) {
    if (!effective.baseUrl) throw Error('启用独立门禁模型时必须填写 baseUrl')
    if (!effective.model) throw Error('启用独立门禁模型时必须填写 model')
    if (effective.authMode === 'env' && !effective.apiKeyEnv) throw Error('authMode=env 时必须填写 apiKeyEnv')
  }
  writeJson(target.config, next)
  if (patch.clearApiKey === true) {
    fs.rmSync(target.secret, { force: true })
  } else if (patch.apiKey !== undefined) {
    if (typeof patch.apiKey !== 'string' || !patch.apiKey.trim()) throw Error('apiKey 不能为空字符串（清空请传 clearApiKey: true）')
    writeJson(target.secret, { apiKey: patch.apiKey.trim(), updatedAt: new Date().toISOString() })
  }
  return gateModelConfig(root)
}

function buildRequest(cfg, apiKey, prompt, systemText) {
  const headers = { 'content-type': 'application/json' }
  const base = cfg.baseUrl.replace(/\/+$/, '')
  if (cfg.provider === 'openai-compatible') {
    if (apiKey) headers.authorization = 'Bearer ' + apiKey
    return {
      url: base + '/chat/completions',
      headers,
      body: {
        model: cfg.model,
        max_tokens: cfg.maxOutputTokens,
        messages: [
          { role: 'system', content: systemText },
          { role: 'user', content: prompt },
        ],
      },
      extract: data => data?.choices?.[0]?.message?.content || '',
    }
  }
  if (cfg.provider === 'anthropic') {
    if (apiKey) headers['x-api-key'] = apiKey
    headers['anthropic-version'] = '2023-06-01'
    return {
      url: base + '/v1/messages',
      headers,
      body: {
        model: cfg.model,
        max_tokens: cfg.maxOutputTokens,
        system: systemText,
        messages: [{ role: 'user', content: prompt }],
      },
      extract: data => data?.content?.map(c => c.text || '').join('\n') || '',
    }
  }
  if (cfg.provider === 'gemini') {
    if (apiKey) headers['x-goog-api-key'] = apiKey
    return {
      url: `${base}/models/${encodeURIComponent(cfg.model)}:generateContent`,
      headers,
      body: {
        systemInstruction: { parts: [{ text: systemText }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: cfg.maxOutputTokens },
      },
      extract: data => data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('\n') || '',
    }
  }
  if (apiKey) headers.authorization = 'Bearer ' + apiKey
  return {
    url: base,
    headers,
    body: { model: cfg.model, system: systemText, prompt, maxOutputTokens: cfg.maxOutputTokens },
    extract: data => typeof data?.analysis === 'string' ? data.analysis : (data?.text || JSON.stringify(data || {})),
  }
}

async function sendModelRequest(cfg, apiKey, prompt, systemText, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') throw Error('当前运行时不支持 fetch')
  const req = buildRequest(cfg, apiKey, prompt, systemText)
  const started = Date.now()
  const res = await fetchImpl(req.url, {
    method: 'POST',
    headers: req.headers,
    body: JSON.stringify(req.body),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  })
  const latencyMs = Date.now() - started
  const rawText = await res.text()
  if (!res.ok) {
    throw Object.assign(Error(`模型请求失败（HTTP ${res.status}）`), { status: res.status, latencyMs })
  }
  let data = null
  try { data = JSON.parse(rawText) } catch { throw Error('模型响应不是合法 JSON') }
  return { status: res.status, latencyMs, text: String(req.extract(data) || '').slice(0, 8000) }
}

function buildPayload(root, cfg, { runId, defectId, prompt }) {
  const parts = []
  if (prompt) parts.push('问题说明：\n' + String(prompt).slice(0, 1500))
  if (runId) {
    try {
      const run = runDetail(root, runId)
      const summary = {
        id: run.id,
        runner: run.runner,
        decision: run.decision,
        reason: run.reason,
        testResult: run.testResult,
        failing: (run.failing || []).slice(0, 30),
        module: run.module,
      }
      parts.push('运行摘要：\n' + JSON.stringify(summary, null, 2))
      if (cfg.dataScope === 'diff-and-errors') {
        if (run.tail) parts.push('错误尾部：\n' + String(run.tail).slice(-3000))
        try {
          const stat = execFileSync('git', ['diff', '--stat'], { cwd: root, encoding: 'utf8', timeout: 5000 }).trim()
          if (stat) parts.push('变更摘要：\n' + stat.slice(0, 2000))
        } catch { /* 忽略非 git 或空 diff */ }
      }
    } catch { /* runId 不可读时不阻断 */ }
  }
  if (defectId) {
    const defect = l5Summary(root).defects.find(d => d.id === defectId)
    if (defect) {
      parts.push('缺陷记录：\n' + JSON.stringify({
        id: defect.id,
        summary: defect.summary,
        behavior: defect.behavior,
        module: defect.module,
        occurrences: defect.occurrences.length,
        status: defect.status,
      }, null, 2))
    }
  }
  if (!parts.length) parts.push('请输出简短连接与门禁分析建议。')
  return parts.join('\n\n').slice(0, cfg.maxInputChars)
}

export async function testGateModelConnection(root, { fetchImpl } = {}) {
  const { merged, activeKey } = resolveRaw(root)
  if (!merged.enabled) return { ok: false, error: '独立门禁模型未启用', provider: merged.provider, model: merged.model }
  if (!merged.baseUrl || !merged.model) return { ok: false, error: '缺少 baseUrl 或 model', provider: merged.provider, model: merged.model }
  if (merged.authMode !== 'authorized-host' && !activeKey) {
    return { ok: false, error: '缺少 API 密钥或环境变量 ' + (merged.apiKeyEnv || ''), provider: merged.provider, model: merged.model }
  }
  try {
    const out = await sendModelRequest(merged, activeKey, 'Reply OK', 'Connection check. Reply briefly.', fetchImpl)
    return { ok: true, provider: merged.provider, model: merged.model, status: out.status, latencyMs: out.latencyMs, message: '连接成功' }
  } catch (e) {
    return { ok: false, provider: merged.provider, model: merged.model, status: e.status || null, latencyMs: e.latencyMs || null, error: String(e.message || e) }
  }
}

export async function analyzeWithGateModel(root, { runId, defectId, prompt, fetchImpl } = {}) {
  const { merged, activeKey } = resolveRaw(root)
  if (!merged.enabled) {
    return { ok: false, degraded: true, error: 'disabled', gateVerdictUnchanged: true }
  }
  const usage = readUsage(root)
  if (usage.count >= merged.maxCallsPerDay) {
    return { ok: false, degraded: true, error: 'daily-budget-exceeded', callsToday: usage.count, remainingCallsToday: 0, gateVerdictUnchanged: true }
  }
  if (merged.authMode !== 'authorized-host' && !activeKey) {
    return { ok: false, degraded: true, error: 'missing-credentials', gateVerdictUnchanged: true }
  }
  const payload = buildPayload(root, merged, { runId, defectId, prompt })
  const systemText = '你是测试门禁分析助手。仅给出有证据的根因分析与补测建议，不得要求跳过测试或放宽门禁判定。'
  try {
    const out = await sendModelRequest(merged, activeKey, payload, systemText, fetchImpl)
    const nextUsage = incrementUsage(root)
    const record = {
      id: 'ana-' + randomUUID().slice(0, 12),
      at: new Date().toISOString(),
      runId: runId || null,
      defectId: defectId || null,
      provider: merged.provider,
      model: merged.model,
      dataScope: merged.dataScope,
      latencyMs: out.latencyMs,
      analysis: out.text,
    }
    const list = readJson(pathsFor(root, 'project').analyses, [])
    list.push(record)
    writeJson(pathsFor(root, 'project').analyses, list.slice(-30))
    return {
      ok: true,
      provider: merged.provider,
      model: merged.model,
      dataScope: merged.dataScope,
      latencyMs: out.latencyMs,
      callsToday: nextUsage.count,
      remainingCallsToday: Math.max(0, merged.maxCallsPerDay - nextUsage.count),
      analysis: out.text,
      gateVerdictUnchanged: true,
    }
  } catch (e) {
    return {
      ok: false,
      degraded: true,
      error: String(e.message || e),
      status: e.status || null,
      gateVerdictUnchanged: true,
    }
  }
}
