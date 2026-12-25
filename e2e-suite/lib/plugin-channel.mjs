import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const CHANNEL_MARKER = '.e2e-suite-channel.json'
const MODULE_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function readChannelMarker(pluginRoot = MODULE_PLUGIN_ROOT) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(pluginRoot, CHANNEL_MARKER), 'utf8'))
    if (raw && (raw.channel === 'dev' || raw.channel === 'stable')) return raw
  } catch {}
  return { channel: 'stable' }
}

export function getCurrentChannel(pluginRoot = MODULE_PLUGIN_ROOT) {
  return readChannelMarker(pluginRoot).channel
}

// 数据目录全局共享：开发版与正式版、ZCode 与反重力 / GPT 默认共享同一个 ~/.e2e-suite。
// 只有显式设置 E2E_SUITE_HOME 环境变量时才覆盖（用于测试隔离或高级自定义）。
export function resolveEffectiveDataHome() {
  if (process.env.E2E_SUITE_HOME) return process.env.E2E_SUITE_HOME
  return path.join(os.homedir(), '.e2e-suite')
}
