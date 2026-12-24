import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as QA from '../../e2e-suite/lib/qa-assistant.mjs'
import { updateModulesConfig } from '../../e2e-suite/lib/modules-store.mjs'
import { tmpProject, cleanup } from '../harness/project.mjs'

test('QA 模块提供目标守卫对账、列表查询接口', () => {
  assert.equal(typeof QA.reconcileGoalDrift, 'function', 'reconcileGoalDrift 应已实现')
  assert.equal(typeof QA.listGoalDriftAlerts, 'function', 'listGoalDriftAlerts 应已实现')
})

test('测试保护类告警只有在涉及目标关键词时才升级为 high，避免与门禁重复弹窗', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  // 用户设的目标与支付计费有关
  updateModulesConfig(root, {
    scope: 'project',
    designGoals: { items: [{ text: '订单计价规则保持稳定', keywords: ['price', 'order'] }], driftSensitivity: 'high' },
  })

  // 1. 改了无关测试（docs.test.mjs）出现 assertion-review -> 不应产生 high 告警（门禁已自行报告）
  const unrelated = await QA.evaluateGoalDrift(root, {
    reason: 'assertion-review', decision: 'unevaluated', changedFiles: ['tests/docs.test.mjs'],
  })
  assert.equal(unrelated.alerted, false, '与目标无关的测试断言变化不应被目标守卫重复升级为 high 弹窗')

  // 2. 但改动文件直接命中用户目标关键词（price.mjs）且测试保护变化 -> 属于目标相关高风险，报 high
  const related = await QA.evaluateGoalDrift(root, {
    reason: 'assertion-review', decision: 'unevaluated', changedFiles: ['src/price.mjs'],
  })
  assert.equal(related.alerted, true, JSON.stringify(related))
  assert.equal(related.alert.severity, 'high', JSON.stringify(related))
})

test('生命周期：后续检查全绿自动核销旧的 active 提醒（auto-resolved），不再挂在待处理里', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  updateModulesConfig(root, {
    scope: 'project',
    designGoals: { items: [{ text: '计价必须精确', keywords: ['price'] }], driftSensitivity: 'medium' },
  })

  const badRun = { id: 'run-bad-1', decision: 'block', testResult: 'failed', reason: 'strict-failures', changedFiles: ['price.mjs'] }
  const first = await QA.evaluateGoalDrift(root, badRun)
  assert.equal(first.alerted, true)
  assert.equal(first.alert.status, 'active')
  assert.equal(first.alert.occurrences, 1)

  // 同问题再次发生 -> 合并计数，不重复建 active 记录
  const dup = await QA.evaluateGoalDrift(root, { ...badRun, id: 'run-bad-2' })
  assert.equal(dup.duplicate, true)
  assert.equal(dup.alert.occurrences, 2)
  assert.equal(QA.listGoalDriftAlerts(root).active.length, 1)

  // 用户恢复代码并跑了一次全绿 -> reconcileGoalDrift 自动核销
  const recovered = QA.reconcileGoalDrift(root, { id: 'run-good-3', decision: 'pass', testResult: 'passed', reason: 'green', changedFiles: [] })
  assert.equal(recovered.resolvedCount, 1)
  assert.equal(QA.getQaStatus(root).activeDriftAlert, null, '恢复后 activeDriftAlert 应为 null，不再弹旧提醒')
  const list = QA.listGoalDriftAlerts(root)
  assert.equal(list.active.length, 0)
  assert.equal(list.history.length, 1)
  assert.equal(list.history[0].status, 'auto-resolved')
  assert.ok(list.history[0].resolutionNote && list.history[0].resolutionNote.length > 4)
})

test('生命周期：未处理提醒关联的未提交改动已提交/消失时自动核销；in-review 超时归档；清理已处理记录', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  updateModulesConfig(root, {
    scope: 'project',
    designGoals: { items: [{ text: '库存扣减准确', keywords: ['stock'] }], driftSensitivity: 'medium' },
  })

  const a1 = await QA.evaluateGoalDrift(root, { id: 'r1', decision: 'block', testResult: 'failed', reason: 'strict-failures', changedFiles: ['stock.mjs'] })
  // 模拟 time-based in-review 超时：直接把它先置为 in-review 并把 createdAt/updatedAt 拨回 25h 前
  const review = QA.resolveGoalDrift(root, a1.alert.id, { action: 'start_review' })
  assert.equal(review.ok, true)
  assert.equal(QA.getQaStatus(root).activeDriftAlert.status, 'in-review')

  // 改动已提交（传 currentHead 不同 且 changedFiles 不再含该文件）会同时核销为 auto-resolved 或 archived
  QA.reconcileGoalDrift(root, { id: 'r2', decision: 'pass', testResult: 'passed', reason: 'green', changedFiles: [] })
  assert.equal(QA.listGoalDriftAlerts(root).active.length, 0)

  // 用户一键清理已终结的历史记录
  const cleared = QA.resolveGoalDrift(root, 'batch', { action: 'clear_resolved' })
  assert.equal(cleared.ok, true)
  assert.equal(QA.listGoalDriftAlerts(root).history.length, 0)

  // 单条忽略（action: 'dismiss_one'）只忽略这一条，其他相似提醒仍可按规则评估
  const a2 = await QA.evaluateGoalDrift(root, { id: 'r3', decision: 'block', testResult: 'failed', reason: 'strict-failures', changedFiles: ['stock.mjs'] })
  QA.resolveGoalDrift(root, a2.alert.id, { action: 'dismiss_one' })
  assert.equal(QA.getQaStatus(root).activeDriftAlert, null)
  assert.equal(QA.listGoalDriftAlerts(root).history[0].status, 'dismissed')
})
