#!/usr/bin/env node
// update-manifest.mjs — 生成/校验 update-manifest.json（面板增量更新清单）
//
// 清单列出 e2e-suite/ 插件目录下所有托管文件的相对路径、sha256 与大小；
// 面板「检查更新」按 tag 读取本清单并只传输/写入变化的文件。
//
// 用法：
//   node tools/update-manifest.mjs          # 生成/刷新 update-manifest.json
//   node tools/update-manifest.mjs --check  # 校验清单与当前文件/版本一致（CI 用）
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN = path.join(REPO, 'e2e-suite')
const OUT = path.join(REPO, 'update-manifest.json')
const CHECK = process.argv.includes('--check')
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })
const EXCLUDED_BASENAMES = new Set(['.DS_Store', '.e2e-suite-channel.json', '.e2e-suite-installed-manifest.json'])

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

const BINARY_EXT = /\.(?:png|jpe?g|gif|ico|dll|exe|zip|gz|woff2?|ttf|eot|pdf|docx|xlsx|pptx|webp|avif|bmp|wasm|node|sqlite|db|mp4|mp3|tar|7z|pyc)$/i
// 与 .gitattributes (`* text=auto eol=lf`) 对齐：文本文件统一按 LF 计算哈希/大小，
// 避免 Windows 工作区 CRLF 与 CI 检出 LF 产生清单漂移；二进制文件保持原字节。
function normalizedContent(buf, rel) {
  if (BINARY_EXT.test(rel) || buf.includes(0)) return buf
  try {
    return Buffer.from(UTF8_DECODER.decode(buf).replace(/\r\n/g, '\n'), 'utf8')
  } catch {
    return buf
  }
}

function collectFiles() {
  const acc = {}
  try {
    const tracked = execFileSync('git', ['ls-files', 'e2e-suite'], { cwd: REPO, encoding: 'utf8', windowsHide: true })
      .split(/\r?\n/).filter(Boolean)
    if (tracked.length) {
      for (const repoRel of tracked) {
        const base = path.basename(repoRel)
        if (EXCLUDED_BASENAMES.has(base)) continue
        const full = path.join(REPO, ...repoRel.split('/'))
        if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue
        const rel = path.relative(PLUGIN, full).replaceAll('\\', '/')
        const data = normalizedContent(fs.readFileSync(full), rel)
        acc[rel] = { sha256: sha256(data), size: data.length }
      }
      return acc
    }
  } catch {}
  function walk(dir, base) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git' || EXCLUDED_BASENAMES.has(e.name)) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full, base)
      else if (e.isFile()) {
        const rel = path.relative(base, full).replaceAll('\\', '/')
        const data = normalizedContent(fs.readFileSync(full), rel)
        acc[rel] = { sha256: sha256(data), size: data.length }
      }
    }
  }
  walk(PLUGIN, PLUGIN)
  return acc
}

function releaseNotes(version) {
  let text = ''
  try { text = fs.readFileSync(path.join(REPO, 'CHANGELOG.md'), 'utf8') } catch { return '' }
  const lines = text.split(/\r?\n/)
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let start = lines.findIndex(l => new RegExp(`^##\\s+v?${esc}(?:\\s|$)`).test(l))
  if (start < 0) start = lines.findIndex(l => /^##\s+未发布/.test(l))
  if (start < 0) return ''
  const out = []
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) break
    out.push(lines[i])
  }
  return out.join('\n').trim().slice(0, 2000)
}

function buildManifest() {
  const version = JSON.parse(fs.readFileSync(path.join(PLUGIN, '.zcode-plugin/plugin.json'), 'utf8')).version
  const files = collectFiles()
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)))
  return {
    schemaVersion: 1,
    root: 'e2e-suite',
    version,
    tag: `v${version}`,
    generatedAt: new Date().toISOString(),
    notes: releaseNotes(version),
    files: sorted,
  }
}

if (CHECK) {
  let existing
  try { existing = JSON.parse(fs.readFileSync(OUT, 'utf8')) } catch (e) {
    console.log(`✖ 无法读取 update-manifest.json：${e.message}`)
    process.exit(1)
  }
  const current = buildManifest()
  let ok = true
  if (existing.schemaVersion !== 1) { console.log('✖ 清单 schemaVersion 非 1'); ok = false }
  if (existing.version !== current.version) { console.log(`✖ 清单版本 ${existing.version} ≠ 当前版本 ${current.version}`); ok = false }
  if (existing.root !== current.root) { console.log(`✖ 清单 root ${existing.root} ≠ ${current.root}`); ok = false }
  if (existing.tag !== current.tag) { console.log(`✖ 清单 tag ${existing.tag} ≠ ${current.tag}`); ok = false }
  if ((existing.notes || '') !== (current.notes || '')) { console.log('✖ 清单 notes 与 CHANGELOG.md 不一致，请重新生成'); ok = false }
  const oldFiles = existing.files || {}
  const newKeys = Object.keys(current.files).sort()
  const added = newKeys.filter(k => !oldFiles[k])
  const removed = Object.keys(oldFiles).sort().filter(k => !current.files[k])
  const changed = newKeys.filter(k => oldFiles[k] && (oldFiles[k].sha256 !== current.files[k].sha256 || oldFiles[k].size !== current.files[k].size))
  if (added.length || removed.length || changed.length) {
    ok = false
    console.log(`✖ update-manifest.json 已过期：新增 ${added.length}，变更 ${changed.length}，移除 ${removed.length}`)
    for (const k of [...added.slice(0, 5).map(x => '+ ' + x), ...changed.slice(0, 5).map(x => '~ ' + x), ...removed.slice(0, 5).map(x => '- ' + x)]) console.log('  ' + k)
    console.log('  运行 node tools/update-manifest.mjs 重新生成。')
  }
  if (ok) console.log(`✔ update-manifest.json 与当前代码一致（${newKeys.length} 个文件，v${current.version}）`)
  process.exit(ok ? 0 : 1)
}

const manifest = buildManifest()
fs.writeFileSync(OUT, JSON.stringify(manifest, null, 2) + '\n')
console.log(`✔ 已生成 update-manifest.json：${Object.keys(manifest.files).length} 个文件，v${manifest.version}`)
