import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'

const rule = {
  method: 'pay.mjs#pay',
  domains: [[0, 10000], [0, 12000]],
  perCallUs: 80,
  expect: ['max', 0, ['sub', '$0', ['floorDiv', ['mul', '$0', '$1'], 10000]]],
}

const goodImpl = 'export function pay(x, y) {\n  return Math.max(0, x - Math.floor(x * y / 10000))\n}\n'

function setupPay(t, extraFiles = {}, session = 'p410') {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/old.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('legacy', () => { assert.equal(1, 1) })\n",
    'pay.mjs': goodImpl,
    'e2e.behaviors.json': JSON.stringify({ payment: rule }),
    ...extraFiles,
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const service = createProjectService(session, { defaultView: 'compact' })
  service.bind([root])
  const overview = service.call('project_overview')
  const binding = overview.project.binding
  const call = (name, args = {}) => service.call(name, { binding, ...args })
  call('settings_update', {
    operationId: randomUUID(),
    revision: overview.revision,
    patch: { level: 4, taskRepair: true, mode: 'autonomous', repairLimit: 3 },
  })
  return { root, service, binding, call }
}

test('P0-1: 变更驱动测试在大域中精确捕获隐蔽联合分支与跨模块单边分支', t => {
  const { root, call } = setupPay(t)
  const started = call('task_start', {
    title: '支付优惠',
    files: ['pay.mjs'],
    checks: [{ test: 'payment', behavior: '扣减按万分比向下取整的优惠' }],
    methods: [{ id: 'pay.mjs#pay', purpose: '计算支付金额', output: '分', sideEffects: false }],
  })
  // 在 1.2 亿组合大域中注入极隐蔽内部故障，仅从 diff 提取可命中
  fs.writeFileSync(path.join(root, 'pay.mjs'),
    'export function pay(x, y) {\n  if (x === 173 && y === 420) return 0\n  return Math.max(0, x - Math.floor(x * y / 10000))\n}\n')
  const failed = call('task_verify', { revision: started.revision, view: 'repair' })
  assert.equal(failed.state, 'repairable')
  assert.equal(failed.failureKind, 'check-expectation')
  const full = call('task_get', { id: started.id, view: 'full' })
  assert.ok(full.added[0].behavior.diffMatched >= 1)
  assert.equal(full.added[0].behavior.riskTier, 'branch-change')
  assert.ok(full.history.at(-1).faultEvidence.some(f => f.args[0] === 173 && f.args[1] === 420))
})

test('P0-1 跨模块: sameAs 仅单模块存在隐蔽内部故障时亦被捕获', t => {
  const { root, call } = setupPay(t, {
    'ledger.mjs': 'export function post(x, y) {\n  return Math.max(0, x - Math.floor(x * y / 10000))\n}\n',
    'e2e.behaviors.json': JSON.stringify({
      payment: rule,
      posting: { method: 'ledger.mjs#post', sameAs: 'payment' },
    }),
  })
  const started = call('task_start', {
    title: '跨模块对账',
    files: ['pay.mjs', 'ledger.mjs'],
    checks: ['payment', 'posting'].map(test => ({ test, behavior: '扣减按万分比向下取整的优惠' })),
    methods: [
      { id: 'pay.mjs#pay', purpose: '支付金额', output: '分', sideEffects: false },
      { id: 'ledger.mjs#post', purpose: '入账金额', output: '分', sideEffects: false },
    ],
  })
  fs.writeFileSync(path.join(root, 'ledger.mjs'),
    'export function post(x, y) {\n  if (x === 412 && y === 777) return 1\n  return Math.max(0, x - Math.floor(x * y / 10000))\n}\n')
  const failed = call('task_verify', { revision: started.revision, view: 'repair' })
  assert.equal(failed.state, 'repairable')
  assert.deepEqual(failed.focus.map(f => f.test), ['posting'])
})

test('P0-2: 故障输入级历史保护跨提交重放且兄弟分支不串用，纠错文件不记为业务故障', t => {
  const { root, call } = setupPay(t, {
    'e2e.behaviors.json': JSON.stringify({ payment: rule, payment_v2: rule, payment_corr: rule }),
  })
  // 先建立基线并切出 feat-a 分支（C1），确保 round1 与兄弟分支 feat-b 不共享该提交
  call('baseline_prepare')
  execFileSync('git', ['checkout', '-b', 'feat-a'], { cwd: root, stdio: 'ignore' })
  execFileSync('git', ['commit', '--allow-empty', '-m', 'feat-a'], { cwd: root, stdio: 'ignore' })

  const round1 = call('task_start', {
    title: '第1轮修复',
    files: ['pay.mjs'],
    checks: [{ test: 'payment', behavior: '扣减按万分比向下取整的优惠' }],
    methods: [{ id: 'pay.mjs#pay', purpose: '支付金额', output: '分', sideEffects: false }],
  })
  fs.writeFileSync(path.join(root, 'pay.mjs'),
    'export function pay(x, y) {\n  if (x === 173 && y === 420) return 0\n  return Math.max(0, x - Math.floor(x * y / 10000))\n}\n')
  const red = call('task_verify', { revision: round1.revision, view: 'repair' })
  assert.equal(red.state, 'repairable')
  const fixed = call('task_repair', {
    id: round1.id,
    revision: red.revision,
    reason: 'remove special branch',
    edits: [{
      file: 'pay.mjs',
      before: '  if (x === 173 && y === 420) return 0\n',
      after: '',
    }],
  })
  assert.equal(fixed.state, 'verified')
  assert.equal(fixed.next, 'done')

  // 切出兄弟分支 feat-b（基于初始提交），验证兄弟分支不继承 feat-a 的故障输入
  fs.rmSync(path.join(root, 'tests/payment.test.mjs'))
  execFileSync('git', ['commit', '--allow-empty', '-m', 'round1'], { cwd: root, stdio: 'ignore' })
  execFileSync('git', ['checkout', '-b', 'feat-b', 'HEAD~2'], { cwd: root, stdio: 'ignore' })
  const sibTask = call('task_start', {
    title: '兄弟分支检查',
    files: ['pay.mjs'],
    checks: [{ test: 'payment2', behavior: '扣减按万分比向下取整的优惠' }],
    methods: [{ id: 'pay.mjs#pay', purpose: '支付金额', output: '分', sideEffects: false }],
  })
  assert.equal(sibTask.faultProtection, undefined)

  execFileSync('git', ['checkout', 'feat-a'], { cwd: root, stdio: 'ignore' })

  const round2 = call('task_start', {
    title: '第2轮回归重放',
    files: ['pay.mjs'],
    checks: [{ test: 'payment_v2', behavior: '扣减按万分比向下取整的优惠' }],
    methods: [{ id: 'pay.mjs#pay', purpose: '支付金额', output: '分', sideEffects: false }],
  })
  assert.deepEqual(round2.faultProtection, { inherited: 1 })
  // 构造不含 173/420 字面量的模糊条件（173 ^ 420 === 265），检验仅靠历史故障输入重放也能检出
  fs.writeFileSync(path.join(root, 'pay.mjs'),
    'export function pay(x, y) {\n  if ((x ^ y) === 265 && x + y === 593 && x < y) return 0\n  return Math.max(0, x - Math.floor(x * y / 10000))\n}\n')
  const replayFail = call('task_verify', { revision: round2.revision, view: 'repair' })
  assert.equal(replayFail.state, 'repairable')
  const full2 = call('task_get', { id: round2.id, view: 'full' })
  assert.ok(full2.added[0].behavior.faultReused >= 1)
})

test('P0-2 纠错隔离: 经过 task_correct_test 纠错的矩阵不计入业务故障历史', t => {
  const { root, call } = setupPay(t, {
    'e2e.behaviors.json': JSON.stringify({ payment_corr: rule }),
  }, 'p410-corr')
  const tCorr = call('task_start', {
    title: '手动矩阵纠错',
    files: ['pay.mjs'],
    checks: [{ test: 'payment_corr', behavior: '扣减按万分比向下取整的优惠' }],
    methods: [{ id: 'pay.mjs#pay', purpose: '支付金额', output: '分', sideEffects: false }],
  })
  const wrongVerify = call('task_verify', {
    id: tCorr.id,
    revision: tCorr.revision,
    matrix: { examples: [[[100, 500], 999]] },
  })
  assert.equal(wrongVerify.expectationReview.fromPlan, true)
  const corrected = call('task_correct_test', {
    id: tCorr.id,
    revision: wrongVerify.revision,
    file: wrongVerify.expectationReview.file,
    fromPlan: true,
    reason: '按规则纠正预期',
  })
  assert.equal(corrected.state, 'verified')

  fs.rmSync(path.join(root, wrongVerify.expectationReview.file))
  execFileSync('git', ['commit', '--allow-empty', '-m', 'corr'], { cwd: root, stdio: 'ignore' })
  const nextTask = call('task_start', {
    title: '后续任务',
    files: ['pay.mjs'],
    checks: [{ test: 'payment_corr', behavior: '扣减按万分比向下取整的优惠' }],
    methods: [{ id: 'pay.mjs#pay', purpose: '支付金额', output: '分', sideEffects: false }],
  })
  assert.equal(nextTask.faultProtection, undefined)
})

test('P0-3: 未注册测试诊断、单元素 edits、全视图省 id、重复失败压缩与 done 提示', t => {
  const { root, call, service } = setupPay(t, {
    'pay.mjs': 'export function pay(x, y) {\n  if (x === 10) return 999\n  return Math.max(0, x - Math.floor(x * y / 10000))\n}\n',
  })
  const started = call('task_start', {
    title: '修复支付',
    files: ['pay.mjs'],
    checks: [{ test: 'payment', behavior: '扣减按万分比向下取整的优惠' }],
    methods: [{ id: 'pay.mjs#pay', purpose: '支付金额', output: '分', sideEffects: false }],
  })

  // 默认 compact 视图省略 id 验证（无 requestId/reuseRunId）
  const gotCompact = call('task_get')
  assert.equal(gotCompact.id, started.id)
  const failed = call('task_verify', { revision: started.revision })
  assert.equal(failed.state, 'repairable')

  // 仍保留带 requestId/reuseRunId 必须显式 id 的契约
  assert.throws(() => call('task_verify', { revision: failed.revision, requestId: 'req-1' }), e => e.details?.code === 'missing-field')

  // 新建未注册正式 test() 的文件，验证诊断精确提示
  fs.writeFileSync(path.join(root, 'tests/helper.test.mjs'), 'export const x = 1\n')
  const brief = call('task_get', { view: 'repair' })
  assert.equal(brief.reason, 'snapshot-changed')
  assert.equal(brief.next, 'fix-test-file')
  assert.equal(brief.diagnostic.issue, 'unregistered-test-file')
  assert.throws(() => call('task_repair', {
    id: started.id,
    revision: failed.revision,
    reason: 'fix',
    edits: [{ file: 'pay.mjs', before: 'if (x === 10) return 999\n', after: '' }],
  }), e => e.details?.code === 'snapshot-changed' && e.details?.recovery?.diagnostic?.issue === 'unregistered-test-file')

  // 补齐正式用例后，连续两次同样失败返回紧凑 repeatFailure
  fs.rmSync(path.join(root, 'tests/helper.test.mjs'))
  const failed2 = call('task_verify', { revision: failed.revision })
  assert.equal(failed2.repeatFailure.count, 2)
  assert.equal(failed2.next, 'task_repair')
  assert.ok(JSON.stringify(failed2).length < JSON.stringify(failed).length)

  // 单元素 edits + requestId 幂等成功修复
  const done = call('task_repair', {
    id: started.id,
    revision: failed2.revision,
    requestId: 'single-edit-1',
    reason: 'remove bogus guard',
    edits: [{ file: 'pay.mjs', before: '  if (x === 10) return 999\n', after: '' }],
  })
  assert.equal(done.state, 'verified')
  assert.equal(done.next, 'done')

  // 过期版本返回当前状态和下一步
  assert.throws(() => call('task_verify', { id: started.id, revision: 1 }),
    e => e.details?.code === 'stale-revision' && e.details?.recovery?.currentRevision === done.revision && e.details?.recovery?.next === 'done')
  assert.throws(() => service.call('task_verify', { revision: 1 }),
    e => e.details?.code === 'missing-field' && e.details?.recovery?.tool === 'project_overview')
})

test('P0-4: 仅注释变更降档预算并保留 anchors，分支变更维持 1024 预算', t => {
  const { root, call } = setupPay(t, {
    'helper.mjs': 'export function calc(x, y) {\n  return x + y\n}\n',
    'e2e.behaviors.json': JSON.stringify({
      calc_check: {
        method: 'helper.mjs#calc',
        domains: [[0, 10000], [0, 12000]],
        perCallUs: 80,
        anchors: [[42, 84]],
        expect: ['add', '$0', '$1'],
      },
    }),
  })
  const t1 = call('task_start', {
    title: '注释调整',
    files: ['helper.mjs'],
    checks: [{ test: 'calc_check', behavior: '两数相加' }],
    methods: [{ id: 'helper.mjs#calc', purpose: '求和', output: '和', sideEffects: false }],
  })
  fs.writeFileSync(path.join(root, 'helper.mjs'), '// 补充注释\nexport function calc(x, y) {\n  return x + y\n}\n')
  const ok1 = call('task_verify', { revision: t1.revision })
  assert.equal(ok1.state, 'verified')
  const full1 = call('task_get', { id: t1.id, view: 'full' })
  assert.equal(full1.added[0].behavior.riskTier, 'docs-comments')
  assert.equal(full1.added[0].behavior.count, 128)
  assert.ok(fs.readFileSync(path.join(root, full1.added[0].file), 'utf8').includes('[42,84]'))

  // 分支改动保持 1024 预算
  const { root: root2, call: call2 } = setupPay(t, {
    'helper.mjs': 'export function calc(x, y) {\n  return x + y\n}\n',
    'e2e.behaviors.json': JSON.stringify({
      calc_check: {
        method: 'helper.mjs#calc',
        domains: [[0, 10000], [0, 12000]],
        perCallUs: 80,
        anchors: [[42, 84]],
        expect: ['add', '$0', '$1'],
      },
    }),
  }, 'p410-branch')
  const t2 = call2('task_start', {
    title: '分支修改',
    files: ['helper.mjs'],
    checks: [{ test: 'calc_check', behavior: '两数相加' }],
    methods: [{ id: 'helper.mjs#calc', purpose: '求和', output: '和', sideEffects: false }],
  })
  fs.writeFileSync(path.join(root2, 'helper.mjs'), 'export function calc(x, y) {\n  if (x === 99) return 0\n  return x + y\n}\n')
  const fail2 = call2('task_verify', { revision: t2.revision })
  assert.equal(fail2.state, 'repairable')
  const full2 = call2('task_get', { id: t2.id, view: 'full' })
  assert.equal(full2.added[0].behavior.riskTier, 'branch-change')
  assert.equal(full2.added[0].behavior.count, 1024)
})

test('P1: 项目控制台总览暴露 faultProtection 与 taskFlow.trend，HTML 展示 4.10 字段', t => {
  const { root, call } = setupPay(t)
  const r1 = call('task_start', {
    title: '第1轮',
    files: ['pay.mjs'],
    checks: [{ test: 'payment', behavior: '扣减万分比优惠' }],
    methods: [{ id: 'pay.mjs#pay', purpose: '支付金额', output: '分', sideEffects: false }],
  })
  fs.writeFileSync(path.join(root, 'pay.mjs'),
    'export function pay(x, y) {\n  if (x === 173 && y === 420) return 0\n  return Math.max(0, x - Math.floor(x * y / 10000))\n}\n')
  const red = call('task_verify', { revision: r1.revision })
  call('task_repair', {
    id: r1.id,
    revision: red.revision,
    reason: 'fix',
    edits: [{ file: 'pay.mjs', before: '  if (x === 173 && y === 420) return 0\n', after: '' }],
  })
  fs.rmSync(path.join(root, 'tests/payment.test.mjs'))
  execFileSync('git', ['commit', '--allow-empty', '-m', 'r1'], { cwd: root, stdio: 'ignore' })
  call('task_start', {
    title: '第2轮',
    files: ['pay.mjs'],
    checks: [{ test: 'payment', behavior: '扣减万分比优惠' }],
    methods: [{ id: 'pay.mjs#pay', purpose: '支付金额', output: '分', sideEffects: false }],
  })

  const overview = call('project_overview', { view: 'full' })
  assert.deepEqual(overview.task.faultProtection, { inherited: 1 })
  assert.ok(overview.taskFlow.trend.avgMs >= 0)
  assert.ok(overview.taskFlow.trend.p95Ms >= 0)
  assert.ok(overview.taskFlow.trend.byTool.task_start >= 2)

  const html = fs.readFileSync(new URL('../../e2e-suite/mcp/project.html', import.meta.url), 'utf8')
  for (const label of ['继承历史故障输入', '捕获精确故障输入', '变更驱动新增输入', '历史故障输入重放', '单次耗时 均值 / P95']) {
    assert.ok(html.includes(label), 'missing UI label: ' + label)
  }
})
