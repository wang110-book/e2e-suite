import { completeDevSource } from '../harness/dev-source.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as UPD from '../../e2e-suite/lib/plugin-update.mjs'

const tmpDir = p => fs.mkdtempSync(path.join(os.tmpdir(), p))

test('开发版差异同步保留轨道身份 plugin.json 的 name，且仅 name 不同时不误报差异', async t => {
  const src = tmpDir('e2e-id-src-')
  const zcodeInst = tmpDir('e2e-id-zc-')
  const agInst = tmpDir('e2e-id-ag-')
  t.after(() => { for (const d of [src, zcodeInst, agInst]) fs.rmSync(d, { recursive: true, force: true }) })

  // 源：仓库结构，清单 name = e2e-suite，版本 1.4.5
  fs.mkdirSync(path.join(src, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(src, 'lib/a.mjs'), 'export const v = 2\n')
  fs.mkdirSync(path.join(src, '.zcode-plugin'), { recursive: true })
  fs.writeFileSync(path.join(src, '.zcode-plugin/plugin.json'), JSON.stringify({ name: 'e2e-suite', version: '1.4.6' }, null, 2) + '\n')
  fs.mkdirSync(path.join(src, '.antigravity-plugin'), { recursive: true })
  fs.writeFileSync(path.join(src, '.antigravity-plugin/plugin.json'), JSON.stringify({ name: 'e2e-suite', version: '1.4.6' }, null, 2) + '\n')

  completeDevSource(src)
  // 1) ZCode 开发版：清单 name 已改为 e2e-suite-dev，版本还是 1.4.5（需要同步版本号但不能改回 name）
  fs.mkdirSync(path.join(zcodeInst, '.zcode-plugin'), { recursive: true })
  fs.writeFileSync(path.join(zcodeInst, '.zcode-plugin/plugin.json'), JSON.stringify({ name: 'e2e-suite-dev', version: '1.4.5' }, null, 2) + '\n')

  const chkZ = await UPD.checkChannelUpdate({ pluginRoot: zcodeInst, channel: 'dev', devSourceDir: src })
  assert.equal(chkZ.ok, true)
  assert.ok(chkZ.diff.updated.some(x => x.path === '.zcode-plugin/plugin.json'), '版本号变化仍应被识别为需要同步')

  const apZ = await UPD.applyChannelUpdate({ pluginRoot: zcodeInst, channel: 'dev', devSourceDir: src })
  assert.equal(apZ.ok, true, JSON.stringify(apZ))
  const zManifestAfter = JSON.parse(fs.readFileSync(path.join(zcodeInst, '.zcode-plugin/plugin.json'), 'utf8'))
  assert.equal(zManifestAfter.name, 'e2e-suite-dev', 'ZCode 开发版轨道名不能被覆盖回 e2e-suite')
  assert.equal(zManifestAfter.version, '1.4.6', '版本号应正常同步')

  // 再查一次：已同步完成，不应再误报 plugin.json 差异
  const chkZ2 = await UPD.checkChannelUpdate({ pluginRoot: zcodeInst, channel: 'dev', devSourceDir: src })
  assert.equal(chkZ2.hasUpdate, false, '仅 name 不同属于开发版预期身份差异，不应误报更新: ' + JSON.stringify(chkZ2.diff))

  // 2) 反重力开发版：根 plugin.json 由 .antigravity-plugin/plugin.json 映射并改名
  fs.mkdirSync(path.join(agInst, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(agInst, 'lib/a.mjs'), 'export const v = 2\n')
  fs.writeFileSync(path.join(agInst, 'plugin.json'), JSON.stringify({ name: 'e2e-suite-dev', version: '1.4.6' }, null, 2) + '\n')
  fs.writeFileSync(path.join(agInst, '.e2e-suite-channel.json'), JSON.stringify({ channel: 'dev', devSourceDir: src }))

  completeDevSource(agInst)
  const chkAg = await UPD.checkChannelUpdate({ pluginRoot: agInst, channel: 'dev', devSourceDir: src })
  assert.equal(chkAg.layout, 'antigravity')
  assert.equal(chkAg.hasUpdate, false, '反重力开发版根 plugin.json 仅 name 不同不应误报更新: ' + JSON.stringify(chkAg.diff))

  // 修改源代码后执行同步，反重力根 plugin.json 仍保留本地 name
  fs.writeFileSync(path.join(src, 'lib/a.mjs'), 'export const v = 3\n')
  const apAg = await UPD.applyChannelUpdate({ pluginRoot: agInst, channel: 'dev', devSourceDir: src })
  assert.equal(apAg.ok, true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(agInst, 'plugin.json'), 'utf8')).name, 'e2e-suite-dev')
  assert.equal(fs.readFileSync(path.join(agInst, 'lib/a.mjs'), 'utf8'), 'export const v = 3\n')
})
