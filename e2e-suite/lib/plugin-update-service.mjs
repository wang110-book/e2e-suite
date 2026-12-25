import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { checkChannelUpdate, applyChannelUpdate } from './plugin-update.mjs'

// 商业级单一更新入口服务：前端只传 channel（stable/dev），服务端统一负责：
// 1. 通道分流与路径解析（开发版路径从本地注册表 ~/.e2e-suite-dev/source-repo.json 自动查找）
// 2. 更新策略选择（stable → incremental sha256 清单增量；dev → diff-sync 精准差异同步）
// 3. 生成带 HMAC 签名、10 分钟有效、一次性消费的更新计划 token（前端只持有 token，不接触路径/文件内容）
// 4. 执行后按宿主返回标准重启策略

const PLAN_SECRET = crypto.randomBytes(32)
const PLAN_TTL_MS = 10 * 60 * 1000
const plans = new Map()
const consumedTokens = new Set()

function signToken(payloadB64) {
  return crypto.createHmac('sha256', PLAN_SECRET).update(payloadB64).digest('hex').slice(0, 32)
}

function issueToken(planRecord) {
  const id = crypto.randomUUID()
  const payloadB64 = Buffer.from(JSON.stringify({ id, exp: Date.now() + PLAN_TTL_MS })).toString('base64url')
  const token = `${payloadB64}.${signToken(payloadB64)}`
  plans.set(token, { ...planRecord, exp: Date.now() + PLAN_TTL_MS })
  return token
}

function consumeToken(token) {
  if (typeof token !== 'string' || !token.includes('.')) throw Error('无效的更新计划凭据')
  if (consumedTokens.has(token)) throw Error('该更新计划已执行过，请重新检查更新')
  const [payloadB64, sig] = token.split('.')
  if (signToken(payloadB64) !== sig) throw Error('更新计划凭据签名无效')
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

// 后台自动解析开发版源码目录（优先级：已安装插件内标记 → 本机开发市场注册表），前端无需也不允许传入路径
export function resolveDevSourceFromRegistry() {
  const regFile = path.join(os.homedir(), '.e2e-suite-dev', 'source-repo.json')
  try {
    const j = JSON.parse(fs.readFileSync(regFile, 'utf8'))
    if (j?.devSourceDir && fs.existsSync(j.devSourceDir)) return j.devSourceDir
  } catch {}
  return null
}

export async function preparePluginUpdate({ channel = 'stable', pluginRoot, fetchImpl } = {}) {
  const ch = channel === 'dev' ? 'dev' : 'stable'
  let devSourceDir = null
  if (ch === 'dev') {
    devSourceDir = resolveDevSourceFromRegistry()
    if (!devSourceDir) {
      return {
        ok: false,
        status: 'not-installed',
        channel: 'dev',
        message: '开发版轨道未在本机安装。请先在终端运行 tools/install-dev.mjs 完成开发版安装，再使用此通道更新。',
      }
    }
  }
  const { fileURLToPath } = await import('node:url')
  const effectiveRoot = pluginRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  if (ch === 'dev') {
    const relA = path.resolve(effectiveRoot).toLowerCase(), relB = path.resolve(devSourceDir).toLowerCase()
    if (relA === relB) {
      return { ok: false, status: "source-self", channel: "dev", message: "当前正从本机源码目录直接运行开发版，无需自同步。如需测试独立开发版更新，请通过 tools/install-dev.mjs 安装开发版。" }
    }
  }
  const check = await checkChannelUpdate({ pluginRoot, channel: ch, devSourceDir, fetchImpl })
  if (!check.ok) {
    return { ok: false, status: 'check-failed', channel: ch, message: check.error || check.reason || '检查更新失败' }
  }
  const mode = ch === 'dev' ? 'diff-sync' : 'incremental'
  const modeLabel = ch === 'dev'
    ? '差异同步（只写入变化的托管代码文件，你的数据与基线完全保留）'
    : '增量更新（按官方清单 sha256 校验，失败自动回滚，你的数据与基线完全保留）'
  const token = issueToken({ channel: ch, devSourceDir, mode, pluginRoot, tag: check.latestTag, fetchImpl })
  const counts = check.diff
    ? { added: check.diff.added.length, updated: check.diff.updated.length, deleted: check.diff.deleted.length }
    : { added: 0, updated: 0, deleted: 0 }
  return {
    ok: true,
    status: check.hasUpdate ? 'update-available' : 'up-to-date',
    channel: ch,
    mode,
    modeLabel,
    currentVersion: check.currentVersion,
    latestVersion: check.latestVersion,
    notes: check.notes || '',
    counts,
    filePreview: check.diff
      ? [
          ...(check.diff.added || []).map(x => ({ type: '+', path: x.path })),
          ...(check.diff.updated || []).map(x => ({ type: '~', path: x.path })),
          ...(check.diff.deleted || []).map(x => ({ type: '-', path: x.path })),
        ].slice(0, 50)
      : [],
    planToken: check.hasUpdate ? token : null,
    restartPolicy: 'host-restart',
  }
}

export async function applyPreparedUpdate({ token, hostInfo } = {}) {
  const rec = consumeToken(token)
  const result = await applyChannelUpdate({
    pluginRoot: rec.pluginRoot,
    channel: rec.channel,
    devSourceDir: rec.devSourceDir,
    tag: rec.tag,
    fetchImpl: rec.fetchImpl,
  })
  if (!result.ok) return { ...result, message: result.error || result.reason || '更新失败' }
  // 服务端按平台统一判断并返回重启策略说明（MCP 协议不支持插件自重启宿主进程）
  const hostName = hostInfo?.host === 'zcode-desktop' ? 'ZCode'
    : hostInfo?.host === 'antigravity' ? '反重力（Antigravity）' : '宿主平台'
  return {
    ok: true,
    applied: result.applied !== false,
    channel: rec.channel,
    mode: rec.mode,
    counts: { added: result.added || 0, updated: result.updated || 0, deleted: result.deleted || 0 },
    restartPolicy: result.restartRequired ? 'host-restart' : 'panel-refresh-only',
    hostName,
    message: result.restartRequired
      ? `代码文件已更新。面板界面可立即刷新使用新版；后端逻辑与自动检查钩子需要重启 ${hostName} 后生效（你的运行数据与保护基线均已保留）。`
      : '当前代码已是最新，无需重启。',
  }
}
