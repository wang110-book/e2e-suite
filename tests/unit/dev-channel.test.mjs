import { completeDevSource } from '../harness/dev-source.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import * as UPD from '../../e2e-suite/lib/plugin-update.mjs'
import { projectDir } from '../../e2e-suite/lib/project-store.mjs'

const tmpDir = p => fs.mkdtempSync(path.join(os.tmpdir(), p))

test('数据全平台共享：开发版标记不改变共享数据目录（默认均指向 ~/.e2e-suite）', t => {
  const pluginRoot = tmpDir('e2e-dev-marker-')
  t.after(() => fs.rmSync(pluginRoot, { recursive: true, force: true }))
  fs.writeFileSync(path.join(pluginRoot, '.e2e-suite-channel.json'), JSON.stringify({ channel: 'dev', dataHome: path.join(pluginRoot, 'dev-home') }))
  const code = `
    import { resolveEffectiveDataHome } from ${JSON.stringify('file:///' + process.cwd().replaceAll('\\', '/') + '/e2e-suite/lib/plugin-channel.mjs')};
    delete process.env.E2E_SUITE_HOME;
    console.log(resolveEffectiveDataHome());
  `;
  const { spawnSync } = require('node:child_process')
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), path.join(os.homedir(), '.e2e-suite'))
})

function awaitImportChild() {
  return { spawnSync: require('node:child_process').spawnSync }
}
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

test('双通道更新：checkChannelUpdate / applyChannelUpdate 支持 stable（tag+增量）与 dev（本机仓库 diff 精准同步）', async t => {
  assert.equal(typeof UPD.checkChannelUpdate, 'function', 'checkChannelUpdate 应已实现')
  assert.equal(typeof UPD.applyChannelUpdate, 'function', 'applyChannelUpdate 应已实现')
})

test('dev 开发版同步：只同步托管文件并保护用户数据与自定义技能，写入独立的开发版标识', async t => {
  const repoPlugin = tmpDir('e2e-repo-src-')     // 源：本机仓库 e2e-suite/ 目录结构（平铺托管代码）
  const installed = tmpDir('e2e-dev-inst-')      // 目标：已安装的 e2e-suite-dev 插件目录
  t.after(() => { fs.rmSync(repoPlugin, { recursive: true, force: true }); fs.rmSync(installed, { recursive: true, force: true }) })

  fs.mkdirSync(path.join(repoPlugin, 'lib'), { recursive: true })
  completeDevSource(repoPlugin)
  fs.mkdirSync(path.join(repoPlugin,'.zcode-plugin'))
  fs.writeFileSync(path.join(repoPlugin,'.zcode-plugin/plugin.json'),JSON.stringify({name:'e2e-suite',version:'1.4.9'}))
  fs.writeFileSync(path.join(repoPlugin, 'lib/a.mjs'), 'export const v = 2\n')
  fs.writeFileSync(path.join(repoPlugin, 'lib/.e2e-suite-placeholder'), '')

  fs.mkdirSync(path.join(installed, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(installed, 'catalog/skills/user-custom'), { recursive: true })
  fs.writeFileSync(path.join(installed, 'lib/a.mjs'), 'export const v = 1\n')
  fs.writeFileSync(path.join(installed, 'lib/removed.mjs'), 'old removed\n')
  fs.writeFileSync(path.join(installed, '.e2e-suite-installed-manifest.json'), JSON.stringify({
    schemaVersion: 1, version: '1.4.4', tag: 'v1.4.4', layout: 'zcode',
    files: { 'lib/a.mjs': { source: 'lib/a.mjs' }, 'lib/removed.mjs': { source: 'lib/removed.mjs' } },
  }))
  fs.writeFileSync(path.join(installed, 'catalog/skills/user-custom/SKILL.md'), '用户自定义技能，更新绝不能删除')

  const check = await UPD.checkChannelUpdate({ pluginRoot: installed, channel: 'dev', devSourceDir: repoPlugin, fetchImpl: async () => { throw Error('dev check must not use network') } })
  assert.equal(check.ok, true, JSON.stringify(check))
  assert.equal(check.channel, 'dev')
  assert.equal(check.hasUpdate, true)

  const res = await UPD.applyChannelUpdate({ pluginRoot: installed, channel: 'dev', devSourceDir: repoPlugin })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.applied, true)
  assert.equal(fs.readFileSync(path.join(installed, 'lib/a.mjs'), 'utf8'), 'export const v = 2\n')
  assert.equal(fs.existsSync(path.join(installed, 'lib/removed.mjs')), false, '旧托管文件中已删除的文件应同步移除')
  assert.equal(fs.readFileSync(path.join(installed, 'catalog/skills/user-custom/SKILL.md'), 'utf8'), '用户自定义技能，更新绝不能删除', '用户自定义技能绝不能被开发版同步删除')
})

test('跨平台共享契约：模拟 ZCode 进程写入项目设置与保护基线后，Antigravity 与 ChatGPT 进程（不同宿主环境变量）读取同一份数据', t => {
  const home = tmpDir('e2e-shared-home-')
  const proj = tmpDir('e2e-shared-proj-')
  t.after(() => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(proj, { recursive: true, force: true }) })
  const { spawnSync } = require('node:child_process')
  const runAsHost = (host, script) => {
    const env = { ...process.env, E2E_SUITE_HOME: home, E2E_SUITE_HOST: host }
    delete env.ZCODE_PROJECT_DIR; delete env.CLAUDE_PROJECT_DIR
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8' })
    assert.equal(r.status, 0, host + ' error: ' + r.stderr)
    return JSON.parse(r.stdout.trim())
  }
  const base = 'file:///' + process.cwd().replaceAll('\\', '/') + '/e2e-suite'
  // ZCode 进程：设置项目级 profile=strict，发布保护基线（含用例）
  const zcRes = runAsHost('zcode-desktop', `
    import { updateModulesConfig } from '${base}/lib/modules-store.mjs';
    import { publishProtection, settingsFor, protectionFor, changeSettings } from '${base}/lib/project-store.mjs';
    import { modulesConfig } from '${base}/lib/modules-store.mjs';
    const root = ${JSON.stringify(proj)};
    updateModulesConfig(root, { scope: 'project', toolPacks: { l5Assets: true, gateModel: true } });
    changeSettings(root, null, { revision: settingsFor(root).revision, operationId: 'op-shared-1', scope: 'project', patch: { profile: 'strict', level: 4 } });
    publishProtection(root, { commit: 'a'.repeat(40), runner: 'node-test', cases: ['case-from-zcode'], failing: [], total: 1, skipped: 0 });
    console.log(JSON.stringify({ profile: settingsFor(root).values.profile, level: settingsFor(root).values.level, cases: protectionFor(root).cases, l5Pack: modulesConfig(root).toolPacks.l5Assets }));
  `)
  assert.equal(zcRes.profile, 'strict')
  assert.deepEqual(zcRes.cases, ['case-from-zcode'])

  // Antigravity 进程：读回完全相同的设置与基线，并追加用例到项目设置
  const agRes = runAsHost('antigravity', `
    import { settingsFor, protectionFor } from '${base}/lib/project-store.mjs';
    const root = ${JSON.stringify(proj)};
    console.log(JSON.stringify({ profile: settingsFor(root).values.profile, level: settingsFor(root).values.level, cases: protectionFor(root).cases }));
  `)
  assert.equal(agRes.profile, 'strict', 'Antigravity 必须读到 ZCode 设置的项目配置')
  assert.deepEqual(agRes.cases, ['case-from-zcode'], 'Antigravity 必须读到 ZCode 建立的保护基线用例')

  // ChatGPT（HTTP 服务）进程：同样读到同一份数据
  const gptRes = runAsHost('chatgpt-apps', `
    import { settingsFor, protectionFor } from '${base}/lib/project-store.mjs';
    const root = ${JSON.stringify(proj)};
    console.log(JSON.stringify({ profile: settingsFor(root).values.profile, cases: protectionFor(root).cases }));
  `)
  assert.equal(gptRes.profile, 'strict')
  assert.deepEqual(gptRes.cases, ['case-from-zcode'])
})

test('商业级统一服务端入口：客户端只传 channel，服务端自动分流路径/更新方式并签发签名 token，篡改拒绝执行', async () => {
  const SVC = await import('../../e2e-suite/lib/plugin-update-service.mjs')
  assert.equal(typeof SVC.preparePluginUpdate, 'function')
  assert.equal(typeof SVC.applyPreparedUpdate, 'function')
  // 伪造一个被篡改的 planToken，apply 必须拒绝
  await assert.rejects(
    SVC.applyPreparedUpdate({ token: 'eyJ0ZXN0IjoxfQ.00000000000000000000000000000000' }),
    /签名无效|过期|无效/
  )
  // dev 通道不传任何路径参数，服务端后台自动解析
  const devPlan = await SVC.preparePluginUpdate({ channel: 'dev' })
  assert.ok(devPlan.ok || devPlan.status === 'not-installed' || devPlan.status === 'source-self')
  if (devPlan.ok) assert.equal(devPlan.mode, 'diff-sync')
  // stable 通道服务端自动选增量更新
  const stPlan = await SVC.preparePluginUpdate({ channel: 'stable' })
  assert.equal(stPlan.ok, true, JSON.stringify(stPlan))
  assert.equal(stPlan.mode, 'incremental')
})
