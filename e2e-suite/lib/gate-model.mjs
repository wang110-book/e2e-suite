import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isToolEnabled } from './modules-store.mjs'
import { redactDiagnostic } from './diagnostics.mjs'
import { randomUUID } from 'node:crypto'
import { projectDir, runDetail, atomicWriteJson } from './project-store.mjs'
import { l5Summary, recordExtraSummaryCall } from './l5-assets.mjs'
import { readSecret, readSecretMeta, writeSecret, deleteSecret, secretBackendLabel } from './secret-store.mjs'

const MAX_RESPONSE_BYTES = 1024 * 1024

const PROVIDERS = ['openai-compatible', 'anthropic', 'gemini', 'custom-bearer']
const AUTH_MODES = ['api-key', 'env', 'authorized-host']
const DATA_SCOPES = ['summary-only', 'diff-and-errors']
const DEFAULT_AUTO_TRIGGERS = Object.freeze({
  failureDiagnosis: true,
  blindSpotScan: true,
  l5AutoDraft: false,
  goalDrift: true,
  autoReview: false,
})
const DEFAULTS = {
  enabled: false,
  provider: 'openai-compatible',
  authMode: 'api-key',
  baseUrl: '',
  model: '',
  apiKeyEnv: '',
  dataScope: 'summary-only',
  allowSkillContent: false,
  allowReviewDiff: true,
  allowReviewTests: true,
  maxCallsPerDay: 20,
  timeoutMs: 300000,
  maxOutputTokens: 2048,
  maxInputChars: 24000,
  reasoningEffort: '',
  autoTriggers: { ...DEFAULT_AUTO_TRIGGERS },
}
const REASONING_EFFORTS = ['', 'low', 'medium', 'high']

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
    health: path.join(projectDir(root), 'l5', 'gate-model-health.json'),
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
  atomicWriteJson(file, value)
}

function maskKey(key) {
  if (typeof key !== 'string' || !key.length) return null
  if (key.length < 12) return '***'
  return key.slice(0, 3) + '***' + key.slice(-4)
}

const FORBIDDEN_ENV_RE = /^(?:GITHUB_|GH_|AWS_|AZURE_(?!OPENAI)|GCP_|GOOGLE_APPLICATION_|FIREBASE_|E2E_SUITE_|SSH_|NPM_|NODE_|DOCKER_|KUBE|PG|MYSQL_|REDIS_|DB_|DATABASE_|STRIPE_|SLACK_|DISCORD_|TELEGRAM_|TWILIO_|SENDGRID_|SENTRY_|VERCEL_|CLOUDFLARE_|HF_HUB_|COOKIE|SESSION)/i
const ALLOWED_MODEL_ENV_RE = /^(?:OPENAI|ANTHROPIC|CLAUDE|GEMINI|GOOGLE_API|DEEPSEEK|ZHIPU|GLM|MOONSHOT|KIMI|DASHSCOPE|QWEN|OPENROUTER|GROQ|MISTRAL|COHERE|AZURE_OPENAI|SILICONFLOW|VOLCENGINE|ARK|XAI|TOGETHER|FIREWORKS|PERPLEXITY|OLLAMA|VLLM|LITELLM|E2E_TEST_MODEL|GATE_MODEL|LLM|MODEL)[A-Z0-9_]*$/i

export function isAllowedModelEnvVar(name) {
  if (typeof name !== 'string' || !name) return false
  if (FORBIDDEN_ENV_RE.test(name)) return false
  return ALLOWED_MODEL_ENV_RE.test(name)
}

function validateBaseUrl(raw) {
  if (raw === '' || raw === null || raw === undefined) return ''
  if (typeof raw !== 'string') throw Error('baseUrl 必须是字符串')
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  let parsed
  try { parsed = new URL(trimmed) } catch { throw Error('baseUrl 不是合法 URL') }
  if (parsed.username || parsed.password) throw Error('baseUrl 不允许包含内嵌凭据')
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if (parsed.protocol === 'https:') return trimmed
  if (parsed.protocol === 'http:' && isLocal) return trimmed
  throw Error('baseUrl 必须使用 https://（仅本机 localhost/127.0.0.1 允许 http://）')
}

function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('配置必须是对象')
  const out = {}
  const allowed = new Set([
    'scope', 'inherit', 'enabled', 'provider', 'authMode', 'baseUrl', 'model',
    'apiKey', 'apiKeyEnv', 'clearApiKey', 'copySecretFrom', 'dataScope', 'allowSkillContent', 'allowReviewDiff', 'allowReviewTests',
    'maxCallsPerDay', 'timeoutMs', 'maxOutputTokens', 'maxInputChars', 'reasoningEffort', 'autoTriggers',
  ])
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) throw Error('未知 gate_model 字段：' + key)
  }
  if (patch.copySecretFrom !== undefined && !['project', 'global'].includes(patch.copySecretFrom)) {
    throw Error('copySecretFrom 可选 project 或 global')
  }
  for (const key of ['allowReviewDiff','allowReviewTests']) {
    if (patch[key] === undefined) continue
    if (typeof patch[key] !== 'boolean') throw Error(key + ' 必须是布尔值')
    out[key] = patch[key]
  }
  if (patch.allowSkillContent !== undefined) {
    if (typeof patch.allowSkillContent !== 'boolean') throw Error('allowSkillContent 必须是布尔值')
    out.allowSkillContent = patch.allowSkillContent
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
    if (v && !isAllowedModelEnvVar(v)) {
      throw Error('apiKeyEnv 仅允许模型服务相关环境变量名（如 OPENAI_API_KEY、ANTHROPIC_API_KEY、GEMINI_API_KEY）')
    }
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
  intField('maxCallsPerDay', 0, 500)
  intField('timeoutMs', 1000, 3600000)
  intField('maxOutputTokens', 64, 8192)
  intField('maxInputChars', 500, 128000)
  if (patch.reasoningEffort !== undefined) {
    if (!REASONING_EFFORTS.includes(patch.reasoningEffort)) throw Error('reasoningEffort 可选 low、medium、high，留空表示默认')
    out.reasoningEffort = patch.reasoningEffort
  }
  if (patch.autoTriggers !== undefined) {
    if (!patch.autoTriggers || typeof patch.autoTriggers !== 'object' || Array.isArray(patch.autoTriggers)) {
      throw Error('autoTriggers 必须是对象')
    }
    const cleanTriggers = {}
    for (const [k, v] of Object.entries(patch.autoTriggers)) {
      if (!Object.hasOwn(DEFAULT_AUTO_TRIGGERS, k)) throw Error('未知 autoTriggers 字段：' + k)
      if (typeof v !== 'boolean') throw Error(`autoTriggers.${k} 必须是布尔值`)
      cleanTriggers[k] = v
    }
    out.autoTriggers = cleanTriggers
  }
  return out
}

function todayKey() {
  return new Date().toISOString().slice(0, 10)
}

// An exclusive slot is the receipt. Crashes/timeouts consume their slot because the provider may have billed it.
// maxCallsPerDay === 0 means unlimited calls for the local project.
function readUsage(root, day = todayKey()) {
  const file = pathsFor(root,'project').usage
  const legacy = readJson(file, null)
  const legacyCount = legacy?.day === day && Number.isSafeInteger(legacy.count) && legacy.count > 0 ? legacy.count : 0
  const dir = path.join(path.dirname(file),'model-calls',day)
  let slots = []
  try { slots = fs.readdirSync(dir).filter(n=>n.endsWith('.json') && !n.startsWith('.')) }
  catch (e) { if(e.code !== 'ENOENT') throw e }
  // Legacy usage.json count is only counted when the slot dir has not been initialized yet;
  // reserveCall materializes legacyCount as tombstone slots once, so count === occupied slots.
  return {dir, day, legacyCount, slots:slots.length, count:legacyCount > 0 && slots.length === 0 ? legacyCount : slots.length}
}

function pruneOldCallDirs(modelCallsRoot, keepDays = 14) {
  try {
    const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000
    for (const ent of fs.readdirSync(modelCallsRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(ent.name)) continue
      const ts = Date.parse(ent.name + 'T00:00:00Z')
      if (Number.isFinite(ts) && ts < cutoff) {
        try { fs.rmSync(path.join(modelCallsRoot, ent.name), { recursive: true, force: true }) } catch {}
      }
    }
  } catch {}
}

function reserveCall(root, cfg, purpose) {
  if (!isToolEnabled(root,'gate_model') || (purpose !== 'connection' && !cfg.enabled)) {
    throw Error('disabled')
  }
  const day = todayKey()
  const usage0 = readUsage(root, day)
  const dir = usage0.dir
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  pruneOldCallDirs(path.dirname(dir))
  const { legacyCount, slots, count } = readUsage(root, day)
  if (cfg.maxCallsPerDay > 0 && count >= cfg.maxCallsPerDay) throw Error('daily-budget-exceeded')
  if (slots === 0 && legacyCount > 0) {
    for (let n = 0; n < legacyCount; n++) {
      try { fs.writeFileSync(path.join(dir, n + '.json'), JSON.stringify({ migrated: true, at: new Date().toISOString() }), { flag: 'wx', mode: 0o600 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
    }
  }
  if (cfg.maxCallsPerDay === 0) {
    const file = path.join(dir, 'call-' + randomUUID() + '.json')
    const record = {at:new Date().toISOString(),purpose,scope:cfg.dataScope,status:'pending'}
    fs.writeFileSync(file,JSON.stringify(record),{flag:'wx',mode:0o600})
    return status => writeJson(file,{...record,status})
  }
  for (let n = 0; n < cfg.maxCallsPerDay; n++) {
    const file = path.join(dir,n+'.json')
    const record = {at:new Date().toISOString(),purpose,scope:cfg.dataScope,status:'pending'}
    try { fs.writeFileSync(file,JSON.stringify(record),{flag:'wx',mode:0o600}) }
    catch (e) { if (e.code === 'EEXIST') continue; throw e }
    return status => writeJson(file,{...record,status})
  }
  throw Error('daily-budget-exceeded')
}

function defaultHealth() {
  return {
    consecutiveFailures: 0,
    circuitOpen: false,
    openedAt: null,
    lastError: null,
    totalCalls: 0,
    successCalls: 0,
    validSchemaCalls: 0,
    totalLatencyMs: 0,
    avgLatencyMs: 0,
  }
}

function readHealth(root) {
  try {
    const h = readJson(pathsFor(root, 'project').health, null)
    if (!h || typeof h !== 'object' || Array.isArray(h)) return defaultHealth()
    return { ...defaultHealth(), ...h }
  } catch {
    return defaultHealth()
  }
}

function writeHealth(root, h) {
  try { writeJson(pathsFor(root, 'project').health, h) } catch {}
}

export function resetGateModelHealth(root) {
  const h = defaultHealth()
  writeHealth(root, h)
  return h
}

function recordHealthOutcome(root, { ok, schemaOk = ok, latencyMs = 0, error = null }) {
  const h = readHealth(root)
  h.totalCalls += 1
  if (Number.isFinite(latencyMs) && latencyMs >= 0) {
    h.totalLatencyMs += latencyMs
    h.avgLatencyMs = Math.round(h.totalLatencyMs / h.totalCalls)
  }
  if (ok) {
    h.successCalls += 1
    if (schemaOk) h.validSchemaCalls += 1
    h.consecutiveFailures = 0
    h.circuitOpen = false
    h.openedAt = null
    h.lastError = null
  } else {
    h.consecutiveFailures += 1
    h.lastError = String(error || '请求失败').slice(0, 240)
    if (h.consecutiveFailures >= 3 && !h.circuitOpen) {
      h.circuitOpen = true
      h.openedAt = new Date().toISOString()
    }
  }
  writeHealth(root, h)
  return h
}

function isCircuitCoolingDown(health, nowMs = Date.now()) {
  if (!health?.circuitOpen || !health.openedAt) return false
  const openedMs = Date.parse(health.openedAt)
  if (!Number.isFinite(openedMs)) return false
  const extra = Math.max(0, (health.consecutiveFailures || 3) - 3)
  const cooldownMs = Math.min(30 * 60_000, 60_000 * Math.pow(2, extra))
  return (nowMs - openedMs) < cooldownMs
}

function stripTrailingCommasOutsideStrings(s) {
  let out = ''
  let inStr = false
  let escaped = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; out += ch; continue }
    if (ch === ',') {
      let j = i + 1
      while (j < s.length && /\s/.test(s[j])) j++
      if (s[j] === '}' || s[j] === ']') continue
    }
    out += ch
  }
  return out
}

function extractBalancedCandidates(text) {
  const s = String(text || '')
  const out = []
  let i = 0
  while (i < s.length) {
    if (s[i] !== '{' && s[i] !== '[') { i++; continue }
    const start = i
    const openChar = s[i]
    const closeChar = openChar === '{' ? '}' : ']'
    let depth = 0
    let inStr = false
    let escaped = false
    let matchedEnd = -1
    for (let j = start; j < s.length; j++) {
      const ch = s[j]
      if (inStr) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') { inStr = true; continue }
      if (ch === openChar) depth++
      else if (ch === closeChar) {
        depth--
        if (depth === 0) { matchedEnd = j; break }
      }
    }
    if (matchedEnd > start) {
      out.push(s.slice(start, matchedEnd + 1))
      i = matchedEnd + 1
    } else {
      i++
    }
  }
  return out
}

/**
 * 宽容 JSON 校对器：兼容 Markdown 代码围栏、前后废话、尾逗号、字段别名和常见标量强转。
 * 校验失败时尽可能返回已解析的安全子集 partial，供调用方平滑兜底。
 */
export function parseTolerantJson(rawText, schemaSpec = {}) {
  const original = String(rawText || '').trim()
  if (!original) return { ok: false, partial: null, errors: ['模型返回为空'] }

  const candidates = []
  const fences = [...original.matchAll(/```(?:json|javascript|js)?\s*([\s\S]*?)```/gi)]
  for (const f of fences) {
    const body = f[1].trim()
    if (body) candidates.push({ text: body, repaired: true })
  }
  candidates.push({ text: original, repaired: false })

  let parsed = null
  let foundParsed = false
  let repaired = false
  let lastErr = null
  for (const c of candidates) {
    try {
      parsed = JSON.parse(c.text)
      foundParsed = true
      repaired = c.repaired
      break
    } catch (e) {
      lastErr = e
      for (const sliced of extractBalancedCandidates(c.text)) {
        try {
          parsed = JSON.parse(stripTrailingCommasOutsideStrings(sliced))
          foundParsed = true
          repaired = true
          break
        } catch (e2) { lastErr = e2 }
      }
      if (foundParsed) break
    }
  }
  if (!foundParsed) {
    return {
      ok: false,
      partial: null,
      errors: [lastErr ? 'JSON 解析失败：' + lastErr.message : '未在响应中找到合法 JSON 结构'],
    }
  }

  if (!schemaSpec.fields || typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: parsed !== null && typeof parsed === 'object', value: parsed, partial: parsed, repaired, errors: [] }
  }

  const normalized = { ...parsed }
  if (schemaSpec.aliases && typeof schemaSpec.aliases === 'object') {
    for (const [alias, canonical] of Object.entries(schemaSpec.aliases)) {
      if (normalized[canonical] === undefined && normalized[alias] !== undefined) {
        normalized[canonical] = normalized[alias]
        repaired = true
      }
    }
  }

  const out = {}
  const errors = []
  for (const [field, spec] of Object.entries(schemaSpec.fields)) {
    const raw = normalized[field]
    if (raw === undefined || raw === null) {
      if (spec.required) errors.push(`缺少字段 ${field}`)
      continue
    }
    if (spec.type === 'string') {
      out[field] = typeof raw === 'string' ? raw.trim() : String(raw).trim()
      if (typeof raw !== 'string') repaired = true
      if (spec.enum && !spec.enum.includes(out[field])) {
        errors.push(`字段 ${field} 取值无效：${out[field]}`)
        delete out[field]
      }
    } else if (spec.type === 'boolean') {
      if (typeof raw === 'boolean') out[field] = raw
      else if (typeof raw === 'string' && /^(true|false|yes|no|1|0)$/i.test(raw.trim())) {
        out[field] = /^(true|yes|1)$/i.test(raw.trim())
        repaired = true
      } else if (typeof raw === 'number') {
        out[field] = raw !== 0
        repaired = true
      } else {
        errors.push(`字段 ${field} 不是布尔值`)
      }
    } else if (spec.type === 'number') {
      const n = typeof raw === 'number' ? raw : Number(raw)
      if (Number.isFinite(n)) {
        out[field] = n
        if (typeof raw !== 'number') repaired = true
      } else {
        errors.push(`字段 ${field} 不是合法数字`)
      }
    } else if (spec.type === 'array') {
      if (Array.isArray(raw)) out[field] = raw
      else if (typeof raw === 'string' && raw.trim()) {
        out[field] = [raw.trim()]
        repaired = true
      } else {
        errors.push(`字段 ${field} 不是数组`)
      }
    } else if (spec.type === 'object') {
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) out[field] = raw
      else errors.push(`字段 ${field} 不是对象`)
    } else {
      out[field] = raw
    }
  }

  return errors.length
    ? { ok: false, partial: out, repaired, errors }
    : { ok: true, value: out, repaired, errors: [] }
}

function readMergedConfig(root) {
  const readLayer = scope => Object.fromEntries(Object.entries(readJson(pathsFor(root, scope).config, {}))
    .filter(([key]) => Object.hasOwn(DEFAULTS, key)))
  const globalCfg = readLayer('global')
  const projectCfg = readLayer('project')
  const merged = { ...DEFAULTS, autoTriggers: { ...DEFAULT_AUTO_TRIGGERS } }
  const sources = {}
  for (const key of Object.keys(DEFAULTS)) sources[key] = 'defaults'
  for (const [k, v] of Object.entries(globalCfg)) {
    if (!Object.hasOwn(DEFAULTS, k)) continue
    if (k === 'autoTriggers' && v && typeof v === 'object') merged.autoTriggers = { ...merged.autoTriggers, ...v }
    else merged[k] = v
    sources[k] = 'global'
  }
  for (const [k, v] of Object.entries(projectCfg)) {
    if (!Object.hasOwn(DEFAULTS, k)) continue
    if (k === 'autoTriggers' && v && typeof v === 'object') merged.autoTriggers = { ...merged.autoTriggers, ...v }
    else merged[k] = v
    sources[k] = 'project'
  }
  return { merged, sources, globalCfg, projectCfg }
}

function resolveRaw(root) {
  const { merged, sources, globalCfg, projectCfg } = readMergedConfig(root)
  const projectSecret = readSecret(pathsFor(root, 'project').secret)
  const globalSecret = readSecret(pathsFor(root, 'global').secret)
  const storedKey = projectSecret?.apiKey || globalSecret?.apiKey || ''
  const secretSource = projectSecret?.apiKey ? 'project' : globalSecret?.apiKey ? 'global' : null
  const envKey = merged.authMode === 'env' && merged.apiKeyEnv ? (process.env[merged.apiKeyEnv] || '') : ''
  const activeKey = merged.authMode === 'env' ? envKey : merged.authMode === 'api-key' ? storedKey : ''
  return { merged, sources, storedKey, secretSource, activeKey, globalCfg, projectCfg, globalSecret, projectSecret }
}

function resolveConfigMeta(root) {
  const { merged, sources, globalCfg, projectCfg } = readMergedConfig(root)
  const projectSecret = readSecretMeta(pathsFor(root, 'project').secret)
  const globalSecret = readSecretMeta(pathsFor(root, 'global').secret)
  const secretSource = projectSecret?.hasApiKey ? 'project' : globalSecret?.hasApiKey ? 'global' : null
  const envKey = merged.authMode === 'env' && merged.apiKeyEnv ? (process.env[merged.apiKeyEnv] || '') : ''
  const hasActiveKey = merged.authMode === 'env' ? Boolean(envKey) : merged.authMode === 'api-key' ? Boolean(secretSource) : false
  const apiKeyPreview = merged.authMode === 'env'
    ? maskKey(envKey)
    : merged.authMode === 'api-key'
      ? (secretSource === 'project' ? projectSecret.apiKeyPreview : secretSource === 'global' ? globalSecret.apiKeyPreview : null)
      : null
  return { merged, sources, secretSource, hasActiveKey, apiKeyPreview, globalCfg, projectCfg, globalSecret, projectSecret }
}

export function gateModelConfig(root) {
  const { merged, sources, secretSource, hasActiveKey, apiKeyPreview, globalCfg, projectCfg, globalSecret, projectSecret } = resolveConfigMeta(root)
  const usage = readUsage(root)
  let recent = []
  try {
    const list = readJson(pathsFor(root, 'project').analyses, [])
    recent = Array.isArray(list) ? list.slice(-5) : []
  } catch { recent = [] }
  const secretBackend = merged.authMode === 'env'
    ? (hasActiveKey ? 'env' : null)
    : (secretSource === 'project' ? projectSecret?.backend : secretSource === 'global' ? globalSecret?.backend : null) || null
  return {
    ...merged,
    sources,
    layers: { global: globalCfg, project: projectCfg, defaults: { ...DEFAULTS } },
    secrets: {
      global: { hasApiKey: Boolean(globalSecret?.hasApiKey), apiKeyPreview: globalSecret?.apiKeyPreview || null, backend: globalSecret?.backend || null },
      project: { hasApiKey: Boolean(projectSecret?.hasApiKey), apiKeyPreview: projectSecret?.apiKeyPreview || null, backend: projectSecret?.backend || null },
    },
    hasApiKey: hasActiveKey,
    apiKeyPreview,
    apiKeySource: merged.authMode === 'env' ? (hasActiveKey ? 'env:' + merged.apiKeyEnv : null) : (hasActiveKey ? secretSource : null),
    secretBackend,
    secretBackendLabel: secretBackendLabel(secretBackend),
    callsToday: usage.count,
    remainingCallsToday: merged.maxCallsPerDay > 0 ? Math.max(0, merged.maxCallsPerDay - usage.count) : 999999,
    health: readHealth(root),
  }
}

export function configureGateModel(root, patch = {}) {
  const scope = patch.scope === 'global' ? 'global' : 'project'
  if (patch.scope !== undefined && !['project', 'global'].includes(patch.scope)) {
    throw Error('scope 可选 project 或 global')
  }
  const cleaned = validatePatch(patch)
  const target = pathsFor(root, scope)
  const { globalCfg, projectCfg } = resolveRaw(root)
  const nextBase = scope === 'global' ? globalCfg : projectCfg
  const next = { ...nextBase, ...cleaned }
  if (cleaned.autoTriggers) {
    next.autoTriggers = { ...(nextBase.autoTriggers && typeof nextBase.autoTriggers === 'object' ? nextBase.autoTriggers : {}), ...cleaned.autoTriggers }
  }
  const inherit = patch.inherit ?? []
  if (!Array.isArray(inherit)) throw Error('inherit 应为字段列表')
  for (const key of inherit) {
    if (typeof key !== 'string' || !Object.hasOwn(DEFAULTS, key) || Object.hasOwn(cleaned, key)) {
      throw Error('继承字段无效或与修改冲突')
    }
    delete next[key]
  }
  if (patch.apiKey !== undefined && (patch.clearApiKey || typeof patch.apiKey !== 'string' || !patch.apiKey.trim())) {
    throw Error('apiKey 不能为空字符串或同时清除')
  }
  let copiedSecret = null
  if (patch.copySecretFrom !== undefined) {
    if (patch.apiKey !== undefined || patch.clearApiKey === true) {
      throw Error('copySecretFrom 不能与 apiKey 或 clearApiKey 同时使用')
    }
    if (patch.copySecretFrom === scope) {
      throw Error('copySecretFrom 不能与当前作用域相同')
    }
    const srcSecret = readSecret(pathsFor(root, patch.copySecretFrom).secret)
    if (!srcSecret?.apiKey) throw Error('来源作用域尚未保存 API Key')
    copiedSecret = srcSecret.apiKey
  }
  // Validate global settings independently of the active project's overrides.
  const effective = scope === 'global' ? { ...DEFAULTS, ...next } : { ...DEFAULTS, ...globalCfg, ...next }
  if (effective.enabled) {
    if (!effective.baseUrl) throw Error('启用分析模型时必须填写 baseUrl')
    if (!effective.model) throw Error('启用分析模型时必须填写 model')
    if (effective.authMode === 'env' && !effective.apiKeyEnv) throw Error('authMode=env 时必须填写 apiKeyEnv')
  }
  writeJson(target.config, next)
  const urlChanged = cleaned.baseUrl !== undefined && Boolean(nextBase.baseUrl) && cleaned.baseUrl !== nextBase.baseUrl
  if (patch.clearApiKey === true) {
    deleteSecret(target.secret)
  } else if (patch.apiKey !== undefined) {
    writeSecret(target.secret, patch.apiKey.trim())
  } else if (copiedSecret !== null) {
    writeSecret(target.secret, copiedSecret)
  } else if (urlChanged) {
    deleteSecret(target.secret)
  }
  return gateModelConfig(root)
}

function buildRequest(cfg, apiKey, prompt, systemText) {
  const headers = { 'content-type': 'application/json' }
  const base = cfg.baseUrl.replace(/\/+$/, '')
  const effort = cfg.reasoningEffort || ''
  const effortBudget = effort === 'low' ? 1024 : effort === 'medium' ? 2048 : 4096
  if (cfg.provider === 'openai-compatible') {
    if (apiKey) headers.authorization = 'Bearer ' + apiKey
    const maxTokens = effort ? Math.min(8192, Math.max(cfg.maxOutputTokens, effortBudget + 512)) : cfg.maxOutputTokens
    const body = {
      model: cfg.model,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: systemText },
        { role: 'user', content: prompt },
      ],
    }
    if (effort) body.reasoning_effort = effort
    return {
      url: base + '/chat/completions',
      headers,
      body,
      extract: data => data?.choices?.[0]?.message?.content || '',
    }
  }
  if (cfg.provider === 'anthropic') {
    if (apiKey) headers['x-api-key'] = apiKey
    headers['anthropic-version'] = '2023-06-01'
    const body = {
      model: cfg.model,
      max_tokens: effort ? Math.max(cfg.maxOutputTokens, effortBudget + 256) : cfg.maxOutputTokens,
      system: systemText,
      messages: [{ role: 'user', content: prompt }],
    }
    if (effort) body.thinking = { type: 'enabled', budget_tokens: effortBudget }
    return {
      url: base + '/v1/messages',
      headers,
      body,
      extract: data => (data?.content || []).filter(c => c.type !== 'thinking').map(c => c.text || '').join('\n') || '',
    }
  }
  if (cfg.provider === 'gemini') {
    if (apiKey) headers['x-goog-api-key'] = apiKey
    const generationConfig = { maxOutputTokens: effort ? Math.max(cfg.maxOutputTokens, effortBudget + 256) : cfg.maxOutputTokens }
    if (effort) generationConfig.thinkingConfig = { thinkingBudget: effortBudget }
    return {
      url: `${base}/models/${encodeURIComponent(cfg.model)}:generateContent`,
      headers,
      body: {
        systemInstruction: { parts: [{ text: systemText }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig,
      },
      extract: data => (data?.candidates?.[0]?.content?.parts || []).filter(p => !p?.thought).map(p => p.text || '').join('\n') || '',
    }
  }
  if (apiKey) headers.authorization = 'Bearer ' + apiKey
  const body = { model: cfg.model, system: systemText, prompt, maxOutputTokens: cfg.maxOutputTokens }
  if (effort) body.reasoning_effort = effort
  return {
    url: base,
    headers,
    body,
    extract: data => typeof data?.analysis === 'string' ? data.analysis : (data?.text || JSON.stringify(data || {})),
  }
}

async function sendModelRequest(root, cfg, apiKey, prompt, systemText, fetchImpl, purpose, inputs = {}) {
  // All optional content is added here, never interpolated into an assistant template.
  if (purpose === 'skill' && cfg.allowSkillContent !== true) throw Error('skill-content-disabled')
  if (purpose === 'review-suggestion') {
    const used = inputs.evidenceUsed || []
    if (prompt.length > cfg.maxInputChars || (used.length && cfg.dataScope !== 'diff-and-errors') ||
        (used.includes('git-diff') && !cfg.allowReviewDiff) ||
        (used.includes('test-snippet') && !cfg.allowReviewTests)) throw Error('review-scope-changed')
  }
  const parts = [prompt]
  if (purpose === 'skill') parts.push('技能内容：'+String(inputs.skill || '').slice(0,14000))
  if (cfg.dataScope === 'diff-and-errors') {
    if (inputs.stat) parts.push('变更统计：'+String(inputs.stat).slice(0,2000))
    const rawTail = inputs.tail || inputs.attempts?.at(-1)?.tail
    if (rawTail) parts.push('错误尾部：'+redactDiagnostic(String(rawTail)).slice(-3000))
    if (inputs.goals) parts.push('目标关键词匹配：'+JSON.stringify(inputs.goals))
  }
  const finish = reserveCall(root,cfg,purpose)
  try {
    const result = await requestProvider(cfg,apiKey,parts.join('\n').slice(0,cfg.maxInputChars),systemText,fetchImpl)
    finish('success')
    return result
  } catch (error) {
    finish('failed')
    throw error
  }
}

async function requestProvider(cfg, apiKey, prompt, systemText, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') throw Error('当前运行时不支持 fetch')
  const req = buildRequest(cfg, apiKey, prompt, systemText)
  const started = Date.now()
  let res
  try {
    res = await fetchImpl(req.url, {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify(req.body),
      redirect: 'error',
      signal: AbortSignal.timeout(cfg.timeoutMs),
    })
  } catch (err) {
    if (err && typeof err === 'object' && err.latencyMs === undefined) {
      err.latencyMs = Date.now() - started
    }
    throw err
  }
  const latencyMs = Date.now() - started
  let rawText = ''
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const buf = Buffer.from(value)
        totalBytes += buf.byteLength
        if (totalBytes > MAX_RESPONSE_BYTES) {
          try { await reader.cancel() } catch {}
          throw Error('模型响应体过大（超过 1 MiB）')
        }
        chunks.push(buf)
      }
    } finally {
      try { reader.releaseLock() } catch {}
    }
    rawText = Buffer.concat(chunks).toString('utf8')
  } else {
    rawText = await res.text()
    if (Buffer.byteLength(rawText, 'utf8') > MAX_RESPONSE_BYTES) {
      throw Error('模型响应体过大（超过 1 MiB）')
    }
  }
  if (!res.ok) {
    throw Object.assign(Error(`模型请求失败（HTTP ${res.status}）`), { status: res.status, latencyMs })
  }
  let data = null
  try { data = JSON.parse(rawText) } catch { throw Error('模型响应不是合法 JSON') }
  const choice0 = data?.choices?.[0]
  const finishReason = choice0?.finish_reason || data?.stop_reason || data?.candidates?.[0]?.finishReason || null
  const reasoningText = choice0?.message?.reasoning_content || choice0?.message?.reasoning || ''
  const reasoningTokens = data?.usage?.completion_tokens_details?.reasoning_tokens || 0
  const text = String(req.extract(data) || '').slice(0, 8000)
  return {
    status: res.status,
    latencyMs,
    text,
    finishReason,
    reasoningExhausted: !text.trim() && finishReason === 'length' && Boolean(reasoningText || reasoningTokens > 0),
  }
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

export async function invokeStructuredModel(root, { prompt, systemText, schemaSpec = {}, fetchImpl, recordAsExtra = false, purpose = "structured", inputs } = {}) {
  const { merged, activeKey } = resolveRaw(root)
  if (!merged.enabled || !isToolEnabled(root,'gate_model')) return { ok: false, usedModel: false, reason: 'disabled' }
  if (!merged.baseUrl || !merged.model) return { ok: false, usedModel: false, reason: 'incomplete-config' }
  if (merged.authMode !== 'authorized-host' && !activeKey) {
    return { ok: false, usedModel: false, reason: 'missing-credentials' }
  }
  const usage = readUsage(root)
  if (merged.maxCallsPerDay > 0 && usage.count >= merged.maxCallsPerDay) {
    return { ok: false, usedModel: false, reason: 'daily-budget-exceeded' }
  }

  const health = readHealth(root)
  // 半开按需试探：即便处于熔断状态，下次真正需要时仍做 1 次短超时轻试探，恢复即自动解除。
  const effectiveCfg = health.circuitOpen
    ? { ...merged, timeoutMs: Math.min(merged.timeoutMs, 5000) }
    : merged

  try {
    const out = await sendModelRequest(root,effectiveCfg,activeKey,String(prompt || ''),systemText,fetchImpl,purpose,inputs)
    if (recordAsExtra) recordExtraSummaryCall(root)
    if (out.reasoningExhausted) {
      recordHealthOutcome(root, { ok: true, schemaOk: false, latencyMs: out.latencyMs })
      return {
        ok: false,
        usedModel: true,
        partial: null,
        errors: ['思考链耗尽了 maxOutputTokens 预算，未输出正文，请调高最大输出 Token（建议 ≥ 2048）'],
        rawText: '',
        latencyMs: out.latencyMs,
        reason: 'reasoning-token-exhausted',
      }
    }
    const parsed = parseTolerantJson(out.text, schemaSpec)
    recordHealthOutcome(root, { ok: true, schemaOk: parsed.ok, latencyMs: out.latencyMs })
    if (parsed.ok) {
      return { ok: true, usedModel: true, value: parsed.value, repaired: parsed.repaired, latencyMs: out.latencyMs, recovered: health.circuitOpen }
    }
    return { ok: false, usedModel: true, partial: parsed.partial, errors: parsed.errors, rawText: out.text, latencyMs: out.latencyMs, reason: 'schema-mismatch' }
  } catch (e) {
    if (['disabled','daily-budget-exceeded','skill-content-disabled'].includes(e.message)) {
      return {ok:false,usedModel:false,reason:e.message}
    }
    const nextHealth = recordHealthOutcome(root, { ok: false, latencyMs: e.latencyMs || 0, error: e.message || e })
    const isTimeout = e?.name === 'TimeoutError' || /timed?\s*out|aborted due to timeout/i.test(String(e?.message || ''))
    return {
      ok: false,
      usedModel: true,
      circuitOpen: nextHealth.circuitOpen,
      error: String(e.message || e),
      status: e.status || null,
      reason: isTimeout ? 'request-timeout' : 'request-failed',
      ...(isTimeout ? { timeoutSec: Math.round(effectiveCfg.timeoutMs / 1000) } : {}),
    }
  }
}

export async function testGateModelConnection(root, { fetchImpl, draft, forbidCrossUrlCopy = false, forbidDraftEnv = false } = {}) {
  const { merged, activeKey, globalCfg, projectCfg, globalSecret, projectSecret } = resolveRaw(root)
  let effective = merged
  let testKey = activeKey
  let scope
  if (draft && typeof draft === 'object' && Object.keys(draft).length) {
    try {
      if (draft.scope !== undefined && !['project', 'global'].includes(draft.scope)) {
        throw Error('scope 可选 project 或 global')
      }
      scope = draft.scope === 'global' ? 'global' : 'project'
      const cleaned = validatePatch(draft)
      const base = scope === 'global' ? { ...globalCfg } : { ...projectCfg }
      Object.assign(base, cleaned)
      const inherit = draft.inherit ?? []
      if (!Array.isArray(inherit)) throw Error('inherit 应为字段列表')
      for (const key of inherit) {
        if (typeof key !== 'string' || !Object.hasOwn(DEFAULTS, key) || Object.hasOwn(cleaned, key)) {
          throw Error('继承字段无效或与修改冲突')
        }
        delete base[key]
      }
      if (draft.copySecretFrom !== undefined) {
        if (draft.apiKey !== undefined || draft.clearApiKey === true) {
          throw Error('copySecretFrom 不能与 apiKey 或 clearApiKey 同时使用')
        }
        if (draft.copySecretFrom === scope) {
          throw Error('copySecretFrom 不能与当前作用域相同')
        }
      }
      effective = scope === 'global' ? { ...DEFAULTS, ...base } : { ...DEFAULTS, ...globalCfg, ...base }
      effective.maxCallsPerDay = merged.maxCallsPerDay
      if (effective.authMode === 'authorized-host') {
        testKey = ''
      } else if (effective.authMode === 'env') {
        const ownCfg = scope === 'global' ? globalCfg : projectCfg
        const envChanged = cleaned.apiKeyEnv !== undefined && cleaned.apiKeyEnv !== ownCfg.apiKeyEnv
        const urlChanged = cleaned.baseUrl !== undefined && Boolean(ownCfg.baseUrl) && cleaned.baseUrl !== ownCfg.baseUrl
        if (forbidDraftEnv && (envChanged || urlChanged || (cleaned.authMode === 'env' && ownCfg.authMode !== 'env'))) {
          throw Error('远程 HTTP 连接器不允许通过草稿读取宿主环境变量')
        }
        if ((envChanged || urlChanged) && effective.apiKeyEnv && !isAllowedModelEnvVar(effective.apiKeyEnv)) {
          throw Error('apiKeyEnv 仅允许模型服务相关环境变量名')
        }
        testKey = effective.apiKeyEnv ? (process.env[effective.apiKeyEnv] || '') : ''
      } else {
        const explicitKey = typeof draft.apiKey === 'string' ? draft.apiKey.trim() : ''
        let copiedKey = ''
        if (draft.copySecretFrom) {
          const srcCfg = draft.copySecretFrom === 'global' ? globalCfg : projectCfg
          const srcUrl = String(srcCfg.baseUrl || '').replace(/\/+$/, '')
          const dstUrl = String(effective.baseUrl || '').replace(/\/+$/, '')
          if (forbidCrossUrlCopy && srcUrl && dstUrl && srcUrl !== dstUrl) {
            throw Error('跨地址复制密钥已被拒绝：目标 baseUrl 与来源作用域不一致，请显式输入新密钥')
          }
          copiedKey = readSecret(pathsFor(root, draft.copySecretFrom).secret)?.apiKey || ''
        }
        // Never implicitly carry a saved key to a different Base URL: that would leak credentials.
        // Explicit apiKey or an explicit copySecretFrom action (user chose to copy key for the new URL) is allowed.
        let implicitKey = ''
        if (draft.clearApiKey !== true && !explicitKey && !copiedKey) {
          const ownSecret = scope === 'global' ? globalSecret?.apiKey : projectSecret?.apiKey
          const ownScopeUrl = scope === 'global' ? globalCfg.baseUrl : projectCfg.baseUrl
          if (ownSecret && effective.baseUrl && effective.baseUrl === ownScopeUrl) {
            implicitKey = ownSecret
          } else if (scope === 'project' && !ownSecret && globalSecret?.apiKey && effective.baseUrl && effective.baseUrl === globalCfg.baseUrl) {
            // Project has no own secret and inherited global baseUrl unchanged: global key still belongs to this URL.
            implicitKey = globalSecret.apiKey
          }
        }
        testKey = explicitKey || copiedKey || implicitKey
      }
    } catch (e) {
      return { ok: false, error: String(e.message || e), provider: merged.provider, model: merged.model, ...(scope ? { scope } : {}) }
    }
  }
  if (!effective.baseUrl || !effective.model) {
    return { ok: false, error: '缺少 baseUrl 或 model', provider: effective.provider, model: effective.model, ...(scope ? { scope } : {}) }
  }
  if (effective.authMode !== 'authorized-host' && !testKey) {
    return { ok: false, error: '缺少 API 密钥或环境变量 ' + (effective.apiKeyEnv || ''), provider: effective.provider, model: effective.model, ...(scope ? { scope } : {}) }
  }
  try {
    const out = await sendModelRequest(root, effective, testKey, 'Reply OK', 'Connection check. Reply briefly.', fetchImpl, 'connection')
    recordHealthOutcome(root, { ok: true, schemaOk: true, latencyMs: out.latencyMs })
    return { ok: true, provider: effective.provider, model: effective.model, status: out.status, latencyMs: out.latencyMs, message: '连接成功', ...(scope ? { scope } : {}) }
  } catch (e) {
    recordHealthOutcome(root, { ok: false, latencyMs: e.latencyMs || 0, error: e.message || e })
    return { ok: false, provider: effective.provider, model: effective.model, status: e.status || null, latencyMs: e.latencyMs || null, error: String(e.message || e), ...(scope ? { scope } : {}) }
  }
}

export async function analyzeWithGateModel(root, { runId, defectId, prompt, fetchImpl } = {}) {
  const { merged, activeKey } = resolveRaw(root)
  if (!merged.enabled) {
    return { ok: false, degraded: true, error: 'disabled', gateVerdictUnchanged: true }
  }
  const usage = readUsage(root)
  if (merged.maxCallsPerDay > 0 && usage.count >= merged.maxCallsPerDay) {
    return { ok: false, degraded: true, error: 'daily-budget-exceeded', callsToday: usage.count, remainingCallsToday: 0, gateVerdictUnchanged: true }
  }
  if (merged.authMode !== 'authorized-host' && !activeKey) {
    return { ok: false, degraded: true, error: 'missing-credentials', gateVerdictUnchanged: true }
  }
  const health = readHealth(root)
  // 半开按需试探：熔断状态下使用短超时试探，恢复即解除。
  const effectiveCfg = health.circuitOpen ? { ...merged, timeoutMs: Math.min(merged.timeoutMs, 5000) } : merged
  const payload = buildPayload(root, effectiveCfg, { runId, defectId, prompt })
  const systemText = '你是测试门禁分析助手。仅给出有证据的根因分析与补测建议，不得要求跳过测试或放宽门禁判定。'
  try {
    let inputs
    if (runId) try { inputs = runDetail(root,runId) } catch {}
    const out = await sendModelRequest(root,effectiveCfg,activeKey,payload,systemText,fetchImpl,'analysis',inputs)
    recordHealthOutcome(root, { ok: true, schemaOk: true, latencyMs: out.latencyMs })
    recordExtraSummaryCall(root)
    const nextUsage = readUsage(root)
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
    let list = []
    try {
      const existing = readJson(pathsFor(root, 'project').analyses, [])
      if (Array.isArray(existing)) list = existing
    } catch {}
    list.push(record)
    writeJson(pathsFor(root, 'project').analyses, list.slice(-30))
    return {
      ok: true,
      provider: merged.provider,
      model: merged.model,
      dataScope: merged.dataScope,
      latencyMs: out.latencyMs,
      callsToday: nextUsage.count,
      remainingCallsToday: merged.maxCallsPerDay > 0 ? Math.max(0, merged.maxCallsPerDay - nextUsage.count) : 999999,
      analysis: out.text,
      gateVerdictUnchanged: true,
    }
  } catch (e) {
    recordHealthOutcome(root, { ok: false, latencyMs: e.latencyMs || 0, error: e.message || e })
    return {
      ok: false,
      degraded: true,
      error: String(e.message || e),
      status: e.status || null,
      gateVerdictUnchanged: true,
    }
  }
}
