import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const tmpDir = p => fs.mkdtempSync(path.join(os.tmpdir(), p))

test('数据全平台共享：默认均指向 ~/.e2e-suite', t => {
  const code = `
    import { resolveEffectiveDataHome } from ${JSON.stringify('file:///' + process.cwd().replaceAll('\\', '/') + '/e2e-suite/lib/plugin-channel.mjs')};
    delete process.env.E2E_SUITE_HOME;
    console.log(resolveEffectiveDataHome());
  `
  const { spawnSync } = require('node:child_process')
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), path.join(os.homedir(), '.e2e-suite'))
})

test('跨平台共享契约：模拟 ZCode 进程写入项目设置与保护基线后，Antigravity 与 ChatGPT 进程读取同一份数据', t => {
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
  const zcRes = runAsHost('zcode-desktop', `
    import { publishProtection, settingsFor, protectionFor, changeSettings } from '${base}/lib/project-store.mjs';
    const root = ${JSON.stringify(proj)};
    changeSettings(root, null, { revision: settingsFor(root).revision, operationId: 'op-shared-1', scope: 'project', patch: { gateMode: 'strict' } });
    publishProtection(root, { commit: 'a'.repeat(40), runner: 'node-test', cases: ['case-from-zcode'], failing: [], total: 1, skipped: 0 });
    console.log(JSON.stringify({ gateMode: settingsFor(root).values.gateMode, cases: protectionFor(root).cases }));
  `)
  assert.equal(zcRes.gateMode, 'strict')
  assert.deepEqual(zcRes.cases, ['case-from-zcode'])

  const agRes = runAsHost('antigravity', `
    import { settingsFor, protectionFor } from '${base}/lib/project-store.mjs';
    const root = ${JSON.stringify(proj)};
    console.log(JSON.stringify({ gateMode: settingsFor(root).values.gateMode, cases: protectionFor(root).cases }));
  `)
  assert.equal(agRes.gateMode, 'strict', 'Antigravity 必须读到 ZCode 设置的项目配置')
  assert.deepEqual(agRes.cases, ['case-from-zcode'], 'Antigravity 必须读到 ZCode 建立的保护基线用例')

  const gptRes = runAsHost('chatgpt-apps', `
    import { settingsFor, protectionFor } from '${base}/lib/project-store.mjs';
    const root = ${JSON.stringify(proj)};
    console.log(JSON.stringify({ gateMode: settingsFor(root).values.gateMode, cases: protectionFor(root).cases }));
  `)
  assert.equal(gptRes.gateMode, 'strict')
  assert.deepEqual(gptRes.cases, ['case-from-zcode'])
})

test('单一 GitHub 正式版更新服务：签发 HMAC token，篡改拒绝执行，固定返回 stable/incremental', async () => {
  const SVC = await import('../../e2e-suite/lib/plugin-update-service.mjs')
  assert.equal(typeof SVC.preparePluginUpdate, 'function')
  assert.equal(typeof SVC.applyPreparedUpdate, 'function')
  await assert.rejects(
    SVC.applyPreparedUpdate({ token: 'eyJ0ZXN0IjoxfQ.00000000000000000000000000000000' }),
    /签名无效|过期|无效/
  )
  const stPlan = await SVC.preparePluginUpdate()
  assert.equal(stPlan.ok, true, JSON.stringify(stPlan))
  assert.equal(stPlan.channel, 'stable')
  assert.equal(stPlan.mode, 'incremental')
})
