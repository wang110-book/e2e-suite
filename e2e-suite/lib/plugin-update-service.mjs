import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { checkForPluginUpdate, applyPluginUpdate, detectPluginLayout } from './plugin-update.mjs'

// 统一 GitHub 正式版更新服务：
// 1. 单一正式版通道（从官方 GitHub release tag + update-manifest.json 增量拉取）
// 2. 逐文件 SHA-256 校验 + 原子写入 + 失败自动回滚，不修改用户数据与自定义文件
// 3. 签发带 HMAC、10 分钟有效、一次性消费的更新计划 token，防止并发或篡改执行

const PLAN_SECRET = crypto.randomBytes(32)
const PLAN_TTL_MS = 10 * 60 * 1000
const MAX_PLANS = 100
const plans = new Map()
const consumedTokens = new Set()

function signToken(payloadB64) {
  return crypto.createHmac('sha256', PLAN_SECRET).update(payloadB64).digest('hex').slice(0, 32)
}

function sweepPlans() {
  const now = Date.now()
  for (const [tok, rec] of plans) {
    if (!rec || rec.exp < now) plans.delete(tok)
  }
  while (plans.size >= MAX_PLANS) {
    const first = plans.keys().next().value
    if (!first) break
    plans.delete(first)
  }
}

function issueToken(planRecord) {
  sweepPlans()
  const id = crypto.randomUUID()
  const payloadB64 = Buffer.from(JSON.stringify({ id, exp: Date.now() + PLAN_TTL_MS })).toString('base64url')
  const token = `${payloadB64}.${signToken(payloadB64)}`
  plans.set(token, { ...planRecord, exp: Date.now() + PLAN_TTL_MS })
  return token
}

function consumeToken(token) {
  if (typeof token !== 'string') throw Error('无效的更新计划凭据')
  const parts = token.split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw Error('无效的更新计划凭据')
  if (consumedTokens.has(token)) throw Error('该更新计划已执行过，请重新检查更新')
  const expectedBuf = Buffer.from(signToken(parts[0]), 'utf8')
  const providedBuf = Buffer.from(parts[1], 'utf8')
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    throw Error('更新计划凭据签名无效')
  }
  const rec = plans.get(token)
  if (!rec || rec.exp < Date.now()) {
    plans.delete(token)
    throw Error('更新计划已过期（10 分钟有效），请重新检查更新')
  }
  plans.delete(token)
  consumedTokens.add(token)
  if (consumedTokens.size > 200) {
    const first = consumedTokens.values().next().value
    consumedTokens.delete(first)
  }
  return rec
}

const MODE_LABEL = 'GitHub 正式版增量更新（逐文件 SHA-256 校验，失败自动回滚）'

export async function preparePluginUpdate({ pluginRoot, fetchImpl, repo } = {}) {
  const effectiveRoot = pluginRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const layout = detectPluginLayout(effectiveRoot)
  const checkedAt = new Date().toISOString()

  if (layout === 'unknown') {
    return {
      ok: false,
      status: 'check-failed',
      channel: 'stable',
      mode: 'incremental',
      checkedAt,
      message: '无法识别当前插件安装布局，无法执行原地更新。',
    }
  }

  const check = await checkForPluginUpdate({ pluginRoot: effectiveRoot, fetchImpl, repo })
  if (!check.ok) {
    return {
      ok: false,
      status: 'check-failed',
      channel: 'stable',
      mode: 'incremental',
      currentVersion: check.currentVersion,
      latestVersion: check.latestVersion || null,
      latestTag: check.latestTag || null,
      repoUrl: check.repoUrl || null,
      tagUrl: check.tagUrl || null,
      checkedAt,
      message: check.error || check.reason || '检查更新失败，请稍后重试。',
    }
  }

  if (check.updatable === false && check.reason === 'source-repo') {
    return {
      ok: true,
      status: 'up-to-date',
      updatable: false,
      reason: 'source-repo',
      channel: 'stable',
      mode: 'incremental',
      modeLabel: MODE_LABEL,
      currentVersion: check.currentVersion,
      installedBytes: check.installedBytes || 0,
      counts: { added: 0, updated: 0, deleted: 0, keptLocal: 0, totalBytes: 0 },
      filePreview: [],
      planToken: null,
      restartPolicy: 'host-restart',
      repoUrl: check.repoUrl || null,
      checkedAt,
      message: '当前正从源码仓库目录运行，请直接通过 Git 拉取更新。',
    }
  }

  const token = check.hasUpdate
    ? issueToken({
        pluginRoot: effectiveRoot,
        tag: check.latestTag,
        expectedPlanHash: check.planHash,
        fetchImpl,
        repo,
      })
    : null
  const diff = check.diff
  const counts = diff
    ? {
        added: diff.added.length,
        updated: diff.updated.length,
        deleted: diff.deleted.length,
        keptLocal: diff.keptLocal?.length || 0,
        totalBytes: diff.totalBytes || 0,
      }
    : { added: 0, updated: 0, deleted: 0, keptLocal: 0, totalBytes: 0 }

  return {
    ok: true,
    status: check.hasUpdate ? 'update-available' : 'up-to-date',
    updatable: true,
    channel: 'stable',
    mode: 'incremental',
    modeLabel: MODE_LABEL,
    currentVersion: check.currentVersion,
    installedBytes: check.installedBytes || 0,
    latestVersion: check.latestVersion,
    latestTag: check.latestTag,
    generatedAt: check.generatedAt || null,
    notes: check.notes || '',
    counts,
    filePreview: diff
      ? [
          ...(diff.added || []).map(x => ({ type: '+', path: x.path, size: x.size || 0 })),
          ...(diff.updated || []).map(x => ({ type: '~', path: x.path, size: x.size || 0 })),
          ...(diff.deleted || []).map(x => ({ type: '-', path: x.path, size: x.size || 0 })),
        ].slice(0, 60)
      : [],
    planToken: token,
    restartPolicy: 'host-restart',
    repoUrl: check.repoUrl || null,
    tagUrl: check.tagUrl || null,
    checkedAt,
  }
}

export async function applyPreparedUpdate({ token, hostInfo } = {}) {
  const rec = consumeToken(token)
  const result = await applyPluginUpdate({
    pluginRoot: rec.pluginRoot,
    tag: rec.tag,
    expectedPlanHash: rec.expectedPlanHash,
    fetchImpl: rec.fetchImpl,
    repo: rec.repo,
  })
  if (!result.ok) {
    return { ...result, channel: 'stable', mode: 'incremental', message: result.error || result.reason || '更新失败，请重新检查更新后再试。' }
  }
  const hostName = hostInfo?.host === 'zcode-desktop' ? 'ZCode'
    : hostInfo?.host === 'antigravity' ? '反重力（Antigravity）' : '宿主平台'
  return {
    ok: true,
    applied: result.applied !== false,
    channel: 'stable',
    mode: 'incremental',
    currentVersion: result.currentVersion,
    version: result.version || result.latestVersion || null,
    latestVersion: result.latestVersion || null,
    counts: {
      added: result.added || 0,
      updated: result.updated || 0,
      deleted: result.deleted || 0,
      keptLocal: result.keptLocal || 0,
      totalBytes: result.totalBytes || 0,
    },
    restartPolicy: result.restartRequired ? 'host-restart' : 'panel-refresh-only',
    hostName,
    message: result.restartRequired
      ? `代码文件已更新。面板数据可立即刷新；后端逻辑与自动检查钩子需重启 ${hostName} 后生效（运行记录与保护基线已完整保留）。`
      : '当前代码已是最新，无需重启。',
  }
}
