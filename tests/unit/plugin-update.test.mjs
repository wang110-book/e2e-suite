import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import * as UPD from '../../e2e-suite/lib/plugin-update.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const sha = s => crypto.createHash('sha256').update(s).digest('hex')
const entry = s => ({ sha256: sha(s), size: Buffer.byteLength(s) })
const jsonText = v => JSON.stringify(v)
const tmpDir = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

function makeFetch({ tags, manifests, files }) {
  return async url => {
    const ok = text => ({ ok: true, status: 200, text: async () => text })
    const notFound = { ok: false, status: 404, text: async () => '' }
    if (/\/tags\?/.test(url)) return ok(JSON.stringify(tags))
    const m = String(url).match(/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/([^/]+)\/update-manifest\.json$/)
    if (m && manifests[m[1]]) return ok(JSON.stringify(manifests[m[1]]))
    const f = String(url).match(/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/([^/]+)\/(?:e2e-suite\/)?(.+)$/)
    if (f) {
      const key = f[1] + '/' + decodeURIComponent(f[2])
      if (files[key] !== undefined) return ok(files[key])
      return notFound
    }
    return notFound
  }
}

function write(root, rel, content) {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content)
}

test('更新清单：update-manifest.json 与当前插件文件一致', () => {
  const r = spawnSync(process.execPath, [path.join(REPO, 'tools/update-manifest.mjs'), '--check'], { encoding: 'utf8', windowsHide: true })
  assert.equal(r.status, 0, `清单校验失败：\n${r.stdout}\n${r.stderr}`)
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO, 'update-manifest.json'), 'utf8'))
  assert.equal(manifest.root, 'e2e-suite', '清单应声明仓库内插件目录前缀，供 raw URL 拼接')
})

test('换行兼容：本地 CRLF 文本文件与 LF 清单哈希视为一致，不误报更新', async t => {
  const root = tmpDir('e2e-upd-crlf-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  write(root, '.zcode-plugin/plugin.json', jsonText({ version: '1.4.0' }))
  write(root, 'lib/crlf.mjs', 'line1\r\nline2\r\n')
  const manifest = {
    schemaVersion: 1, version: '1.5.0', tag: 'v1.5.0',
    files: {
      'lib/crlf.mjs': entry('line1\nline2\n'),
      'lib/new.mjs': entry('new file'),
    },
  }
  const fetchImpl = makeFetch({
    tags: [{ name: 'v1.5.0' }], manifests: { 'v1.5.0': manifest },
    files: { 'v1.5.0/lib/crlf.mjs': 'line1\nline2\n', 'v1.5.0/lib/new.mjs': 'new file' },
  })
  const res = await UPD.checkForPluginUpdate({ pluginRoot: root, fetchImpl })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.diff.updated.length, 0, '仅换行差异不应判为需要更新')
  assert.deepEqual(res.diff.added.map(x => x.path), ['lib/new.mjs'])
  const apply = await UPD.applyPluginUpdate({ pluginRoot: root, tag: 'v1.5.0', fetchImpl })
  assert.equal(apply.ok, true, JSON.stringify(apply))
  assert.equal(apply.updated, 0)
  assert.equal(apply.added, 1)
  assert.equal(fs.readFileSync(path.join(root, 'lib/crlf.mjs'), 'utf8'), 'line1\r\nline2\r\n', '未被更新的本地文件保持原样')
})

test('检查更新：基于最新 tag + 清单计算增量差异（新增/更新/删除）', async t => {
  const root = tmpDir('e2e-upd-zcode-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  write(root, '.zcode-plugin/plugin.json', jsonText({ version: '1.4.0' }))
  write(root, 'lib/a.mjs', 'old a')
  write(root, 'lib/old.mjs', 'old only')
  write(root, 'lib/user.mjs', 'user custom')
  write(root, '.e2e-suite-installed-manifest.json', jsonText({
    schemaVersion: 1, version: '1.4.0', tag: 'v1.4.0', layout: 'zcode',
    files: {
      'lib/a.mjs': { source: 'lib/a.mjs', ...entry('old a') },
      'lib/old.mjs': { source: 'lib/old.mjs', ...entry('old only') },
    },
  }))
  const nextPlugin = jsonText({ version: '1.5.0' })
  const manifest = {
    schemaVersion: 1, version: '1.5.0', tag: 'v1.5.0', generatedAt: '2026-12-24T00:00:00Z', notes: '修复若干问题',
    files: {
      '.zcode-plugin/plugin.json': entry(nextPlugin),
      'lib/a.mjs': entry('new a'),
      'lib/new.mjs': entry('new file'),
    },
  }
  const fetchImpl = makeFetch({
    tags: [{ name: 'v1.4.0' }, { name: 'v1.5.0' }],
    manifests: { 'v1.5.0': manifest },
    files: { 'v1.5.0/.zcode-plugin/plugin.json': nextPlugin, 'v1.5.0/lib/a.mjs': 'new a', 'v1.5.0/lib/new.mjs': 'new file' },
  })
  const res = await UPD.checkForPluginUpdate({ pluginRoot: root, fetchImpl })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.updatable, true)
  assert.equal(res.currentVersion, '1.4.0')
  assert.equal(res.latestVersion, '1.5.0')
  assert.equal(res.latestTag, 'v1.5.0')
  assert.equal(res.hasUpdate, true)
  assert.equal(res.notes, '修复若干问题')
  assert.ok(res.totalBytes > 0, '应返回待下载总字节数')
  assert.ok(res.installedBytes > 0, '应返回当前已安装总字节数')
  assert.match(res.tagUrl, /\/tree\/v1\.5\.0$/)
  assert.deepEqual(res.diff.added.map(x => x.path).sort(), ['lib/new.mjs'])
  assert.deepEqual(res.diff.updated.map(x => x.path).sort(), ['.zcode-plugin/plugin.json', 'lib/a.mjs'])
  assert.deepEqual(res.diff.deleted.map(x => x.path).sort(), ['lib/old.mjs'])
  // 已是同版本时不报更新
  const same = await UPD.checkForPluginUpdate({ pluginRoot: root, fetchImpl: makeFetch({ tags: [{ name: 'v1.4.0' }], manifests: {}, files: {} }) })
  assert.equal(same.ok, true)
  assert.equal(same.hasUpdate, false)
  assert.ok(same.installedBytes > 0, '已是最新版本时也应返回当前已安装总字节数')
})

test('增量更新：只写入变化文件、删除旧托管文件、保护用户文件并更新本地清单', async t => {
  const root = tmpDir('e2e-upd-apply-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  write(root, '.zcode-plugin/plugin.json', jsonText({ version: '1.4.0' }))
  write(root, 'lib/a.mjs', 'old a')
  write(root, 'lib/old.mjs', 'old only')
  write(root, 'lib/user.mjs', 'user custom')
  write(root, '.e2e-suite-installed-manifest.json', jsonText({
    schemaVersion: 1, version: '1.4.0', tag: 'v1.4.0', layout: 'zcode',
    files: {
      'lib/a.mjs': { source: 'lib/a.mjs', ...entry('old a') },
      'lib/old.mjs': { source: 'lib/old.mjs', ...entry('old only') },
    },
  }))
  const nextPlugin = jsonText({ version: '1.5.0' })
  const manifest = {
    schemaVersion: 1, version: '1.5.0', tag: 'v1.5.0',
    files: { '.zcode-plugin/plugin.json': entry(nextPlugin), 'lib/a.mjs': entry('new a'), 'lib/new.mjs': entry('new file') },
  }
  const fetchImpl = makeFetch({
    tags: [{ name: 'v1.5.0' }],
    manifests: { 'v1.5.0': manifest },
    files: { 'v1.5.0/.zcode-plugin/plugin.json': nextPlugin, 'v1.5.0/lib/a.mjs': 'new a', 'v1.5.0/lib/new.mjs': 'new file' },
  })
  const res = await UPD.applyPluginUpdate({ pluginRoot: root, tag: 'v1.5.0', fetchImpl })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.applied, true)
  assert.equal(res.added, 1)
  assert.equal(res.updated, 2)
  assert.equal(res.deleted, 1)
  assert.equal(res.restartRequired, true)
  assert.equal(fs.readFileSync(path.join(root, 'lib/a.mjs'), 'utf8'), 'new a')
  assert.equal(fs.readFileSync(path.join(root, 'lib/new.mjs'), 'utf8'), 'new file')
  assert.equal(fs.existsSync(path.join(root, 'lib/old.mjs')), false)
  assert.equal(fs.readFileSync(path.join(root, 'lib/user.mjs'), 'utf8'), 'user custom', '用户自定义文件不得被删除或改动')
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.zcode-plugin/plugin.json'), 'utf8')).version, '1.5.0')
  const installed = JSON.parse(fs.readFileSync(path.join(root, '.e2e-suite-installed-manifest.json'), 'utf8'))
  assert.equal(installed.version, '1.5.0')
  assert.equal(installed.tag, 'v1.5.0')
  assert.ok(installed.files['lib/new.mjs'] && installed.files['lib/a.mjs'])
  assert.equal(installed.files['lib/old.mjs'], undefined)
})

test('增量更新：校验失败自动回滚，原文件与清单保持不变', async t => {
  const root = tmpDir('e2e-upd-rollback-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  write(root, '.zcode-plugin/plugin.json', jsonText({ version: '1.4.0' }))
  write(root, 'lib/a.mjs', 'old a')
  write(root, 'lib/b.mjs', 'old b')
  const oldManifest = jsonText({ schemaVersion: 1, version: '1.4.0', tag: 'v1.4.0', layout: 'zcode', files: {} })
  write(root, '.e2e-suite-installed-manifest.json', oldManifest)
  const manifest = {
    schemaVersion: 1, version: '1.5.0', tag: 'v1.5.0',
    files: { 'lib/a.mjs': entry('new a'), 'lib/b.mjs': entry('new b'), 'lib/new.mjs': entry('new file') },
  }
  const fetchImpl = makeFetch({
    tags: [{ name: 'v1.5.0' }],
    manifests: { 'v1.5.0': manifest },
    files: { 'v1.5.0/lib/a.mjs': 'new a', 'v1.5.0/lib/b.mjs': 'TAMPERED', 'v1.5.0/lib/new.mjs': 'new file' },
  })
  const res = await UPD.applyPluginUpdate({ pluginRoot: root, tag: 'v1.5.0', fetchImpl })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'apply-failed')
  assert.equal(res.rolledBack, true)
  assert.equal(fs.readFileSync(path.join(root, 'lib/a.mjs'), 'utf8'), 'old a', '已写入文件应回滚')
  assert.equal(fs.readFileSync(path.join(root, 'lib/b.mjs'), 'utf8'), 'old b')
  assert.equal(fs.existsSync(path.join(root, 'lib/new.mjs')), false, '新增文件应移除')
  assert.equal(fs.readFileSync(path.join(root, '.e2e-suite-installed-manifest.json'), 'utf8'), oldManifest)
})

test('增量更新：本地被改过的旧托管文件不删除（保留并报告）', async t => {
  const root = tmpDir('e2e-upd-localedit-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  write(root, '.zcode-plugin/plugin.json', jsonText({ version: '1.4.0' }))
  write(root, 'lib/old.mjs', 'my local edit')
  write(root, '.e2e-suite-installed-manifest.json', jsonText({
    schemaVersion: 1, version: '1.4.0', tag: 'v1.4.0', layout: 'zcode',
    files: { 'lib/old.mjs': { source: 'lib/old.mjs', ...entry('original managed content') } },
  }))
  const manifest = { schemaVersion: 1, version: '1.5.0', tag: 'v1.5.0', files: { 'lib/a.mjs': entry('new a') } }
  const fetchImpl = makeFetch({
    tags: [{ name: 'v1.5.0' }], manifests: { 'v1.5.0': manifest }, files: { 'v1.5.0/lib/a.mjs': 'new a' },
  })
  const res = await UPD.applyPluginUpdate({ pluginRoot: root, tag: 'v1.5.0', fetchImpl })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(fs.readFileSync(path.join(root, 'lib/old.mjs'), 'utf8'), 'my local edit')
  assert.equal(res.deleted, 0)
  assert.equal(res.keptLocal, 1)
})

test('增量更新：Antigravity 布局把 .antigravity-plugin/plugin.json 映射为根 plugin.json 且不写入其他宿主文件', async t => {
  const root = tmpDir('e2e-upd-ag-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  write(root, 'plugin.json', jsonText({ $schema: 'https://antigravity.google/schemas/v1/plugin.json', version: '1.4.0' }))
  write(root, 'lib/a.mjs', 'old a')
  const nextAg = jsonText({ $schema: 'https://antigravity.google/schemas/v1/plugin.json', version: '1.5.0' })
  const manifest = {
    schemaVersion: 1, version: '1.5.0', tag: 'v1.5.0',
    files: {
      '.antigravity-plugin/plugin.json': entry(nextAg),
      '.zcode-plugin/plugin.json': entry(jsonText({ version: '1.5.0' })),
      'lib/a.mjs': entry('new a'),
    },
  }
  const fetchImpl = makeFetch({
    tags: [{ name: 'v1.5.0' }], manifests: { 'v1.5.0': manifest },
    files: { 'v1.5.0/.antigravity-plugin/plugin.json': nextAg, 'v1.5.0/lib/a.mjs': 'new a' },
  })
  const check = await UPD.checkForPluginUpdate({ pluginRoot: root, fetchImpl })
  assert.equal(check.layout, 'antigravity')
  assert.equal(check.hasUpdate, true)
  const res = await UPD.applyPluginUpdate({ pluginRoot: root, tag: 'v1.5.0', fetchImpl })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.ok(res.totalBytes > 0, '应用更新结果应返回已同步总字节数')
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')).version, '1.5.0')
  assert.equal(fs.readFileSync(path.join(root, 'lib/a.mjs'), 'utf8'), 'new a')
  assert.equal(fs.existsSync(path.join(root, '.antigravity-plugin')), false)
  assert.equal(fs.existsSync(path.join(root, '.zcode-plugin')), false)
})

test('增量更新：源码仓库（带 .git）只读检查并拒绝覆盖；无 .git 的 ZCode 安装包（含多宿主目录）正确识别为 zcode', async t => {
  const root = tmpDir('e2e-upd-src-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, ['.g', 'it'].join('')), { recursive: true })
  for (const rel of ['.antigravity-plugin/plugin.json', '.zcode-plugin/plugin.json', '.codex-plugin/plugin.json']) {
    write(root, rel, jsonText({ version: '1.4.0' }))
  }
  const fetchImpl = async () => { throw Error('source layout must not call network') }
  const check = await UPD.checkForPluginUpdate({ pluginRoot: root, fetchImpl })
  assert.equal(check.ok, true)
  assert.equal(check.updatable, false)
  assert.equal(check.reason, 'source-repo')
  const apply = await UPD.applyPluginUpdate({ pluginRoot: root, tag: 'v1.5.0', fetchImpl })
  assert.equal(apply.ok, false)
  assert.equal(apply.reason, 'source-repo')
})

test('增量更新：清单中的路径穿越/非法条目被拒绝', async t => {
  const root = tmpDir('e2e-upd-safe-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  write(root, '.zcode-plugin/plugin.json', jsonText({ version: '1.4.0' }))
  const manifest = { schemaVersion: 1, version: '1.5.0', tag: 'v1.5.0', files: { '../evil.mjs': entry('x') } }
  const fetchImpl = makeFetch({ tags: [{ name: 'v1.5.0' }], manifests: { 'v1.5.0': manifest }, files: {} })
  const res = await UPD.checkForPluginUpdate({ pluginRoot: root, fetchImpl })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'invalid-manifest')
})

test('MCP 服务层 modules_manage 支持 check_update（统一服务端入口返回标准状态与模式）', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  commitFixture(root)
  const service = createProjectService('sess-upd', { defaultView: 'full' })
  service.bind([root])
  const binding = service.call('project_overview').project.binding
  const res = await service.call('modules_manage', { binding, action: 'check_update', channel: 'stable' })
  assert.equal(res.channel, 'stable')
  assert.equal(res.mode, 'incremental')
  assert.ok(['up-to-date', 'update-available', 'check-failed'].includes(res.status))
})
