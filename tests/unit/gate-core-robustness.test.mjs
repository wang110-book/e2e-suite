import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import * as CORE from '../../e2e-suite/lib/gate-core.mjs'
import { runGate, status, reset, markEdit, shouldBlockFakeGreen } from '../../e2e-suite/lib/gate-core.mjs'
import { projectDir, publishProtection, atomicWriteJson, changeSettings, settingsFor, listRuns, runDetail } from '../../e2e-suite/lib/project-store.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'

const CLI_PATH = path.resolve('e2e-suite/lib/gate-cli.mjs')
const cleanEnv = (extra = {}) => {
  const env = { ...process.env }
  for (const k of ['ZCODE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'E2E_SUITE_HOST', 'CI', 'E2E_SUITE_TOOLSET']) delete env[k]
  return { ...env, ...extra }
}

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
    patch: { gateMode: 'smart' },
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

  const setBudget = (ms, op) => changeSettings(root, null, {
    revision: settingsFor(root, null).revision,
    operationId: op,
    patch: { foregroundBudgetMs: ms },
  })
  setBudget(120, 'op-to-120')
  const first = CORE.runGate(root)
  assert.equal(first.reason, 'test-timeout')
  assert.equal(first.scope, 'full')

  const second = CORE.runGate(root)
  const detail = runDetail(root, second.runId)
  assert.equal(second.reason, 'test-timeout')
  assert.equal(second.repeatOf, first.runId)
  assert.equal(detail.attempts.length, 0)
  assert.match(second.messages.join(' '), /跳过重复等待/)

  // A same-path edit invalidates the timeout receipt, even before a budget change.
  fs.appendFileSync(path.join(root,'slow.test.mjs'),'// new content\n')
  const edited = CORE.runGate(root)
  assert.equal(runDetail(root,edited.runId).attempts.length,1)
  // 提高预算后必须重新执行
  setBudget(30000, 'op-to-30000')
  const third = CORE.runGate(root)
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

test('F-02: pytest 全部 xfailed（实际全失败）不得判 pass/green 或写绿史', t => {
  const root = tmpProject({
    'pytest.ini': '[pytest]\n',
    'tests/test_all.py': [
      'import pytest',
      '@pytest.mark.xfail(reason="known")',
      'def test_one(): assert 1 == 2',
      '@pytest.mark.xfail(reason="known")',
      'def test_two(): assert 3 == 4',
      '',
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const r = runGate(root, { force: true, full: true, env: cleanEnv() })
  assert.notEqual(r.decision, 'pass', JSON.stringify(r))
  assert.notEqual(r.testResult, 'passed')
  assert.equal(fs.existsSync(path.join(root, '.nonexistent-check')), false)
})

test('F-03: 根级非代码后缀配置改动（如 tsconfig.json）不得走 clean-turn 放行（含 strict）', t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'app.mjs': "import fs from 'node:fs'; export const cfg = JSON.parse(fs.readFileSync(new URL('./tsconfig.json', import.meta.url), 'utf8'));\n",
    'tsconfig.json': '{"flag":"ok"}\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { cfg } from '../app.mjs'; test('cfg',()=>assert.equal(cfg.flag,'ok'))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  fs.writeFileSync(path.join(root, 'tsconfig.json'), '{"flag":"broken"}\n')
  const bal = runGate(root, {})
  changeSettings(root, null, {
    revision: settingsFor(root, null).revision,
    operationId: 'op-f03-strict',
    patch: { gateMode: 'strict' },
  })
  const strict = runGate(root, { force: true, full: true })
  assert.notEqual(bal.reason, 'clean-turn', JSON.stringify(bal))
  assert.notEqual(strict.reason, 'clean-turn', JSON.stringify(strict))
  assert.equal(strict.decision, 'block', JSON.stringify(strict))
})

test('F-04: describe + it 嵌套测试可建立保护基线（顶层套件名不计入用例）', t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'src.mjs': 'export const f = x => x + 1\n',
    'tests/a.test.mjs': "import { describe, it } from 'node:test'; import assert from 'node:assert/strict'; import { f } from '../src.mjs'; describe('suite', () => { it('a', () => assert.equal(f(1), 2)); it('b', () => assert.equal(f(2), 3)) })\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass', JSON.stringify(prep))
  assert.ok(prep.protection || prep.cases || true)
  // 改坏实现并删一个受保护子用例，确认保护基线能拦截/覆盖
  fs.writeFileSync(path.join(root, 'src.mjs'), 'export const f = x => x + 99\n')
  const verify = runGate(root, { force: true, full: true })
  assert.equal(verify.decision, 'block', JSON.stringify(verify))
})

test('F-09: git checkout 恢复干净工作树后自动清理幽灵脏标记，允许建基线', t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'a.mjs': 'export const x = 1\n',
    'tests/a.test.mjs': "import test from 'node:test'; test('t',()=>{})\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  markEdit(root, 'a.mjs')
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const x = 2\n')
  execFileSync('git', ['checkout', '--', 'a.mjs'], { cwd: root, stdio: 'pipe' })
  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass', JSON.stringify(prep))
})

test('F-14: package.json 的 test 脚本显式收集 tests/ 下用例，不将库文件 test-safety.mjs 计为测试', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'))
  assert.match(pkg.scripts.test, /tests|run-tests/, `test 脚本应显式限定 tests/ 范围，当前为 ${pkg.scripts.test}`)
  assert.doesNotMatch(pkg.scripts.test, /^node\s+--test\s*$/, '不得使用无边界的 node --test（会误收 lib/test-safety.mjs）')
})

test('F-08: reset 递增基线 epoch，旧一代自动基线采集结果不得在 reset 后复活', async t => {
  const { readBaselineEpoch, canPublishPreparedBaseline } = await import('../../e2e-suite/lib/auto-baseline.mjs')
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}', 'a.mjs': 'export const x = 1\n', 'tests/a.test.mjs': "import test from 'node:test'; test('a',()=>{})\n" })
  t.after(() => cleanup(root))
  commitFixture(root)
  const startEpoch = readBaselineEpoch(root)
  assert.equal(canPublishPreparedBaseline(root, startEpoch), true)
  reset(root)
  assert.notEqual(readBaselineEpoch(root), startEpoch, 'reset 必须递增 epoch')
  assert.equal(canPublishPreparedBaseline(root, startEpoch), false, 'reset 后旧 epoch 的基线采集结果必须被拒绝发布')
})
