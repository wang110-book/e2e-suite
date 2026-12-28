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
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PKG = path.join(REPO, 'e2e-suite')
const DEV_ROOT = process.env.E2E_DEV_TRACK_HOME || path.join(os.homedir(), '.e2e-suite-dev')
const DEV_MARKET_DIR = path.join(DEV_ROOT, 'market')
const DEV_PLUGIN_NAME = 'e2e-suite-dev'
const DEV_MARKET_NAME = 'e2e-suite-dev'
const INSTALLED_MANIFEST = '.e2e-suite-installed-manifest.json'
const BINARY_EXT = /\.(?:png|jpe?g|gif|ico|dll|exe|zip|gz|woff2?|ttf|eot|pdf|docx|xlsx|pptx|webp|avif|bmp|wasm|node|sqlite|db|mp4|mp3|tar|7z|pyc)$/i
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function resolveZcodeCli() {
  if (process.env.ZCODE_CLI && fs.existsSync(process.env.ZCODE_CLI)) return process.env.ZCODE_CLI
  const fallback = 'D:/ZCoding/ZCode/resources/glm/zcode.cjs'
  if (fs.existsSync(fallback)) return fallback
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['zcode'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (out) return out.split(/\r?\n/)[0].trim()
  } catch {}
  return null
}
const ZCODE_CLI = resolveZcodeCli()

const onlyZcode = process.argv.includes('--zcode-only')
const onlyAg = process.argv.includes('--antigravity-only')
const skipManifest = process.argv.includes('--skip-manifest')

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex') }
function normalizedContent(buf, rel) {
  if (BINARY_EXT.test(rel) || buf.includes(0)) return buf
  try { return Buffer.from(UTF8_DECODER.decode(buf).replace(/\r\n/g, '\n'), 'utf8') }
  catch { return buf }
}

function writeInitialInstalledManifest(dir, layout, version) {
  const allowedTop = new Set(['lib', 'mcp', 'hooks', 'assets', 'skills', 'catalog', '.zcode-plugin', '.antigravity-plugin', '.codex-plugin'])
  const files = {}
  function walk(cur) {
    for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === 'node_modules') continue
      const full = path.join(cur, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile()) {
        const rel = path.relative(dir, full).replaceAll('\\', '/')
        if (rel === '.e2e-suite-channel.json' || rel === INSTALLED_MANIFEST) continue
        const top = rel.split('/')[0]
        if (!allowedTop.has(top) && !['plugin.json', 'hooks.json', '.mcp.json', 'mcp_config.json'].includes(rel)) continue
        const buf = normalizedContent(fs.readFileSync(full), rel)
        files[rel] = { source: rel === 'plugin.json' ? '.antigravity-plugin/plugin.json' : rel, sha256: sha256(buf), size: buf.length }
      }
    }
  }
  walk(dir)
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)))
  fs.writeFileSync(path.join(dir, INSTALLED_MANIFEST), JSON.stringify({
    schemaVersion: 1, version, tag: 'dev-initial', channel: 'dev', layout, updatedAt: new Date().toISOString(), files: sorted,
  }, null, 2) + '\n')
}

function copyDirClean(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules' || e.name === '.e2e-suite-channel.json' || e.name === INSTALLED_MANIFEST) continue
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
}

function runZcode(args) {
  if (!ZCODE_CLI) throw Error('未找到 zcode CLI（可设置环境变量 ZCODE_CLI 指向 zcode.cjs）')
  const isNodeScript = /\.[cm]?js$/i.test(ZCODE_CLI)
  return isNodeScript
    ? execFileSync(process.execPath, [ZCODE_CLI, ...args], { encoding: 'utf8', windowsHide: true, timeout: 120000 })
    : execFileSync(ZCODE_CLI, args, { encoding: 'utf8', windowsHide: true, timeout: 120000 })
}

// 无论安装哪个宿主，都先写入本机开发市场源仓库注册表，避免 --antigravity-only 后开发版更新报 not-installed。
fs.mkdirSync(DEV_ROOT, { recursive: true })
fs.writeFileSync(path.join(DEV_ROOT, 'source-repo.json'), JSON.stringify({ devSourceDir: PKG, updatedAt: new Date().toISOString() }, null, 2) + '\n')

// 同步前自动刷新 update-manifest.json，避免本地开发改完忘记刷清单导致单测报红
const manifestScript = path.join(REPO, 'tools', 'update-manifest.mjs')
if (!skipManifest && fs.existsSync(manifestScript)) {
  execFileSync(process.execPath, [manifestScript], { cwd: REPO, encoding: 'utf8', windowsHide: true, stdio: 'inherit' })
}

// ── 1. 准备开发版市场目录（独立命名插件名 e2e-suite-dev，避免与正式版 e2e-suite 在列表里混淆，但数据共享） ──
// 注意：保持插件内部 mcp key（test-gate / e2e-suite）与 hooks 配置原样，确保行为和正式版一致。
if (!onlyAg) {
  if (!ZCODE_CLI) {
    if (onlyZcode) throw Error('未找到 zcode CLI，请设置环境变量 ZCODE_CLI 后重试')
    console.log('SKIP  ZCode 开发版（未检测到 zcode CLI，可设置 ZCODE_CLI 环境变量后单独运行 --zcode-only）')
  } else {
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

    // 找到官方安装后的缓存目录，写入 channel 标记与初始已安装清单（该目录独立，不影响正式版目录）
    const instPath = path.join(os.homedir(), '.zcode/cli/plugins/installed_plugins.json')
    const inst = JSON.parse(fs.readFileSync(instPath, 'utf8'))
    const entry = (inst.plugins || []).find(p => p.id === `${DEV_PLUGIN_NAME}@${DEV_MARKET_NAME}`)
    if (!entry?.installPath) throw Error('未在 installed_plugins.json 找到开发版安装路径')
    writeChannelMarker(entry.installPath)
    writeInitialInstalledManifest(entry.installPath, 'zcode', version)
    console.log('ZCode 开发版已安装到官方独立缓存目录:', entry.installPath, '版本:', entry.version)
  }
}

if (!onlyZcode) {
  const agBase = process.env.ANTIGRAVITY_PLUGIN_DIR
    ? path.resolve(process.env.ANTIGRAVITY_PLUGIN_DIR)
    : path.join(os.homedir(), '.gemini/config/plugins')
  const agDir = path.join(agBase, DEV_PLUGIN_NAME)
  let inPlace = false
  if (fs.existsSync(agDir)) {
    try { fs.rmSync(agDir, { recursive: true, force: true }) }
    catch (e) {
      if (e.code === 'EPERM' || e.code === 'EBUSY') {
        inPlace = true
        console.log('INFO  目录正被宿主占用，改为原地增量覆盖同步:', agDir)
      } else {
        throw e
      }
    }
  }
  copyDirClean(PKG, agDir)
  // Antigravity 要求目录名 == config.json 键 == plugin.json 的 name；根 plugin.json 使用 .antigravity-plugin 模板
  const agTemplate = JSON.parse(fs.readFileSync(path.join(PKG, '.antigravity-plugin/plugin.json'), 'utf8'))
  const version = JSON.parse(fs.readFileSync(path.join(PKG, '.zcode-plugin/plugin.json'), 'utf8')).version
  agTemplate.name = DEV_PLUGIN_NAME
  agTemplate.displayName = '测试门禁（开发版）'
  agTemplate.version = version
  fs.writeFileSync(path.join(agDir, 'plugin.json'), JSON.stringify(agTemplate, null, 2) + '\n')
  // 移除仅 ZCode 使用的文件，保持与正常反重力插件目录一致
  for (const rel of ['.zcode-plugin', '.codex-plugin', '.mcp.json', 'hooks/hooks.json']) {
    try { fs.rmSync(path.join(agDir, rel), { recursive: true, force: true }) } catch {}
  }
  writeChannelMarker(agDir)
  writeInitialInstalledManifest(agDir, 'antigravity', version)
  if (inPlace) console.log('INFO  原地同步完成，请重启 Antigravity 以加载新版后端进程。')

  const agCfgPath = path.join(path.dirname(agBase), 'config.json')
  let agCfg = {}
  try { agCfg = JSON.parse(fs.readFileSync(agCfgPath, 'utf8')) }
  catch (e) { if (e.code !== 'ENOENT') throw e }
  agCfg.plugins = agCfg.plugins || {}
  // 不带 installedFrom，反重力远程同步不会覆盖它
  agCfg.plugins[DEV_PLUGIN_NAME] = { enabled: true }
  fs.mkdirSync(path.dirname(agCfgPath), { recursive: true })
  fs.writeFileSync(agCfgPath, JSON.stringify(agCfg, null, 2) + '\n')
  console.log('Antigravity 开发版已安装到独立目录:', agDir)
}
