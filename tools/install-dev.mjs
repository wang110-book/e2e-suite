#!/usr/bin/env node
// install-dev.mjs — 开发版轨道安装脚本（代码包独立目录、数据与正式版共享 ~/.e2e-suite）
//
// 设计原则（与正式版严格区分，避免「版本缝合」与「数据分叉」）：
// 1. ZCode：在固定开发市场目录（默认 ~/.e2e-suite-dev/market）生成独立市场清单（name: e2e-suite-dev，插件名 e2e-suite-dev），
//    通过官方 zcode CLI `plugins marketplace add` + `plugins install` 安装到官方版本缓存目录
//    （.../cache/e2e-suite-dev/e2e-suite-dev/<version>/），绝不手工往正式版目录拷文件。
// 2. Antigravity：安装到 ~/.gemini/config/plugins/e2e-suite-dev（name == 目录名 == config.json 键），
//    不带 installedFrom，不被反重力远程插件同步覆盖。
// 3. 两者插件根都写入 .e2e-suite-channel.json（channel: 'dev', devSourceDir: 仓库插件目录），
//    让面板「检查更新」默认走「开发版」精准差异同步（不碰共享数据）。
//
// 用法：node tools/install-dev.mjs [--antigravity-only | --zcode-only]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PKG = path.join(REPO, 'e2e-suite')
const DEV_ROOT = process.env.E2E_DEV_TRACK_HOME || path.join(os.homedir(), '.e2e-suite-dev')
const DEV_MARKET_DIR = path.join(DEV_ROOT, 'market')
const DEV_PLUGIN_NAME = 'e2e-suite-dev'
const DEV_MARKET_NAME = 'e2e-suite-dev'
const ZCODE_CLI = process.env.ZCODE_CLI || 'D:/ZCoding/ZCode/resources/glm/zcode.cjs'
const DEV_DATA_HOME = process.env.E2E_SUITE_HOME || path.join(os.homedir(), '.e2e-suite')

const onlyZcode = process.argv.includes('--zcode-only')
const onlyAg = process.argv.includes('--antigravity-only')

function copyDirClean(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules' || e.name === '.e2e-suite-channel.json' || e.name === '.e2e-suite-installed-manifest.json') continue
    const s = path.join(src, e.name), d = path.join(dst, e.name)
    if (e.isDirectory()) copyDirClean(s, d)
    else if (e.isFile()) fs.copyFileSync(s, d)
  }
}

function writeChannelMarker(dir) {
  fs.writeFileSync(path.join(dir, '.e2e-suite-channel.json'), JSON.stringify({
    channel: 'dev',
    devSourceDir: PKG,
  }, null, 2) + '\n')
  // 移除市场内插件副本里指向开发版的旧 marker 之外的多余文件不做处理（copyDirClean 已排除 marker）
}

function runZcode(args) {
  return execFileSync(process.execPath, [ZCODE_CLI, ...args], { encoding: 'utf8', windowsHide: true, timeout: 120000 })
}

// ── 1. 准备开发版市场目录（独立命名插件名 e2e-suite-dev，避免与正式版 e2e-suite 在列表里混淆，但数据共享） ──
// 注意：保持插件内部 mcp key（test-gate / e2e-suite）与 hooks 配置原样，确保行为和正式版一致。
if (!onlyAg) {
  fs.mkdirSync(DEV_ROOT, { recursive: true })
  fs.writeFileSync(path.join(DEV_ROOT, 'source-repo.json'), JSON.stringify({ devSourceDir: PKG, updatedAt: new Date().toISOString() }, null, 2) + '\n')
  fs.rmSync(DEV_MARKET_DIR, { recursive: true, force: true })
  const pkgDst = path.join(DEV_MARKET_DIR, DEV_PLUGIN_NAME)
  copyDirClean(PKG, pkgDst)
  // 开发版清单名设为 e2e-suite-dev（避免同一宿主内两个同名 e2e-suite 插件互抢开关）
  for (const rel of ['.zcode-plugin/plugin.json']) {
    const f = path.join(pkgDst, rel)
    const j = JSON.parse(fs.readFileSync(f, 'utf8'))
    j.name = DEV_PLUGIN_NAME
    fs.writeFileSync(f, JSON.stringify(j, null, 2) + '\n')
  }
  writeChannelMarker(pkgDst)
  const version = JSON.parse(fs.readFileSync(path.join(pkgDst, '.zcode-plugin/plugin.json'), 'utf8')).version
  fs.writeFileSync(path.join(DEV_MARKET_DIR, 'marketplace.json'), JSON.stringify({
    name: DEV_MARKET_NAME,
    description: 'e2e-suite local development track (independent package, shared ~/.e2e-suite data)',
    plugins: [{ name: DEV_PLUGIN_NAME, source: `./${DEV_PLUGIN_NAME}`, version }],
  }, null, 2) + '\n')

  // 先卸载旧的开发轨道（若有），通过官方 CLI 安装到独立缓存目录
  try { runZcode(['plugins', 'uninstall', `${DEV_PLUGIN_NAME}@${DEV_MARKET_NAME}`, '--force']) } catch {}
  try { runZcode(['plugins', 'marketplace', 'remove', DEV_MARKET_NAME]) } catch {}
  console.log(runZcode(['plugins', 'marketplace', 'add', DEV_MARKET_DIR]).trim())
  console.log(runZcode(['plugins', 'install', `${DEV_PLUGIN_NAME}@${DEV_MARKET_NAME}`]).trim())

  // 找到官方安装后的缓存目录，写入 channel 标记（该目录独立，不影响正式版目录）
  const instPath = path.join(os.homedir(), '.zcode/cli/plugins/installed_plugins.json')
  const inst = JSON.parse(fs.readFileSync(instPath, 'utf8'))
  const entry = (inst.plugins || []).find(p => p.id === `${DEV_PLUGIN_NAME}@${DEV_MARKET_NAME}`)
  if (!entry?.installPath) throw Error('未在 installed_plugins.json 找到开发版安装路径')
  writeChannelMarker(entry.installPath)
  // 删除开发版缓存目录里 market 复制带来的占位（若有）
  console.log('ZCode 开发版已安装到官方独立缓存目录:', entry.installPath, '版本:', entry.version)
}

if (!onlyZcode) {
  const agDir = path.join(os.homedir(), '.gemini/config/plugins', DEV_PLUGIN_NAME)
  fs.rmSync(agDir, { recursive: true, force: true })
  copyDirClean(PKG, agDir)
  // Antigravity 要求目录名 == config.json 键 == plugin.json 的 name；根 plugin.json 使用 .antigravity-plugin 模板
  const agTemplate = JSON.parse(fs.readFileSync(path.join(pkgDstOrSrc(), '.antigravity-plugin/plugin.json'), 'utf8'))
  agTemplate.name = DEV_PLUGIN_NAME
  agTemplate.version = JSON.parse(fs.readFileSync(path.join(PKG, '.zcode-plugin/plugin.json'), 'utf8')).version
  fs.writeFileSync(path.join(agDir, 'plugin.json'), JSON.stringify(agTemplate, null, 2) + '\n')
  // 移除仅 ZCode 使用的文件，保持与正常反重力插件目录一致
  for (const rel of ['.zcode-plugin', '.codex-plugin', '.mcp.json', 'hooks/hooks.json']) {
    fs.rmSync(path.join(agDir, rel), { recursive: true, force: true })
  }
  writeChannelMarker(agDir)

  const agCfgPath = path.join(os.homedir(), '.gemini/config/config.json')
  const agCfg = JSON.parse(fs.readFileSync(agCfgPath, 'utf8'))
  agCfg.plugins = agCfg.plugins || {}
  // 不带 installedFrom，反重力远程同步不会覆盖它
  agCfg.plugins[DEV_PLUGIN_NAME] = { enabled: true }
  fs.writeFileSync(agCfgPath, JSON.stringify(agCfg, null, 2) + '\n')
  console.log('Antigravity 开发版已安装到独立目录:', agDir)
}

function pkgDstOrSrc() {
  return PKG
}
