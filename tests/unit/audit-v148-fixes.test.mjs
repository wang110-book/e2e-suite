import { completeDevSource } from '../harness/dev-source.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { configureGateModel, testGateModelConnection, gateModelConfig, isAllowedModelEnvVar } from '../../e2e-suite/lib/gate-model.mjs'
import { createProjectService, projectTools } from '../../e2e-suite/mcp/project.mjs'
import { createMcpRuntime } from '../../e2e-suite/mcp/runtime.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'
import { observedFailureNames } from '../../e2e-suite/lib/evidence.mjs'
import { staticGateCheck, reportDefect, proposeCandidate, verifyCandidate } from '../../e2e-suite/lib/l5-assets.mjs'
import { detectPluginLayout, checkChannelUpdate, applyChannelUpdate, applyPluginUpdate } from '../../e2e-suite/lib/plugin-update.mjs'
import { preparePluginUpdate, applyPreparedUpdate, resolveDevSourceFromRegistry } from '../../e2e-suite/lib/plugin-update-service.mjs'
import { renderContractBlock, disableSkill, enableSkill, applySkillPreset, discoverFamily } from '../../e2e-suite/lib/family.mjs'
import { modulesConfig, updateModulesConfig } from '../../e2e-suite/lib/modules-store.mjs'
import { redactDiagnostic } from '../../e2e-suite/lib/diagnostics.mjs'
import { publishProtection, resetProtection } from '../../e2e-suite/lib/project-store.mjs'

const REPO = path.resolve(import.meta.dirname, '..', '..')
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')

test('P0-01: gate_model rejects non-model env vars, clears secret on baseUrl change, blocks cross-URL copySecretFrom & HTTP draft env', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => {
    fs.rmSync(path.join(process.env.E2E_SUITE_HOME, 'global'), { recursive: true, force: true })
    cleanup(root)
  })

  // 非模型敏感环境变量拒绝
  for (const badEnv of ['GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'E2E_SUITE_HTTP_TOKEN', 'SSH_AUTH_SOCK', 'DATABASE_URL']) {
    assert.equal(isAllowedModelEnvVar(badEnv), false, badEnv)
    assert.throws(() => configureGateModel(root, { authMode: 'env', apiKeyEnv: badEnv }), /环境变量/)
  }
  assert.equal(isAllowedModelEnvVar('OPENAI_API_KEY'), true)
  assert.equal(isAllowedModelEnvVar('E2E_TEST_MODEL_KEY'), true)

  // configure 修改 baseUrl 但未显式传入新 apiKey 时必须清除旧密钥
  configureGateModel(root, {
    scope: 'global', enabled: false, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://real.example.com/v1', model: 'm1', apiKey: 'sk-old-secret-123456',
  })
  const changed = configureGateModel(root, {
    scope: 'global', baseUrl: 'https://other.example.com/v1',
  })
  assert.equal(changed.secrets.global.hasApiKey, false, '变更 baseUrl 后旧密钥应被清除')

  // 重新写入 global 密钥后，MCP 层拒绝跨 URL copySecretFrom
  configureGateModel(root, {
    scope: 'global', enabled: false, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://real.example.com/v1', model: 'm1', apiKey: 'sk-global-key-999999',
  })
  const svc = createProjectService('s-p0-01', { defaultView: 'full', hostOptions: { surface: 'mcp-stdio' } })
  svc.bind([root])
  const binding = svc.call('project_overview').project.binding
  assert.throws(() => svc.call('gate_model', {
    binding, action: 'test_connection', scope: 'project', copySecretFrom: 'global',
    baseUrl: 'http://127.0.0.1:9/v1', model: 'm1',
  }), /跨地址复制密钥/)
  assert.throws(() => svc.call('gate_model', {
    binding, action: 'configure', scope: 'project', copySecretFrom: 'global',
    baseUrl: 'http://127.0.0.1:9/v1', model: 'm1',
  }), /跨地址复制密钥/)

  // HTTP 模式下禁止未保存草稿读取宿主 env 或跨 URL copySecretFrom
  process.env.OPENAI_API_KEY = 'sk-fake-env-openai-key'
  t.after(() => { delete process.env.OPENAI_API_KEY })
  let hitCount = 0
  const srv = http.createServer((req, res) => { hitCount++; req.resume(); res.end('{}') })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  const mockUrl = `http://127.0.0.1:${srv.address().port}/v1`
  const httpSvc = createProjectService('s-http', { defaultView: 'full', hostOptions: { surface: 'mcp-http' } })
  httpSvc.bind([root])
  const hBinding = httpSvc.call('project_overview').project.binding
  const envBlocked = await httpSvc.call('gate_model', {
    binding: hBinding, action: 'test_connection', authMode: 'env', apiKeyEnv: 'OPENAI_API_KEY',
    baseUrl: mockUrl, model: 'm1',
  })
  assert.equal(envBlocked.ok, false)
  assert.match(envBlocked.error, /HTTP/)
  assert.throws(() => httpSvc.call('gate_model', {
    binding: hBinding, action: 'test_connection', scope: 'project', copySecretFrom: 'global',
    baseUrl: mockUrl, model: 'm1',
  }), /跨地址复制密钥/)
  assert.equal(hitCount, 0)
  // 直接调用库函数且改变 apiKeyEnv 为非模型变量同样被拒绝
  const libBlocked = await testGateModelConnection(root, {
    draft: { authMode: 'env', apiKeyEnv: 'GITHUB_TOKEN', baseUrl: mockUrl, model: 'm1' },
  })
  assert.equal(libBlocked.ok, false)
})

test('P0-02: applyChannelUpdate(dev) refuses unknown/source layouts without deleting files and keeps locally modified removed files', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-p0-02-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const target = path.join(dir, 'lib', 'gate-core.mjs')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, '// keep me\n')
  fs.writeFileSync(path.join(dir, '.e2e-suite-installed-manifest.json'), JSON.stringify({
    schemaVersion: 1, version: '1.4.8', layout: 'unknown',
    files: { 'lib/gate-core.mjs': { sha256: sha256(Buffer.from('// keep me\n')), size: 11 } },
  }))
  const res = await applyChannelUpdate({ pluginRoot: dir, channel: 'dev', devSourceDir: path.join(REPO, 'e2e-suite') })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'source-repo')
  assert.equal(fs.existsSync(target), true, '异常布局下绝不得删除托管文件')

  // 开发版同步：旧托管文件若被本地修改，应保留到 keptLocal 而非删除
  const devSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-dev-src-'))
  const devInst = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-dev-inst-'))
  t.after(() => {
    fs.rmSync(devSrc, { recursive: true, force: true })
    fs.rmSync(devInst, { recursive: true, force: true })
  })
  fs.mkdirSync(path.join(devSrc, '.zcode-plugin'), { recursive: true })
  fs.writeFileSync(path.join(devSrc, '.zcode-plugin/plugin.json'), JSON.stringify({ name: 'e2e-suite', version: '1.4.8' }) + '\n')
  fs.mkdirSync(path.join(devInst, '.zcode-plugin'), { recursive: true })
  fs.writeFileSync(path.join(devInst, '.zcode-plugin/plugin.json'), JSON.stringify({ name: 'e2e-suite-dev', version: '1.4.8' }) + '\n')
  fs.mkdirSync(path.join(devInst, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(devInst, 'lib', 'old.mjs'), '// locally modified\n')
  fs.writeFileSync(path.join(devInst, '.e2e-suite-installed-manifest.json'), JSON.stringify({
    schemaVersion: 1, version: '1.4.8', layout: 'zcode',
    files: { 'lib/old.mjs': { sha256: sha256(Buffer.from('// original\n')), size: 12 } },
  }))
  completeDevSource(devSrc)
  const chk = await checkChannelUpdate({ pluginRoot: devInst, channel: 'dev', devSourceDir: devSrc })
  assert.equal(chk.diff.deleted.length, 0)
  assert.equal(chk.diff.keptLocal.length, 1)
  assert.equal(chk.diff.keptLocal[0].path, 'lib/old.mjs')
})

test('P1-01: modules_manage baseline_detail accepts id, gate_model accepts maxInputChars, projectTools stays under 13500 bytes', t => {
  assert.equal(projectTools.length, 22)
  assert.ok(Buffer.byteLength(JSON.stringify(projectTools), 'utf8') < 13500, 'projectTools 字节预算超限')

  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  const commit = commitFixture(root)
  publishProtection(root, { commit, runner: 'node-test', cases: ['a'], failing: [], total: 1, skipped: 0 })
  resetProtection(root)
  const svc = createProjectService('s-p1-01', { defaultView: 'full' })
  svc.bind([root])
  const binding = svc.call('project_overview').project.binding
  const { history } = svc.call('modules_manage', { binding, action: 'baseline_history' })
  assert.equal(history.length, 1)
  const { detail } = svc.call('modules_manage', { binding, action: 'baseline_detail', id: history[0].historyId })
  assert.equal(detail.isCurrent, false)
  assert.equal(detail.historyId, history[0].historyId)

  const gm = svc.call('gate_model', { binding, action: 'configure', scope: 'project', maxInputChars: 32000 })
  assert.equal(gm.maxInputChars, 32000)
})

test('P1-02: e2eSuite.runner=pytest parses failures without crashing runGate', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({
      e2eSuite: { runner: 'pytest' },
      scripts: { test: 'node -e "console.log(\'FAILED tests/test_a.py::test_x - assert False\\n1 failed in 0.01s\'); process.exit(1)"' },
    }),
  })
  t.after(() => cleanup(root))
  const res = runGate(root, { force: true, full: true })
  assert.equal(res.runner, 'pytest')
  assert.deepEqual(res.failing, ['tests/test_a.py::test_x'])
})

test('P1-03: observedFailureNames fallback always returns string[]', () => {
  const names = observedFailureNames('node-test', 'not ok 1 - tests/broken.test.mjs\n', [{ name: 'ok1', outcome: 'passed' }], 1)
  assert.deepEqual(names, ['tests/broken.test.mjs'])
  assert.equal(typeof names[0], 'string')
})

test('P1-04: test_case_detail rejects .env and symlinks outside root and redacts secrets; HTTP blocks updater & global writes', async t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    '.env': 'DB_PASSWORD=TOP_SECRET\n',
    'tests/sample.test.mjs': "import test from 'node:test'\ntest('t', () => { const token = 'ghp_1234567890abcdefghij12345' })\n",
  })
  const outside = path.join(os.tmpdir(), 'outside-' + Date.now() + '.txt')
  fs.writeFileSync(outside, 'OUTSIDE')
  t.after(() => { try { fs.unlinkSync(outside) } catch {} cleanup(root) })

  const svc = createProjectService('s-p1-04', { defaultView: 'full' })
  svc.bind([root])
  const binding = svc.call('project_overview').project.binding
  assert.throws(() => svc.call('modules_manage', { binding, action: 'test_case_detail', file: '.env', name: 'DB_PASSWORD' }), /测试文件/)
  const ok = svc.call('modules_manage', { binding, action: 'test_case_detail', file: 'tests/sample.test.mjs', name: 't' })
  assert.doesNotMatch(ok.snippet, /ghp_1234567890abcdefghij12345/)

  try {
    fs.symlinkSync(outside, path.join(root, 'tests/escape.test.mjs'))
    assert.throws(() => svc.call('modules_manage', { binding, action: 'test_case_detail', file: 'tests/escape.test.mjs', name: 'x' }), /符号链接/)
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e
  }

  const httpSvc = createProjectService('s-http-mod', { defaultView: 'full', hostOptions: { surface: 'mcp-http' } })
  httpSvc.bind([root])
  const hb = httpSvc.call('project_overview').project.binding
  for (const args of [
    { action: 'check_update', channel: 'stable' },
    { action: 'apply_update', planToken: 'x.y' },
    { action: 'channel_info' },
    { action: 'set_packs', scope: 'global', toolPacks: { gateModel: false } },
    { action: 'skill_import', scope: 'global', name: 'evil', content: '# hi' },
  ]) {
    assert.throws(() => httpSvc.call('modules_manage', { binding: hb, ...args }), /HTTP/)
  }
})

test('P1-05: L5 static gate blocks fs/net/urllib and assisted mode rejects verify/propose_and_verify', t => {
  for (const content of [
    "import fs from 'node:fs'; fs.readFileSync('/etc/passwd')",
    "import http from 'node:http'; test('x', () => {})",
    "import urllib.request\ndef test_x(): assert True",
  ]) {
    assert.equal(staticGateCheck('regression-test', { file: 'tests/a.test.mjs', content }).ok, false, content)
  }
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  const svc = createProjectService('s-p1-05', { defaultView: 'full' })
  svc.bind([root])
  const ov = svc.call('project_overview')
  const binding = ov.project.binding
  svc.call('settings_update', { binding, revision: ov.revision, operationId: 'op-assist', patch: { mode: 'assisted' } })
  const { defect } = reportDefect(root, { summary: 'd', module: '.' })
  const { candidate } = proposeCandidate(root, { kind: 'selection-rule', defectId: defect.id, module: '.', targets: ['a.test.mjs'] })
  assert.throws(() => svc.call('l5_assets', { binding, action: 'verify', candidateId: candidate.id }), /辅助或关闭模式/)
  assert.throws(() => svc.call('l5_assets', { binding, action: 'propose_and_verify', kind: 'selection-rule', module: '.', targets: ['a.test.mjs'] }), /辅助或关闭模式/)
})

test('P1-06/07/08: track affinity, stable name preservation, marker resolution, case rename safety, codex layout stability', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-track-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const devDir = path.join(base, 'dev-ag')
  const stableDir = path.join(base, 'stable-zcode')
  const srcDir = path.join(base, 'src')
  fs.mkdirSync(devDir, { recursive: true })
  fs.mkdirSync(path.join(stableDir, '.zcode-plugin'), { recursive: true })
  fs.mkdirSync(path.join(srcDir, '.antigravity-plugin'), { recursive: true })
  fs.mkdirSync(path.join(srcDir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(srcDir, '.antigravity-plugin/plugin.json'), JSON.stringify({ name: 'e2e-suite', version: '1.4.8' }) + '\n')
  fs.writeFileSync(path.join(srcDir, 'lib/foo.mjs'), 'export const v = 2\n')

  fs.writeFileSync(path.join(devDir, 'plugin.json'), JSON.stringify({ name: 'e2e-suite-dev', version: '1.4.8' }) + '\n')
  fs.writeFileSync(path.join(devDir, '.e2e-suite-channel.json'), JSON.stringify({ channel: 'dev', devSourceDir: srcDir }) + '\n')
  fs.writeFileSync(path.join(stableDir, '.zcode-plugin/plugin.json'), JSON.stringify({ name: 'e2e-suite', version: '1.4.8' }) + '\n')

  // resolveDevSourceFromRegistry 优先读插件内 marker
  assert.equal(resolveDevSourceFromRegistry(devDir), srcDir)

  // 轨道亲和性：dev 拒 stable，stable 拒 dev
  const devStable = await preparePluginUpdate({ channel: 'stable', pluginRoot: devDir })
  assert.equal(devStable.ok, false)
  assert.equal(devStable.status, 'track-mismatch')
  const stableDev = await preparePluginUpdate({ channel: 'dev', pluginRoot: stableDir })
  assert.equal(stableDev.ok, false)
  assert.equal(stableDev.status, 'track-mismatch')

  // stable applyPluginUpdate 也保留本地 plugin.json.name
  const agSrcBuf = Buffer.from(JSON.stringify({ name: 'e2e-suite', version: '1.4.9' }, null, 2) + '\n')
  const fetchImpl = async url => {
    if (url.endsWith('/update-manifest.json')) {
      return { ok: true, text: async () => JSON.stringify({ schemaVersion: 1, root: 'e2e-suite', version: '1.4.9', tag: 'v1.4.9', files: { '.antigravity-plugin/plugin.json': { sha256: sha256(agSrcBuf), size: agSrcBuf.length } } }) }
    }
    return { ok: true, arrayBuffer: async () => agSrcBuf }
  }
  const apStable = await applyPluginUpdate({ pluginRoot: devDir, tag: 'v1.4.9', fetchImpl, requireSignature: false })
  assert.equal(apStable.ok, true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(devDir, 'plugin.json'), 'utf8')).name, 'e2e-suite-dev')

  // 大小写重命名先删后写，不会误删新文件
  const caseInst = path.join(base, 'case-inst')
  fs.mkdirSync(path.join(caseInst, 'lib'), { recursive: true })
  const oldBuf = Buffer.from('export const v = 2\n')
  fs.writeFileSync(path.join(caseInst, 'plugin.json'), JSON.stringify({ name: 'e2e-suite-dev', version: '1.4.8' }) + '\n')
  fs.writeFileSync(path.join(caseInst, 'lib/Foo.mjs'), oldBuf)
  fs.writeFileSync(path.join(caseInst, '.e2e-suite-installed-manifest.json'), JSON.stringify({
    schemaVersion: 1, version: '1.4.8', layout: 'antigravity',
    files: { 'lib/Foo.mjs': { sha256: sha256(oldBuf), size: oldBuf.length } },
  }))
  completeDevSource(srcDir)
  const apCase = await applyChannelUpdate({ pluginRoot: caseInst, channel: 'dev', devSourceDir: srcDir })
  assert.equal(apCase.ok, true)
  assert.equal(fs.existsSync(path.join(caseInst, 'lib/foo.mjs')), true)
  const listing = fs.readdirSync(path.join(caseInst, 'lib'))
  assert.equal(listing.includes('foo.mjs'), true)

  // Codex 布局不被非 Codex 清单污染且不翻转
  const codexInst = path.join(base, 'codex-inst')
  fs.mkdirSync(path.join(codexInst, '.codex-plugin'), { recursive: true })
  fs.writeFileSync(path.join(codexInst, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'e2e-suite', version: '1.4.8' }) + '\n')
  fs.mkdirSync(path.join(srcDir, '.zcode-plugin'), { recursive: true })
  fs.writeFileSync(path.join(srcDir, '.zcode-plugin/plugin.json'), JSON.stringify({ name: 'e2e-suite', version: '1.4.8' }) + '\n')
  fs.mkdirSync(path.join(srcDir, '.codex-plugin'), { recursive: true })
  fs.writeFileSync(path.join(srcDir, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'e2e-suite', version: '1.4.8' }) + '\n')
  const apCodex = await applyChannelUpdate({ pluginRoot: codexInst, channel: 'dev', devSourceDir: srcDir })
  assert.equal(apCodex.ok, true)
  assert.equal(fs.existsSync(path.join(codexInst, '.zcode-plugin/plugin.json')), false)
  assert.equal(detectPluginLayout(codexInst), 'codex')
  // TOCTOU expectedBuildHash 校验
  const staleRes = await applyChannelUpdate({ pluginRoot: codexInst, channel: 'dev', devSourceDir: srcDir, expectedBuildHash: '000000000000' })
  assert.equal(staleRes.ok, false)
  assert.equal(staleRes.reason, 'plan-stale')
})

test('P2-01: node-evidence strips NODE_TEST_CONTEXT for async execFile(..., opts, cb) and exec(cmd, cb)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ev-cb-'))
  try {
    const fake = path.join(dir, 'fake.test.mjs')
    fs.writeFileSync(fake, '')
    const script = `
      const cp = require('node:child_process');
      const path = require('node:path');
      process.argv[1] = ${JSON.stringify(fake)};
      require(${JSON.stringify(path.join(REPO, 'e2e-suite/lib/node-evidence.cjs'))});
      cp.execFile(process.execPath, ['-e', 'console.log("EF=" + process.env.NODE_TEST_CONTEXT)'], { cwd: ${JSON.stringify(dir)} }, (err, out) => {
        if (err) throw err;
        cp.exec('"' + process.execPath + '" -e "console.log(\\'EX=\\' + process.env.NODE_TEST_CONTEXT)"', (e2, o2) => {
          if (e2) throw e2;
          console.log(out.trim() + '|' + o2.trim());
        });
      });
    `
    const res = spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8', E2E_GATE_TRACE: path.join(dir, 'trace.jsonl') },
      encoding: 'utf8', windowsHide: true,
    })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout.trim(), 'EF=undefined|EX=undefined')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('P2-05: git-write-guard blocks --git-dir, GIT_DIR and async cp.exec against protected repo', () => {
  const root = tmpProject({ 'a.txt': '1' })
  commitFixture(root)
  const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-guard-ext-'))
  try {
    const guard = path.join(REPO, 'e2e-suite/lib/git-write-guard.cjs')
    const script = `
      const cp = require('node:child_process');
      const guardRoot = ${JSON.stringify(root)};
      const gitDir = require('node:path').join(guardRoot, '.git');
      const results = {};
      try { cp.execFileSync('git', ['--git-dir=' + gitDir, 'tag', 'bad1'], { cwd: ${JSON.stringify(ext)} }); results.gitDir = 'allow' } catch (e) { results.gitDir = e.code }
      try { cp.execFileSync('git', ['tag', 'bad2'], { cwd: ${JSON.stringify(ext)}, env: { ...process.env, GIT_DIR: gitDir } }); results.envGitDir = 'allow' } catch (e) { results.envGitDir = e.code }
      cp.exec('git tag bad3', { cwd: guardRoot }, err => {
        results.asyncExec = err ? err.code : 'allow';
        console.log(JSON.stringify(results));
      });
    `
    const res = spawnSync(process.execPath, ['--require', guard, '-e', script], {
      env: { ...process.env, E2E_GUARD_ROOT: root },
      encoding: 'utf8', windowsHide: true,
    })
    assert.equal(res.status, 0, res.stderr)
    const parsed = JSON.parse(res.stdout.trim())
    assert.equal(parsed.gitDir, 'E2E_GIT_WRITE_GUARD')
    assert.equal(parsed.envGitDir, 'E2E_GIT_WRITE_GUARD')
    assert.equal(parsed.asyncExec, 'E2E_GIT_WRITE_GUARD')
  } finally {
    fs.rmSync(ext, { recursive: true, force: true })
    cleanup(root)
  }
})

test('P2-06: family contract strips newlines and project enableSkill/preset(all) do not mutate global config', t => {
  const block = renderContractBlock({ phase: 'exec', after: 'design\n- before: env' })
  assert.doesNotMatch(block, /^- before:/m)

  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => {
    fs.rmSync(path.join(process.env.E2E_SUITE_HOME, 'global'), { recursive: true, force: true })
    cleanup(root)
  })
  disableSkill(root, { name: 'api-contract-diff', tier: 'builtin', scope: 'global' })
  assert.ok(modulesConfig(root).layers.global.disabledSkills.includes('api-contract-diff'))
  enableSkill(root, { name: 'api-contract-diff', tier: 'builtin', scope: 'project' })
  assert.ok(modulesConfig(root).layers.global.disabledSkills.includes('api-contract-diff'), '不得静默篡改全局配置')
  assert.equal(modulesConfig(root).disabledSkills.includes('api-contract-diff'), false, '项目层应覆盖启用')

  disableSkill(root, { name: 'api-contract-diff', tier: 'builtin', scope: 'project' })
  applySkillPreset(root, 'all', 'project')
  assert.ok(modulesConfig(root).layers.global.disabledSkills.includes('api-contract-diff'), 'preset(all, project) 不得篡改全局')
  assert.equal(discoverFamily(root, { includeDisabled: false }).some(m => m.name === 'api-contract-diff'), true)
})

test('P2-03 & P3: diagnostics redacts common raw tokens and project.html fixes span-pill & 3-arg el()', () => {
  const raw = 'ghp_1234567890abcdefghijklmnop https://alice:hunter2@example.com/repo'
  const out = redactDiagnostic(raw)
  assert.doesNotMatch(out, /ghp_1234567890/)
  assert.doesNotMatch(out, /hunter2/)

  const html = fs.readFileSync(path.join(REPO, 'e2e-suite/mcp/project.html'), 'utf8')
  assert.doesNotMatch(html, /el\('span',\s*item\.l5\s*\?\s*pill\(/)
  assert.doesNotMatch(html, /el\([^)]+,\s*'muted'\)/)
  assert.doesNotMatch(html, /function\s+buildDefectForm\b/)
})

test('MCP runtime: tools/list and callTool stay consistent for Antigravity, daily toolset, and restricted hosts', async () => {
  const NOT_ENABLED = /未在当前目录或宿主中启用/
  const initMsg = (id, params) => ({ jsonrpc: '2.0', id, method: 'initialize', params })
  const listMsg = id => ({ jsonrpc: '2.0', id, method: 'tools/list' })
  const callMsg = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const textOf = res => res?.result?.content?.[0]?.text || ''

  // 1. Antigravity (no roots, full toolset)
  {
    const rt = createMcpRuntime({
      env: { E2E_SUITE_HOST: 'antigravity', E2E_SUITE_FOLDER_PICKER: '1', E2E_SUITE_RECENT_PROJECTS: '1' },
      surface: 'mcp-stdio',
    })
    try {
      await rt.handleMessage(initMsg(1, {
        clientInfo: { name: 'Antigravity' },
        capabilities: { extensions: { 'com.google.antigravity/ui': {}, 'io.modelcontextprotocol/ui': {} } },
      }))
      const listed = (await rt.handleMessage(listMsg(2))).result.tools.map(t => t.name)
      assert.ok(listed.includes('project_recent'), 'Antigravity tools/list must include project_recent')
      assert.ok(listed.includes('project_pick_folder'), 'Antigravity tools/list must include project_pick_folder')

      const recentRes = await rt.handleMessage(callMsg(3, 'project_recent', {}))
      assert.equal(recentRes.result.isError, false, textOf(recentRes))
      assert.ok(Array.isArray(recentRes.result.structuredContent?.recent))

      const pickRes = await rt.handleMessage(callMsg(4, 'project_pick_folder', { choice: 'non-existent-choice' }))
      assert.equal(pickRes.result.isError, true)
      assert.doesNotMatch(textOf(pickRes), NOT_ENABLED)
      assert.match(textOf(pickRes), /项目路径已变化，请刷新项目列表/)

      let seq = 10
      for (const name of listed) {
        if (name === 'project_pick_folder') continue // empty args would open a native OS folder dialog
        const res = await rt.handleMessage(callMsg(seq++, name, {}))
        assert.doesNotMatch(textOf(res), NOT_ENABLED, `Listed tool ${name} must not be rejected as disabled`)
      }
    } finally {
      rt.cleanup()
    }
  }

  // 2. Antigravity (E2E_SUITE_TOOLSET=daily, no roots)
  {
    const rt = createMcpRuntime({
      env: { E2E_SUITE_HOST: 'antigravity', E2E_SUITE_FOLDER_PICKER: '1', E2E_SUITE_RECENT_PROJECTS: '1', E2E_SUITE_TOOLSET: 'daily' },
      surface: 'mcp-stdio',
    })
    try {
      await rt.handleMessage(initMsg(1, {
        clientInfo: { name: 'Antigravity' },
        capabilities: { extensions: { 'com.google.antigravity/ui': {}, 'io.modelcontextprotocol/ui': {} } },
      }))
      const listed = (await rt.handleMessage(listMsg(2))).result.tools.map(t => t.name)
      assert.ok(listed.includes('project_recent'))
      assert.ok(listed.includes('project_pick_folder'))
      assert.equal(listed.includes('modules_manage'), false)

      const recentRes = await rt.handleMessage(callMsg(3, 'project_recent', {}))
      assert.equal(recentRes.result.isError, false, textOf(recentRes))
      const pickRes = await rt.handleMessage(callMsg(4, 'project_pick_folder', { choice: 'non-existent-choice' }))
      assert.doesNotMatch(textOf(pickRes), NOT_ENABLED)
      assert.match(textOf(pickRes), /项目路径已变化，请刷新项目列表/)

      const modRes = await rt.handleMessage(callMsg(5, 'modules_manage', { action: 'get' }))
      assert.equal(modRes.result.isError, true)
      assert.match(textOf(modRes), NOT_ENABLED)
    } finally {
      rt.cleanup()
    }
  }

  // 3. Restricted hosts: mcp-http strictRoots, client with roots, and ZCODE_PROJECT_DIR set
  const restrictedCases = [
    {
      label: 'mcp-http strictRoots',
      opts: { env: { E2E_SUITE_HOST: 'antigravity', E2E_SUITE_FOLDER_PICKER: '1', E2E_SUITE_RECENT_PROJECTS: '1' }, surface: 'mcp-http', strictRoots: true, initialRoots: [os.tmpdir()] },
      caps: { extensions: { 'com.google.antigravity/ui': {}, 'io.modelcontextprotocol/ui': {} } },
    },
    {
      label: 'antigravity with roots',
      opts: { env: { E2E_SUITE_HOST: 'antigravity', E2E_SUITE_FOLDER_PICKER: '1', E2E_SUITE_RECENT_PROJECTS: '1' }, surface: 'mcp-stdio' },
      caps: { roots: { listChanged: true }, extensions: { 'com.google.antigravity/ui': {}, 'io.modelcontextprotocol/ui': {} } },
    },
    {
      label: 'ZCODE_PROJECT_DIR set',
      opts: { env: { E2E_SUITE_HOST: 'antigravity', E2E_SUITE_FOLDER_PICKER: '1', E2E_SUITE_RECENT_PROJECTS: '1', ZCODE_PROJECT_DIR: os.tmpdir() }, surface: 'mcp-stdio' },
      caps: { extensions: { 'com.google.antigravity/ui': {}, 'io.modelcontextprotocol/ui': {} } },
    },
  ]
  for (const rc of restrictedCases) {
    const rt = createMcpRuntime(rc.opts)
    try {
      await rt.handleMessage(initMsg(1, { clientInfo: { name: 'Antigravity' }, capabilities: rc.caps }))
      const listed = (await rt.handleMessage(listMsg(2))).result.tools.map(t => t.name)
      assert.equal(listed.includes('project_recent'), false, `${rc.label}: must not list project_recent`)
      assert.equal(listed.includes('project_pick_folder'), false, `${rc.label}: must not list project_pick_folder`)
      const r1 = await rt.handleMessage(callMsg(3, 'project_recent', {}))
      assert.equal(r1.result.isError, true, `${rc.label}: project_recent must fail`)
      assert.match(textOf(r1), NOT_ENABLED, rc.label)
      const r2 = await rt.handleMessage(callMsg(4, 'project_pick_folder', {}))
      assert.equal(r2.result.isError, true, `${rc.label}: project_pick_folder must fail`)
      assert.match(textOf(r2), NOT_ENABLED, rc.label)
    } finally {
      rt.cleanup()
    }
  }
})

test('dev-channel reports source version, __global__ update works without project bound (stdio only), and project.html has single proposal form', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-dev-ver-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const srcDir = path.join(dir, 'src')
  const instDir = path.join(dir, 'inst')
  fs.mkdirSync(path.join(srcDir, '.antigravity-plugin'), { recursive: true })
  fs.mkdirSync(path.join(srcDir, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(instDir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(srcDir, '.antigravity-plugin/plugin.json'), JSON.stringify({ name: 'e2e-suite', version: '2.0.0' }))
  fs.writeFileSync(path.join(srcDir, 'lib/a.mjs'), 'export const v = 2\n')
  fs.writeFileSync(path.join(instDir, 'plugin.json'), JSON.stringify({ name: 'e2e-suite-dev', version: '1.9.0' }))
  fs.writeFileSync(path.join(instDir, 'lib/a.mjs'), 'export const v = 1\n')
  fs.writeFileSync(path.join(instDir, '.e2e-suite-channel.json'), JSON.stringify({ channel: 'dev', devSourceDir: srcDir }))
  fs.writeFileSync(path.join(instDir, '.e2e-suite-installed-manifest.json'), JSON.stringify({
    schemaVersion: 1, version: '1.9.0', tag: 'dev-old', channel: 'dev', layout: 'antigravity',
    files: {
      'plugin.json': { source: '.antigravity-plugin/plugin.json', sha256: sha256(fs.readFileSync(path.join(instDir, 'plugin.json'))) },
      'lib/a.mjs': { source: 'lib/a.mjs', sha256: sha256(Buffer.from('export const v = 1\n')) },
    },
  }))

  completeDevSource(srcDir)
  const chk = await checkChannelUpdate({ pluginRoot: instDir, channel: 'dev', devSourceDir: srcDir })
  assert.equal(chk.ok, true)
  assert.equal(chk.currentVersion, '1.9.0')
  assert.equal(chk.latestVersion, '2.0.0')
  const app = await applyChannelUpdate({ pluginRoot: instDir, channel: 'dev', devSourceDir: srcDir })
  assert.equal(app.ok, true)
  assert.equal(app.version, '2.0.0')
  const savedManifest = JSON.parse(fs.readFileSync(path.join(instDir, '.e2e-suite-installed-manifest.json'), 'utf8'))
  assert.equal(savedManifest.version, '2.0.0')
  assert.equal(JSON.parse(fs.readFileSync(path.join(instDir, 'plugin.json'), 'utf8')).name, 'e2e-suite-dev')

  // __global__ modules_manage without any project bound
  const stdioSvc = createProjectService(undefined, { hostOptions: { surface: 'mcp-stdio' } })
  stdioSvc.bind([])
  const info = await stdioSvc.call('modules_manage', { binding: '__global__', action: 'channel_info' })
  assert.equal(typeof info.channel, 'string')
  const httpSvc = createProjectService(undefined, { hostOptions: { surface: 'mcp-http' } })
  httpSvc.bind([])
  await assert.rejects(() => Promise.resolve().then(() => httpSvc.call('modules_manage', { binding: '__global__', action: 'channel_info' })), /远程 HTTP/)

  // Single proposal form & collapsible grouped failure inspector in project.html
  const html = fs.readFileSync(path.join(REPO, 'e2e-suite/mcp/project.html'), 'utf8')
  assert.equal((html.match(/<form\s+id="proposal"/g) || []).length, 1, 'project.html 只能有一个 <form id="proposal">')
  assert.match(html, /fBox\.className = 'failure-box'/, 'failure-box 应保持存在')
  assert.match(html, /el\('details'\);\s*fBox\.className = 'failure-box'/, 'failure-box 应为可折叠 <details>')
  assert.match(html, /failure-group/, '应有分类折叠 failure-group')
  assert.match(html, /meta-grid/, '应有紧凑属性网格 meta-grid')
  assert.match(html, /scroll-list/, '长列表应限制高度并滚动')
  assert.equal(html.includes('id="taskFoldBox"'), false, 'taskFoldBox 已从前端移除')
  assert.equal(html.includes('id="custom"'), false, '单次设置按钮已从总览移除')
  assert.match(html, /id="cancelRun"/, '应有一键停止按钮 #cancelRun')
  assert.match(html, /class="dialog-head"/, '弹窗应使用固定右上角关闭按钮 .dialog-head/.dialog-close')
  assert.match(html, /class="dialog-close"/, '弹窗应使用 .dialog-close 图标按钮')
  assert.match(html, /const totalSec = Math\.round\(ms \/ 1000\)/, 'formatDuration 应先四舍五入总秒数防止 9 分 60 秒')
})

test('live progress, one-click cancel_run, dynamic testCaseDetail, and green-run review confirmed option', async t => {
  const { appendRun, reviewRun, writeRunningProgress, readRunningProgress, clearRunningProgress } = await import('../../e2e-suite/lib/project-store.mjs')
  const { suggestRunReview } = await import('../../e2e-suite/lib/qa-assistant.mjs')
  const { testCaseDetail, listTestCases } = await import('../../e2e-suite/mcp/project.mjs')

  // 1. Dynamic testCaseDetail resolves template-literal & string-concatenated case names (no 文件路径无效)
  const detail = testCaseDetail(REPO, '', '补丁写入中断保留意图，重发只给恢复指引；历史失败来自无关方法，明确交接')
  assert.equal(detail.file, 'tests/integration/repair-handoff.test.mjs')
  assert.ok(detail.startLine >= 200)
  assert.ok(detail.snippet.includes('补丁写入中断保留意图'))
  const all = listTestCases(REPO)
  // Acorn AST eliminates false-positive test(...) matches inside fixture strings; ~499 real static cases remain.
  assert.ok(all.filter(x => x.file).length >= 450, `expected >= 450 resolved cases, got ${all.filter(x => x.file).length}`)

  // 2. Green run review allows 'confirmed' & suggestRunReview defaults to 'confirmed' (never 'missed')
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/slow.test.mjs': "import test from 'node:test'; test('slow', () => new Promise(r => setTimeout(r, 15000)))\n",
  })
  t.after(() => cleanup(root))
  const greenRun = appendRun(root, null, { decision: 'pass', reason: 'green', testResult: 'passed', scope: 'full', durationMs: 120, runner: 'node-test', module: '.' })
  const sug = await suggestRunReview(root, greenRun.id, { preferModel: false })
  assert.equal(sug.verdict, 'confirmed')
  assert.doesNotMatch(sug.note, /失败摘要/)
  const rv = reviewRun(root, greenRun.id, 'confirmed', '确认结果正常')
  assert.equal(rv.verdict, 'confirmed')

  // 3. readRunningProgress parses streaming case-reporter JSONL
  const cf = path.join(root, 'live.cases.jsonl')
  fs.writeFileSync(cf, JSON.stringify({ file: path.join(root, 'tests/a.test.mjs'), name: 'a', outcome: 'passed' }) + '\n' +
    JSON.stringify({ file: path.join(root, 'tests/b.test.mjs'), name: 'b', outcome: 'failing' }) + '\n{"trunc')
  writeRunningProgress(root, { active: true, startedAt: new Date().toISOString(), runner: 'node-test', scope: 'full', expectedTotal: 4, casesFile: cf, cancellable: true })
  const prog = readRunningProgress(root)
  assert.equal(prog.active, true)
  assert.equal(prog.completed, 2)
  assert.equal(prog.passed, 1)
  assert.equal(prog.failed, 1)
  assert.equal(prog.total, 4)
  assert.equal(prog.percent, 50)
  assert.equal(prog.currentFile, 'b.test.mjs')
  clearRunningProgress(root)
  assert.equal(readRunningProgress(root), null)

  // 4. One-click cancel_run kills a running forked test process cleanly
  const rt = createMcpRuntime({
    env: { E2E_SUITE_HOST: 'antigravity', E2E_SUITE_FOLDER_PICKER: '0' },
    surface: 'mcp-stdio',
    strictRoots: true,
    initialRoots: [root],
  })
  try {
    await rt.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'Antigravity' }, capabilities: { extensions: { 'com.google.antigravity/ui': {}, 'io.modelcontextprotocol/ui': {} } } } })
    const ov = await rt.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'project_overview', arguments: { view: 'projects' } } })
    const binding = ov.result.structuredContent.projects[0].binding
    const runPromise = rt.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'project_run', arguments: { binding, once: {} } } })
    await new Promise(r => setTimeout(r, 600))
    const control = (action,id)=>rt.handleMessage({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'modules_manage',arguments:{binding,action,id}}})
    const { progress } = (await control('run_progress')).result.structuredContent
    assert.ok(progress.progressId)
    assert.equal((await control('cancel_run','stale')).result.structuredContent.cancelled,false)
    assert.equal((await control('cancel_run')).result.structuredContent.cancelled,false)
    const cancelRes = await control('cancel_run',progress.progressId)
    assert.equal(cancelRes.result.isError, false)
    assert.equal(cancelRes.result.structuredContent.cancelled, true)
    const runRes = await runPromise
    assert.equal(runRes.result.isError, false)
    assert.equal(runRes.result.structuredContent.cancelled, true)
  } finally {
    rt.cleanup()
  }
})
