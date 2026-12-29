import os from 'node:os'
import path from 'node:path'

export const CHANNEL_MARKER = '.e2e-suite-channel.json'

export function readChannelMarker() {
  return { channel: 'stable' }
}

export function getCurrentChannel() {
  return 'stable'
}

// 数据目录全局共享：ZCode、Antigravity 与 ChatGPT 默认共享 ~/.e2e-suite。
// 仅在显式设置 E2E_SUITE_HOME 环境变量时覆盖（用于测试隔离或自定义）。
export function resolveEffectiveDataHome() {
  if (process.env.E2E_SUITE_HOME) return process.env.E2E_SUITE_HOME
  return path.join(os.homedir(), '.e2e-suite')
}
