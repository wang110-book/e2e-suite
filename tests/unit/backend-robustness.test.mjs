import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import * as CORE from '../../e2e-suite/lib/gate-core.mjs'
import { checkEvidence, passedNames } from '../../e2e-suite/lib/evidence.mjs'
import { detectHost } from '../../e2e-suite/lib/host-compat.mjs'
import { discoverFamily, buildPlan } from '../../e2e-suite/lib/family.mjs'
import { projectDir, publishProtection, atomicWriteJson, changeSettings, listRuns, runDetail } from '../../e2e-suite/lib/project-store.mjs'
import { reportDefect, proposeCandidate, verifyCandidate, applyCandidate, revertAsset } from '../../e2e-suite/lib/l5-assets.mjs'
import { configureGateModel, analyzeWithGateModel } from '../../e2e-suite/lib/gate-model.mjs'
import { localFile, readExample } from '../../e2e-suite/lib/task-assets.mjs'
import { trackTask, taskFlow } from '../../e2e-suite/lib/task-flow.mjs'
import { callTask, recentTask } from '../../e2e-suite/lib/tasks.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'

const CLI_PATH = path.resolve('e2e-suite/lib/gate-cli.mjs')
const SERVER_PATH = path.resolve('e2e-suite/mcp/server.mjs')

test('CMakeCache.txt 拒绝不可信 CMAKE_COMMAND，且 --config 匹配 Debug/Release 目标', t => {
  const root = tmpProject({
    'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.16)\nadd_executable(unit_tests test.cpp)\n',
    'build/CMakeCache.txt': 'CMAKE_COMMAND:INTERNAL=\\\\evil\\share\\pwn.exe\n',
    'build/Debug/unit_tests.exe': '',
  })
  t.after(() => cleanup(root))
  const det = CORE.detect(root)
  assert.equal(det.runner, 'unit_tests_ex')
  assert.equal(det.build[0].cmd, 'cmake')
  assert.ok(det.build[0].args.includes('Debug'))
})

test('quoteCmdArg 转义 Windows cmd.exe 元字符与环境变量引用，拒绝换行', () => {
  assert.equal(CORE.quoteCmdArg('test'), 'test')
  const quoted = CORE.quoteCmdArg('a&b|c%PATH%"d')
  assert.ok(quoted.startsWith('"') && quoted.endsWith('"'))
  assert.ok(quoted.includes('"^%"'))
  assert.ok(quoted.includes('\\"'))
  assert.throws(() => CORE.quoteCmdArg('bad\narg'))
})

test('markEdit 正确处理 ..foo.js、.SLNX、大小写扩展名与项目外文件返回值', t => {
  const root = tmpProject({
    '..foo.js': 'export const x = 1\n',
    'App.SLNX': '<Solution />\n',
  })
  const outside = tmpProject({ 'ext.js': 'export const y = 2\n' })
  t.after(() => { cleanup(root); cleanup(outside) })

  assert.equal(CORE.markEdit(root, '..foo.js').marked, true)
  assert.equal(CORE.markEdit(root, 'App.SLNX').marked, true)
  assert.equal(CORE.markEdit(root, path.join(outside, 'ext.js')).marked, false)
  const st = CORE.status(root)
  assert.ok(st.dirty.includes('..foo.js'))
  assert.ok(st.dirty.includes('App.SLNX'))
})

test('detect 与 status 容忍异常 package.json/quarantine.json/protection.json 结构', t => {
  const root = tmpProject({ 'package.json': 'null' })
  t.after(() => cleanup(root))
  assert.equal(CORE.detect(root), null)

  const st = CORE.stateFor(root)
  fs.mkdirSync(st.stateDir, { recursive: true })
  fs.writeFileSync(st.quarantinePath, '{"testA": null}')
  fs.writeFileSync(path.join(projectDir(root), 'protection.json'), '{broken')
  const res = CORE.status(root)
  assert.equal(res.protection, null)
  assert.ok(res.protectionError)
})

test('多运行器解析：gotest -v 与编译失败、dotnet 多项目汇总与中文失败、pytest 带空格参数化', t => {
  const root = tmpProject({ 'go.mod': 'module example.com/app\ngo 1.22\n' })
  t.after(() => cleanup(root))
  const goDet = CORE.detect(root)
  assert.ok(goDet.test.args.includes('-v'))
  const goBuildFail = 'FAIL\texample.com/pkg [build failed]\n'
  assert.equal(goDet.parse(goBuildFail).length, 1)
  assert.equal(goDet.failCount(goBuildFail), 1)

  const dotnetMulti = [
    'Failed:     0, Passed:     2, Skipped:     0, Total:     2, Duration: 5 ms',
    '失败 Test.Calc.Add (1, 2) [10 ms]',
    '已通过 Test.Calc.Sub (2, 1) [5 ms]',
    '失败:     1， 通过:     1， 已跳过:     0， 总计:     2， 持续时间: 15 ms',
  ].join('\n')
  const ev = checkEvidence(root, 'dotnet', { status: 1 }, dotnetMulti, [])
  assert.deepEqual(ev.evidence, { total: 4, skipped: 0, missing: [] })
  assert.deepEqual([...passedNames('dotnet', dotnetMulti)], ['Test.Calc.Sub (2, 1)'])

  const pyRoot = tmpProject({ 'pytest.ini': '[pytest]\n', 'tests/test_a.py': '' })
  t.after(() => cleanup(pyRoot))
  const pyDet = CORE.detect(pyRoot)
  const pyOut = 'FAILED tests/test_a.py::test_space[a b] - AssertionError: 1 != 2\n1 failed in 0.12s\n'
  assert.deepEqual(pyDet.parse(pyOut).map(r => r.name), ['tests/test_a.py::test_space[a b]'])
  assert.equal(pyDet.failCount(pyOut), 1)

  const pyLogPass = 'no tests ran in app log\n1 passed in 0.05s\n'
  const pyEv = checkEvidence(pyRoot, 'pytest', { status: 0 }, pyLogPass, [])
  assert.equal(pyEv.issue, undefined)
  assert.equal(pyEv.evidence.total, 1)
})

test('l5 revertAsset 拒绝覆盖应用后被用户修改的文件', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'src/util.mjs': 'export function helper() { return 0 }\n',
    'tests/old.test.mjs': "import test from 'node:test'\nimport {helper} from '../src/util.mjs'\ntest('old', () => helper())\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const { defect } = reportDefect(root, { summary: 'test defect', module: '.' })
  const { candidate } = proposeCandidate(root, {
    kind: 'shared-method',
    defectId: defect.id,
    file: 'src/util.mjs',
    symbol: 'helper',
    content: 'export function helper() { return 1 }\n',
  })
  const ver = verifyCandidate(root, candidate.id)
  assert.equal(ver.verification.ok, true,JSON.stringify(ver.verification))
  applyCandidate(root, 's1', candidate.id, { capLevel: 5 })
  // User edits file after L5 apply
  fs.writeFileSync(path.join(root, 'src/util.mjs'), 'export function helper() { return 2 }\n')
  assert.throws(() => revertAsset(root, candidate.id), /已被修改/)
  assert.match(fs.readFileSync(path.join(root, 'src/util.mjs'), 'utf8'), /return 2/)
})

test('gate-model 拒绝 URL 内嵌凭据、强制 redirect:error 并限制响应体大小', async t => {
  const root = tmpProject({})
  t.after(() => cleanup(root))
  assert.throws(() => configureGateModel(root, {
    enabled: true, baseUrl: 'https://user:pass@api.example.com/v1', model: 'm',
  }), /凭据/)

  configureGateModel(root, {
    enabled: true, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'sk-1234567890',
  })
  let seenRedirect
  const oversized = await analyzeWithGateModel(root, {
    prompt: 'check',
    fetchImpl: async (_url, opts) => {
      seenRedirect = opts.redirect
      return { ok: true, status: 200, text: async () => 'x'.repeat(1024 * 1024 + 64) }
    },
  })
  assert.equal(seenRedirect, 'error')
  assert.equal(oversized.ok, false)
  assert.match(oversized.error, /响应体过大/)
})

test('tasks/task-assets/task-flow：保留设备名拦截、CRLF 模板读取、异常输入与单条损坏容错', t => {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  t.after(() => cleanup(root))

  assert.throws(() => localFile(root, 'tests/CON.test.mjs', true))
  assert.throws(() => localFile(root, 'NUL.mjs', true))

  const crlfTemplate = [
    'import json',
    '    actual = subject(*json.loads("[1, 2]"))',
    '    assert actual == json.loads("3")',
  ].join('\r\n')
  assert.deepEqual(readExample(crlfTemplate), { args: [1, 2], expected: 3 })

  assert.throws(() => callTask(root, 's1', 'task_start', { title: 't', files: [], checks: [null] }), /对象/)

  // Corrupt task directory must not break recentTask
  const badTask = path.join(projectDir(root), 'tasks', '1700000000000-00000000-0000-0000-0000-000000000001')
  fs.mkdirSync(badTask, { recursive: true })
  fs.writeFileSync(path.join(badTask, '00000001.json'), '{corrupt')
  assert.equal(recentTask(root, 's1'), null)

  // task-flow sanitizes invalid error code (prevents poisoning) and returns null on corrupt JSONL (existing contract)
  const flowFile = path.join(projectDir(root), 'task-flow.jsonl')
  assert.throws(() => trackTask({ root }, 's1', 'task_verify', { id: 'x' }, () => {
    const err = Error('boom')
    err.details = { code: 'BAD_UPPERCASE_CODE' }
    throw err
  }))
  const flow = taskFlow(root)
  assert.equal(flow.calls, 1)
  assert.equal(flow.reasons.other, 1)
  fs.appendFileSync(flowFile, '{broken-line\n')
  assert.equal(taskFlow(root), null)
})

test('host-compat 正确识别 CI=false 与带空格 E2E_SUITE_HOST；family 支持符号链接技能目录', t => {
  const local = detectHost({ CI: 'false', ZCODE_PROJECT_DIR: '/repo' }, { surface: 'mcp-stdio' })
  assert.equal(local.environment, 'local-desktop')
  assert.equal(local.surfaces.mcpAppsUi, true)

  const ag = detectHost({ E2E_SUITE_HOST: 'antigravity ' }, { surface: 'mcp-stdio' })
  assert.equal(ag.host, 'antigravity')
  assert.equal(ag.surfaces.stopHook, true)

  const root = tmpProject({})
  const target = tmpProject({ 'SKILL.md': '# demo\n\n## 家族契约（e2e-suite）\n- phase: custom\n- after: exec\n' })
  t.after(() => { cleanup(root); cleanup(target) })
  const skillsDir = path.join(root, '.zcode', 'skills')
  fs.mkdirSync(skillsDir, { recursive: true })
  fs.symlinkSync(target, path.join(skillsDir, 'linked-skill'), process.platform === 'win32' ? 'junction' : 'dir')
  const found = discoverFamily(root)
  assert.ok(found.some(m => m.name === 'linked-skill'))

  const dupPlan = buildPlan([
    { name: 'a', phase: 'env', before: '', after: '' },
    { name: 'a', phase: 'env', before: '', after: '' },
  ])
  assert.deepEqual(dupPlan.plan, ['a'])
  assert.deepEqual(dupPlan.conflicts, [])
})

test('gate-cli：不存在目录退出码 2，--replay-file 不混入位置参数', () => {
  const missing = spawnSync(process.execPath, [CLI_PATH, 'status', path.join(os.tmpdir(), 'definitely-missing-dir-' + Date.now())], {
    encoding: 'utf8', windowsHide: true,
  })
  assert.equal(missing.status, 2)

  const noArg = spawnSync(process.execPath, [CLI_PATH, 'run', '--ci', '--replay-file'], {
    encoding: 'utf8', windowsHide: true,
  })
  assert.equal(noArg.status, 2)
})

test('project_overview full 在损坏 L5/protection/model 文件时仍可返回降级信息', t => {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  t.after(() => cleanup(root))
  const pdir = projectDir(root)
  fs.mkdirSync(path.join(pdir, 'l5'), { recursive: true })
  fs.writeFileSync(path.join(pdir, 'protection.json'), '{bad')
  fs.writeFileSync(path.join(pdir, 'l5', 'defects.json'), '{bad')
  fs.writeFileSync(path.join(pdir, 'gate-model.json'), '{bad')

  const svc = createProjectService()
  svc.bind([root])
  const ov = svc.call('project_overview', { view: 'full' })
  assert.ok(ov.project)
  assert.equal(ov.protection, null)
  assert.equal(ov.l5, null)
  assert.equal(ov.gateModel, null)
  assert.match(ov.message, /保护基线读取失败/)
})

test('MCP server 异步 Worker 执行慢测试期间仍立即响应 ping', async t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'slow.test.mjs': "import test from 'node:test'; test('slow', async () => { await new Promise(r => setTimeout(r, 800)) })\n",
  })
  t.after(() => cleanup(root))
  const env = { ...process.env, E2E_SUITE_HOME: path.dirname(path.dirname(projectDir(root))) }
  const child = spawn(process.execPath, [SERVER_PATH], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map()
  createInterface({ input: child.stdout }).on('line', line => {
    const m = JSON.parse(line)
    if (m.method === 'roots/list') {
      return child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { roots: [{ uri: pathToFileURL(root).href }] } }) + '\n')
    }
    const done = pending.get(m.id)
    if (done) { pending.delete(m.id); done(m) }
  })
  const call = (id, method, params) => new Promise(resolve => {
    pending.set(id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  try {
    await call(1, 'initialize', { capabilities: { roots: { listChanged: true } } })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    const ov = await call(2, 'tools/call', { name: 'project_overview', arguments: { view: 'projects' } })
    const binding = ov.result.structuredContent.projects[0].binding
    const runPromise = call(3, 'tools/call', { name: 'project_run', arguments: { binding } })
    const pingStart = Date.now()
    const pingRes = await call(4, 'ping', {})
    const pingElapsed = Date.now() - pingStart
    assert.deepEqual(pingRes.result, {})
    assert.ok(pingElapsed < 400, `ping blocked for ${pingElapsed}ms`)
    const runRes = await runPromise
    assert.equal(runRes.result.isError, false)
  } finally {
    child.stdin.end()
    child.kill()
  }
})

test('node-test TIA selectNode 仅在有基线/绿史或超时后缩圈，首次无基线保持全量', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export function a() { return 1 }\n',
    'b.mjs': 'export function b() { return 2 }\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a', () => assert.equal(a(), 1))\n",
    'tests/b.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { b } from '../b.mjs'; test('b', () => assert.equal(b(), 2))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  // 首次无基线无绿史时必须跑全量建立 everGreen
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export function a() { return 1 } // init\n')
  const first = CORE.runGate(root)
  assert.equal(first.scope, 'full')
  assert.equal(first.reason, 'green')
  assert.equal(first.evidence.total, 2)

  // 有绿史后改单个模块走影响面选测（仅跑 tests/a.test.mjs）
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export function a() { return 1 } // edit1\n')
  const mapped = CORE.runGate(root)
  assert.equal(mapped.scope, 'subset')
  assert.equal(mapped.schedule.reason, 'affected')
  assert.equal(mapped.reason, 'subset-green')
  assert.equal(mapped.evidence.total, 1)

  // 仅修改单个测试文件也走影响面选测
  fs.writeFileSync(path.join(root, 'tests/b.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { b } from '../b.mjs'; test('b', () => assert.equal(b(), 2)) // edit\n")
  commitFixture(root)
  fs.writeFileSync(path.join(root, 'tests/b.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { b } from '../b.mjs'; test('b', () => assert.equal(b(), 2)) // edit2\n")
  const testOnly = CORE.runGate(root)
  assert.equal(testOnly.scope, 'subset')
  assert.equal(testOnly.schedule.reason, 'affected')
  assert.equal(testOnly.evidence.total, 1)
})

test('adaptive 模式无基线时自动收工不强升 strict，显式 delivery 仍返回 baseline-required', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'fee.mjs': 'export function fee(n) { return n * 2 }\n',
    'tests/fee.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { fee } from '../fee.mjs'; test('fee', () => assert.equal(fee(2), 4))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  const svc = createProjectService('s1', { defaultView: 'compact' })
  svc.bind([root])
  const { binding } = svc.call('project_overview').project
  const ov = svc.call('project_overview', { binding })
  svc.call('settings_update', {
    binding, revision: ov.revision, operationId: 'adaptive-no-base',
    patch: { deliveryMode: 'adaptive', profile: 'balanced' },
  })

  // 仅改文档仍跳过测试
  fs.writeFileSync(path.join(root, 'README.md'), 'docs only\n')
  const docsStop = CORE.runGate(root)
  assert.equal(docsStop.reason, 'clean-turn')
  assert.equal(listRuns(root).items.length, 0)

  // 代码改动无基线：自动收工不强升 strict，绿跑返回 green 而非 baseline-required
  fs.writeFileSync(path.join(root, 'fee.mjs'), 'export function fee(n) { return n * 2 } // touched\n')
  const autoStop = CORE.runGate(root)
  assert.equal(autoStop.policy.strict, false)
  assert.equal(autoStop.decision, 'pass')
  assert.equal(autoStop.reason, 'green')
  assert.equal(autoStop.schedule.delivery.reason, 'baseline-required')

  // 显式 delivery: true 仍必须返回 baseline-required
  const explicit = svc.call('project_run', { binding, delivery: true })
  assert.equal(explicit.reason, 'baseline-required')
})

test('自动收工遇到相同 commit/改动/预算的 test-timeout 时跳过重复等待，改预算后重跑', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'slow.test.mjs': "import test from 'node:test'; test('slow', async () => { await new Promise(r => setTimeout(r, 1500)) })\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  fs.writeFileSync(path.join(root, 'slow.test.mjs'), "import test from 'node:test'; test('slow', async () => { await new Promise(r => setTimeout(r, 1500)) }) // dirty\n")

  const first = CORE.runGate(root, { once: { foregroundBudgetMs: 120 } })
  assert.equal(first.reason, 'test-timeout')
  assert.equal(first.scope, 'full')

  const second = CORE.runGate(root, { once: { foregroundBudgetMs: 120 } })
  const detail = runDetail(root, second.runId)
  assert.equal(second.reason, 'test-timeout')
  assert.equal(second.repeatOf, first.runId)
  assert.equal(detail.attempts.length, 0)
  assert.match(second.messages.join(' '), /跳过重复等待/)

  // A same-path edit invalidates the timeout receipt, even before a budget change.
  fs.appendFileSync(path.join(root,'slow.test.mjs'),'// new content\n')
  const edited = CORE.runGate(root, { once: { foregroundBudgetMs:120 } })
  assert.equal(runDetail(root,edited.runId).attempts.length,1)
  // 提高预算后必须重新执行
  const third = CORE.runGate(root, { once: { foregroundBudgetMs: 30000 } })
  assert.equal(runDetail(root,third.runId).attempts.length,1)
  assert.equal(third.decision, 'pass')
  assert.equal(third.reason, 'green')
})

test('tools/install.mjs --antigravity 正确复制运行态文件且不含 ZCode 专用 hooks/hooks.json', t => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-install-test-'))
  t.after(() => fs.rmSync(target, { recursive: true, force: true }))

  const r = spawnSync(process.execPath, [path.resolve('tools/install.mjs'), '--antigravity'], {
    env: { ...process.env, ANTIGRAVITY_PLUGIN_DIR: target },
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.equal(fs.existsSync(path.join(target, 'plugin.json')), true)
  assert.equal(fs.existsSync(path.join(target, 'hooks.json')), true)
  assert.equal(fs.existsSync(path.join(target, 'mcp_config.json')), true)
  assert.equal(fs.existsSync(path.join(target, 'mcp', 'tool-worker.mjs')), true)
  assert.equal(fs.existsSync(path.join(target, 'hooks', 'antigravity.mjs')), true)
  assert.equal(fs.existsSync(path.join(target, 'hooks', 'gate-hook.mjs')), true)
  assert.equal(fs.existsSync(path.join(target, 'hooks', 'hooks.json')), false)
})
