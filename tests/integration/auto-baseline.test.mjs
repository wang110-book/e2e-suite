import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'
import { markEdit, reset, runGate, stateFor, status } from '../../e2e-suite/lib/gate-core.mjs'
import { ensureAutoBaseline, prepareBaselineFromHead, readAutoBaselineState } from '../../e2e-suite/lib/auto-baseline.mjs'
import { changeSettings, protectionFor, settingsFor } from '../../e2e-suite/lib/project-store.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'

const pkg = JSON.stringify({ type: 'module', scripts: { test: 'node --test' } })
const agHook = path.resolve('e2e-suite/hooks/antigravity.mjs')
const zHook = path.resolve('e2e-suite/hooks/gate-hook.mjs')

function connect(root, session = 'auto-base') {
  const svc = createProjectService(session)
  svc.bind([root])
  const ov = svc.call('project_overview')
  const binding = ov.project.binding
  return {
    svc,
    binding,
    revision: ov.revision,
    call: (name, args = {}) => svc.call(name, { binding, ...args }),
  }
}

test('已提交后自动清理过期 dirty 标记（含旧版无 dirty.head 遗留），保留未提交与非 Git 标记', t => {
  const nonGit = tmpProject({ 'package.json': pkg, 'a.mjs': 'export const x = 1\n' })
  t.after(() => cleanup(nonGit))
  markEdit(nonGit, 'a.mjs')
  assert.deepEqual(status(nonGit).dirty, ['a.mjs'])

  const root = tmpProject({
    'package.json': pkg,
    'a.mjs': 'export function fn(x) { return x + 1 }\n',
    'tests/a.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { fn } from '../a.mjs'\ntest('ok', () => assert.equal(fn(2), 3))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  // markEdit 后直接 git commit：旧 dirty 标记应在 status/baseline_prepare 时自动清理
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export function fn(x) { return x + 2 }\n')
  fs.writeFileSync(path.join(root, 'tests/a.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { fn } from '../a.mjs'\ntest('ok', () => assert.equal(fn(2), 4))\n")
  markEdit(root, 'a.mjs')
  assert.deepEqual(status(root).dirty, ['a.mjs']) // 工作区仍有未提交改动，绝不清理
  commitFixture(root)
  assert.deepEqual(status(root).dirty, [])
  assert.equal(connect(root).call('baseline_prepare').reason, 'green')

  // 旧版仅留 dirty、无 dirty.head 且早于 HEAD 提交时间时，也应自动清理
  const st = stateFor(root)
  fs.writeFileSync(st.markerPath, 'a.mjs\n')
  const old = new Date(Date.now() - 120_000)
  fs.utimesSync(st.markerPath, old, old)
  fs.writeFileSync(path.join(root, 'docs.md'), 'commit after stale marker\n')
  commitFixture(root)
  assert.deepEqual(status(root).dirty, [])
})

test('工作区已有未提交改动和未跟踪文件时，可从隔离干净 HEAD 快照建立基线且不碰当前工作区', t => {
  const root = tmpProject({
    'package.json': pkg,
    'a.mjs': 'export function fn(x) { return x + 1 }\n',
    'tests/a.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { fn } from '../a.mjs'\ntest('ok', () => assert.equal(fn(2), 3))\n",
  })
  t.after(() => cleanup(root))
  const head = commitFixture(root)

  // 制造未提交破坏改动与未跟踪草稿文件
  const broken = 'export function fn(x) { return x + 99 }\n'
  fs.writeFileSync(path.join(root, 'a.mjs'), broken)
  fs.writeFileSync(path.join(root, 'scratch.mjs'), 'export const wip = true\n')

  const { call } = connect(root)
  const strictReject = call('baseline_prepare')
  assert.equal(strictReject.reason, 'clean-revision-required')
  assert.equal(strictReject.nextAction?.fromHead, true)

  const fromHead = call('baseline_prepare', { fromHead: true, requirement: '保护 fn' })
  assert.equal(fromHead.decision, 'pass', JSON.stringify(fromHead))
  assert.equal(fromHead.reason, 'green')
  assert.equal(fromHead.isolated, true)
  assert.equal(fromHead.protection.commit, head)
  assert.equal(protectionFor(root).origin, 'auto-head')
  // 当前工作区未提交文件与未跟踪文件保持原样
  assert.equal(fs.readFileSync(path.join(root, 'a.mjs'), 'utf8'), broken)
  assert.equal(fs.existsSync(path.join(root, 'scratch.mjs')), true)

  // 门禁立即用 HEAD 基线拦下当前未提交回归
  const gate = runGate(root)
  assert.equal(gate.decision, 'block')
  assert.ok(['regression-after-green', 'strict-failures'].includes(gate.reason), gate.reason)
})

test('含空格中文子目录与 node_modules 联接在隔离 HEAD 快照中正常建基线且不污染原依赖', t => {
  const modRel = 'packages/购物 车'
  const root = tmpProject({
    'node_modules/fake-helper/index.js': 'export const factor = 10\n',
    'node_modules/fake-helper/package.json': JSON.stringify({ name: 'fake-helper', type: 'module', main: 'index.js' }),
    [modRel + '/package.json']: JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
    [modRel + '/cart.mjs']: "import { factor } from 'fake-helper'\nexport function total(n) { return n * factor }\n",
    [modRel + '/tests/cart.test.mjs']: "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { total } from '../cart.mjs'\ntest('cart', () => assert.equal(total(3), 30))\n",
  })
  t.after(() => cleanup(root))
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n')
  const head = commitFixture(root)
  const modDir = path.join(root, modRel)

  fs.writeFileSync(path.join(modDir, 'cart.mjs'), "import { factor } from 'fake-helper'\nexport function total(n) { return n * factor + 1 }\n")
  const res = prepareBaselineFromHead(modDir, { trigger: 'prepare' })
  assert.equal(res.decision, 'pass', JSON.stringify(res))
  assert.equal(res.protection.commit, head)
  assert.equal(fs.existsSync(path.join(root, 'node_modules/fake-helper/index.js')), true)
  assert.ok(['regression-after-green', 'strict-failures'].includes(runGate(modDir).reason))
})

test('无感自动基线：Antigravity 与 ZCode Hook 编辑触发后台建基线，单实例去重并可通过面板轮询完成', async t => {
  const prev = process.env.E2E_SUITE_AUTO_BASELINE
  process.env.E2E_SUITE_AUTO_BASELINE = '1'
  t.after(() => { process.env.E2E_SUITE_AUTO_BASELINE = prev })

  // 1) Antigravity PostToolUse + project_overview 轮询
  const agRoot = tmpProject({
    'package.json': pkg,
    'a.mjs': 'export function fn(x) { return x * 2 }\n',
    'tests/a.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { fn } from '../a.mjs'\ntest('double', () => assert.equal(fn(3), 6))\n",
  })
  t.after(() => cleanup(agRoot))
  const agHead = commitFixture(agRoot)
  fs.writeFileSync(path.join(agRoot, 'a.mjs'), 'export function fn(x) { return x * 3 }\n')

  const agEv = spawnSync(process.execPath, [agHook], {
    cwd: path.dirname(agHook),
    env: { ...process.env, E2E_SUITE_AUTO_BASELINE: '1', E2E_SUITE_SESSION_ID: 'ag-auto' },
    input: JSON.stringify({
      hookEventName: 'PostToolUse',
      workspacePaths: [agRoot],
      conversationId: 'ag-auto',
      toolCall: { name: 'edit_file', args: { Path: path.join(agRoot, 'a.mjs') } },
    }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  })
  assert.equal(agEv.status, 0, agEv.stderr)

  const { call } = connect(agRoot, 'ag-auto')
  const firstOverview = call('project_overview')
  if (!firstOverview.protection) {
    assert.equal(firstOverview.background?.active, true)
    assert.equal(firstOverview.background?.kind, 'auto-baseline')
  }
  // 重复触发不重开第二个 worker
  assert.equal(ensureAutoBaseline(agRoot, { session: 'ag-auto' }).triggered, false)

  for (let i = 0; i < 200 && !protectionFor(agRoot); i++) await wait(100)
  for (let i = 0; i < 50 && readAutoBaselineState(agRoot)?.state === 'running'; i++) await wait(50)
  const doneOverview = call('project_overview')
  assert.equal(doneOverview.protection?.commit, agHead)
  assert.equal(doneOverview.background, null)
  assert.equal(doneOverview.runs.items[0].trigger, 'auto-baseline')

  // 2) ZCode PostToolUse Hook
  const zRoot = tmpProject({
    'package.json': pkg,
    'b.mjs': 'export function g(x) { return x + 5 }\n',
    'tests/b.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { g } from '../b.mjs'\ntest('add5', () => assert.equal(g(1), 6))\n",
  })
  t.after(() => cleanup(zRoot))
  const zHead = commitFixture(zRoot)
  fs.writeFileSync(path.join(zRoot, 'b.mjs'), 'export function g(x) { return x + 6 }\n')

  const zEv = spawnSync(process.execPath, [zHook], {
    cwd: zRoot,
    env: { ...process.env, E2E_SUITE_AUTO_BASELINE: '1', ZCODE_PROJECT_DIR: zRoot, E2E_SUITE_SESSION_ID: 'z-auto' },
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      cwd: zRoot,
      session_id: 'z-auto',
      tool_input: { file_path: path.join(zRoot, 'b.mjs') },
    }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  })
  assert.equal(zEv.status, 0, zEv.stderr)
  for (let i = 0; i < 200 && !protectionFor(zRoot); i++) await wait(100)
  for (let i = 0; i < 50 && readAutoBaselineState(zRoot)?.state === 'running'; i++) await wait(50)
  assert.equal(protectionFor(zRoot)?.commit, zHead)
})

test('零测试项目冷却不重复启动，关闭 autoBaseline 禁用自动触发，reset 清理自动基线状态', async t => {
  const prev = process.env.E2E_SUITE_AUTO_BASELINE
  process.env.E2E_SUITE_AUTO_BASELINE = '1'
  t.after(() => { process.env.E2E_SUITE_AUTO_BASELINE = prev })

  const emptyRoot = tmpProject({ 'package.json': pkg, 'index.mjs': 'export const a = 1\n' })
  t.after(() => cleanup(emptyRoot))
  commitFixture(emptyRoot)

  const launch = ensureAutoBaseline(emptyRoot, { session: 'empty-s' })
  assert.equal(launch.triggered, true)
  for (let i = 0; i < 150 && readAutoBaselineState(emptyRoot)?.state === 'running'; i++) await wait(100)
  const st = readAutoBaselineState(emptyRoot)
  assert.equal(st.state, 'skipped')
  assert.equal(st.reason, 'no-tests-executed')

  // 同一 HEAD 冷却期不重复拉起
  const second = ensureAutoBaseline(emptyRoot, { session: 'empty-s' })
  assert.equal(second.triggered, false)
  assert.equal(second.status, 'skipped')

  // reset 清理 auto-baseline.json 与 dirty.head
  markEdit(emptyRoot, 'index.mjs')
  assert.equal(fs.existsSync(stateFor(emptyRoot).markerHeadPath), true)
  const { removed } = reset(emptyRoot)
  assert.ok(removed.includes('auto-baseline'))
  assert.ok(removed.includes('marker-head'))
  assert.equal(readAutoBaselineState(emptyRoot), null)

  // 关闭 autoBaseline 设置后不触发后台基线
  const optOutRoot = tmpProject({
    'package.json': pkg,
    'a.mjs': 'export const v = 1\n',
    'tests/a.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { v } from '../a.mjs'\ntest('v', () => assert.equal(v, 1))\n",
  })
  t.after(() => cleanup(optOutRoot))
  commitFixture(optOutRoot)
  const { call, revision } = connect(optOutRoot, 'opt-out')
  call('settings_update', { revision, operationId: randomUUID(), patch: { autoBaseline: false } })
  const disabled = ensureAutoBaseline(optOutRoot, { session: 'opt-out' })
  assert.equal(disabled.triggered, false)
  assert.equal(disabled.status, 'disabled')
  assert.equal(protectionFor(optOutRoot), null)

  // 高于默认 600s 的项目预算应传递给自动基线并持久化 budgetMs
  const bigBudgetRoot = tmpProject({ 'package.json': pkg, 'index.mjs': 'export const a = 1\n' })
  t.after(() => cleanup(bigBudgetRoot))
  commitFixture(bigBudgetRoot)
  const bigCfg = settingsFor(bigBudgetRoot, 'big-budget')
  changeSettings(bigBudgetRoot, 'big-budget', { revision: bigCfg.revision, operationId: randomUUID(), patch: { foregroundBudgetMs: 1_200_000 } })
  const bigLaunch = ensureAutoBaseline(bigBudgetRoot, { session: 'big-budget' })
  assert.equal(bigLaunch.triggered, true)
  assert.equal(bigLaunch.budgetMs, 1_200_000)
  for (let i = 0; i < 150 && readAutoBaselineState(bigBudgetRoot)?.state === 'running'; i++) await wait(100)
})

test('project_overview 触发后台自动基线后立即调用 task_start 不因并发写入冲突报错', async t => {
  const prev = process.env.E2E_SUITE_AUTO_BASELINE
  process.env.E2E_SUITE_AUTO_BASELINE = '1'
  t.after(() => {
    if (prev === undefined) delete process.env.E2E_SUITE_AUTO_BASELINE
    else process.env.E2E_SUITE_AUTO_BASELINE = prev
  })

  const root = tmpProject({
    'package.json': pkg,
    'calc.mjs': 'export function add(a, b) { return a + b }\n',
    'tests/calc.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../calc.mjs'\ntest('add', () => assert.equal(add(1, 2), 3))\n",
  })
  t.after(() => cleanup(root))
  const head = commitFixture(root)

  const { call } = connect(root, 'race-check')
  const ov = call('project_overview')
  const task = call('task_start', {
    binding: ov.project.binding,
    title: '并发基线与开工验证',
    files: ['calc.mjs'],
    checks: [{ test: 'add', behavior: '两数相加返回正确和' }],
  })
  for (let i = 0; i < 200 && readAutoBaselineState(root)?.state === 'running'; i++) await wait(100)
  assert.ok(task.protectedCases.includes('add'), JSON.stringify(task.protectedCases))
  assert.equal(protectionFor(root)?.commit, head)
})
