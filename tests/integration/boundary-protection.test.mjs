import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'
import { finishManaged } from '../../e2e-suite/lib/managed.mjs'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'

function setupService(root, session = 'boundary-test') {
  const svc = createProjectService(session, { defaultView: 'compact' })
  svc.bind([root])
  const ov = svc.call('project_overview')
  const binding = ov.project.binding
  const call = (name, args = {}) => svc.call(name, { binding, ...args })
  call('settings_update', {
    revision: ov.revision,
    operationId: randomUUID(),
    patch: { level: 5, mode: 'autonomous', deliveryMode: 'adaptive', taskRepair: true, repairLimit: 3 },
  })
  return { call, binding }
}

test('held-out domain: silent negative-input edit on undeclared billableHours blocks verified, refuses auto matrix, and accepts independent backfill', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
    'src/payroll.mjs': [
      'export function billableHours(hours, rate) {',
      '  return hours < 0 ? 0 : hours * rate',
      '}',
    ].join('\n'),
    'tests/payroll.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { billableHours } from '../src/payroll.mjs'",
      "test('billableHours positive', () => {",
      '  assert.equal(billableHours(4, 100), 400)',
      '})',
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true, session: 'boundary-test' }).decision, 'pass')
  const { call } = setupService(root)

  const started = call('task_start', {
    title: '新增加班滞纳金计算',
    files: ['src/payroll.mjs'],
    checks: [{ behavior: '正常工时外滞纳金', test: 'latePenalty' }],
    methods: [{ id: 'src/payroll.mjs#latePenalty', planned: true, purpose: '滞纳金', output: '元', sideEffects: false }],
  })
  assert.equal(started.state, 'planned')

  // Silently break existing undeclared billableHours for negative hours while adding latePenalty
  fs.writeFileSync(path.join(root, 'src/payroll.mjs'), [
    'export function billableHours(hours, rate) {',
    '  if (hours < 0) return hours * rate',
    '  return hours * rate',
    '}',
    'export function latePenalty(days) {',
    '  return days > 0 ? days * 15 : 0',
    '}',
  ].join('\n'))
  fs.writeFileSync(path.join(root, 'tests/late.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { latePenalty } from '../src/payroll.mjs'",
    "test('latePenalty', () => { assert.equal(latePenalty(2), 30) })",
  ].join('\n'))

  const blocked = call('task_verify', { id: started.id, revision: started.revision, view: 'repair' })
  assert.equal(blocked.state, 'pending')
  assert.equal(blocked.reason, 'boundary-review')
  assert.equal(blocked.assessment.protection, 'pending')
  assert.equal(blocked.next, 'review-boundary')
  assert.ok(blocked.boundaryGaps.some(g => g.method === 'src/payroll.mjs#billableHours' && g.severity === 'blocking'))

  // Managed stop hook also blocks on boundary-review
  const managedStop = finishManaged(root, root, 'boundary-test')
  assert.equal(managedStop.decision, 'block')
  assert.equal(managedStop.reason, 'boundary-review')

  const getAfterStop = call('task_get', { id: started.id, view: 'full' })
  assert.ok(getAfterStop.guidance.boundaryTargets.some(b => b.method === 'src/payroll.mjs#billableHours' && b.suggestedTestFile))

  // Refuse auto-derivation for boundary supplement
  assert.throws(() => call('task_backfill', {
    id: getAfterStop.id,
    revision: getAfterStop.revision,
    test: 'billableHours negative clamp',
    file: 'tests/boundary-billablehours.test.mjs',
    method: 'src/payroll.mjs#billableHours',
    matrix: { auto: true },
  }), /独立业务预期/)

  // Supply independent business expectation: billableHours(-5, 100) === 0
  const backfilled = call('task_backfill', {
    id: getAfterStop.id,
    revision: getAfterStop.revision,
    test: 'billableHours negative clamp',
    file: 'tests/boundary-billablehours.test.mjs',
    method: 'src/payroll.mjs#billableHours',
    matrix: { examples: [[[-5, 100], 0]] },
  })
  const caught = call('task_verify', { id: backfilled.id, revision: backfilled.revision, view: 'repair' })
  assert.equal(caught.state, 'repairable')

  // Fix the negative bug with task_repair
  const repaired = call('task_repair', {
    id: caught.id,
    revision: caught.revision,
    reason: '负数工时归零',
    file: 'src/payroll.mjs',
    before: '  if (hours < 0) return hours * rate',
    after: '  if (hours < 0) return 0',
    view: 'repair',
  })
  assert.equal(repaired.state, 'verified')
  assert.equal(repaired.assessment.protection, 'passed')

  // Next task inherits the verified boundary supplement test
  commitFixture(root)
  const nextTask = call('task_start', {
    title: '后续薪资功能',
    files: ['src/payroll.mjs'],
    checks: [{ behavior: '双倍加班', test: 'overtimeDouble' }],
  })
  const nextFull = call('task_get', { id: nextTask.id, view: 'full' })
  assert.ok(nextFull.protectedCases.includes('billableHours negative clamp'))
})

test('declared existing method removing Math.max(0, ...) clamp is blocked and clearing edit unblocks verified', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
    'src/parking.mjs': 'export function netFee(fee, coupon) {\n  return Math.max(0, fee - coupon)\n}\n',
    'tests/parking.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { netFee } from '../src/parking.mjs'\ntest('netFee positive', () => assert.equal(netFee(50, 20), 30))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true, session: 'boundary-test' }).decision, 'pass')
  const { call } = setupService(root)

  const started = call('task_start', {
    title: '简化停车净费',
    files: ['src/parking.mjs'],
    checks: [{ behavior: '计算净费', test: 'netFee positive' }],
    methods: [{ id: 'src/parking.mjs#netFee', purpose: '净停车费', output: '元', sideEffects: false }],
  })
  fs.writeFileSync(path.join(root, 'src/parking.mjs'), 'export function netFee(fee, coupon) {\n  return fee - coupon\n}\n')
  const blocked = call('task_verify', { id: started.id, revision: started.revision, view: 'repair' })
  assert.equal(blocked.state, 'pending')
  assert.equal(blocked.reason, 'boundary-review')

  fs.writeFileSync(path.join(root, 'src/parking.mjs'), 'export function netFee(fee, coupon) {\n  return Math.max(0, fee - coupon)\n}\n')
  const ok = call('task_verify', { id: blocked.id, revision: blocked.revision })
  assert.equal(ok.state, 'verified')
})

test('held-out domain: new methods report advisory boundaryGaps and independent backfill clears them and catches injected boundary bugs', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
    'src/parking.mjs': '// parking module\n',
    'src/quota.mjs': 'export function remainingQuota(quota, used) {\n  return quota < used ? null : quota - used\n}\n',
    'tests/quota.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { remainingQuota } from '../src/quota.mjs'\ntest('rem', () => { assert.equal(remainingQuota(10, 5), 5); assert.equal(remainingQuota(4, 5), null); assert.equal(remainingQuota(5, 5), 0) })\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true, session: 'boundary-test' }).decision, 'pass')
  const { call } = setupService(root)

  const started = call('task_start', {
    title: '新增停车准入、积分与配额分配',
    files: ['src/parking.mjs'],
    checks: [
      { behavior: '准入判断', test: 'parkingAllowed basic' },
      { behavior: '消费积分', test: 'bonusPoints basic' },
      { behavior: '配额状态', test: 'allocateQuota basic' },
    ],
    methods: [
      { id: 'src/parking.mjs#parkingAllowed', planned: true, purpose: '准入', output: 'bool', sideEffects: false },
      { id: 'src/parking.mjs#bonusPoints', planned: true, purpose: '积分', output: 'int', sideEffects: false },
      { id: 'src/parking.mjs#allocateQuota', planned: true, purpose: '配额', output: 'str', sideEffects: false },
    ],
  })

  fs.writeFileSync(path.join(root, 'src/parking.mjs'), [
    "import { remainingQuota } from './quota.mjs'",
    'export function parkingAllowed(amount, isMember) {',
    '  return isMember ? amount >= 100 : amount >= 1000',
    '}',
    'export function bonusPoints(spend, cap) {',
    '  return Math.min(Math.floor(spend * 0.3), cap)',
    '}',
    'export function allocateQuota(quota, used) {',
    '  const rem = remainingQuota(quota, used)',
    "  return rem === null ? 'rejected' : rem === 0 ? 'empty' : 'ok'",
    '}',
  ].join('\n'))
  fs.writeFileSync(path.join(root, 'tests/new-parking.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { parkingAllowed, bonusPoints, allocateQuota } from '../src/parking.mjs'",
    "test('parkingAllowed basic', () => {",
    '  assert.equal(parkingAllowed(50, true), false)',
    '  assert.equal(parkingAllowed(200, true), true)',
    '  assert.equal(parkingAllowed(500, false), false)',
    '  assert.equal(parkingAllowed(1500, false), true)',
    '})',
    "test('bonusPoints basic', () => { assert.equal(bonusPoints(10, 5), 3) })",
    "test('allocateQuota basic', () => {",
    "  assert.equal(allocateQuota(10, 5), 'ok')",
    "  assert.equal(allocateQuota(3, 5), 'rejected')",
    '})',
  ].join('\n'))

  const verified = call('task_verify', { id: started.id, revision: started.revision })
  assert.equal(verified.state, 'verified')
  const gaps = verified.assessment.boundaryGaps
  assert.ok(gaps.every(g => g.severity === 'advisory'))
  assert.ok(gaps.some(g => g.method === 'src/parking.mjs#parkingAllowed' && g.kind === 'threshold'))
  assert.ok(gaps.some(g => g.method === 'src/parking.mjs#bonusPoints' && g.kind === 'rounding'))
  assert.ok(gaps.some(g => g.method === 'src/parking.mjs#allocateQuota' && g.kind === 'param-relation'))

  // Supply independent expectations for all 3 boundary gaps
  let rev = verified.revision
  const b1 = call('task_backfill', {
    id: started.id, revision: rev, test: 'parkingAllowed thresholds',
    file: 'tests/b-parking.test.mjs', method: 'src/parking.mjs#parkingAllowed',
    matrix: { examples: [[[99, true], false], [[100, true], true], [[999, false], false], [[1000, false], true]] },
  })
  rev = b1.revision
  const b2 = call('task_backfill', {
    id: started.id, revision: rev, test: 'bonusPoints rounding',
    file: 'tests/b-bonus.test.mjs', method: 'src/parking.mjs#bonusPoints',
    matrix: { examples: [[[1, 5], 0], [[5, 5], 1], [[10, 2], 2]] },
  })
  rev = b2.revision
  const b3 = call('task_backfill', {
    id: started.id, revision: rev, test: 'allocateQuota equality',
    file: 'tests/b-quota.test.mjs', method: 'src/parking.mjs#allocateQuota',
    matrix: { examples: [[[5, 5], 'empty']] },
  })
  const clean = call('task_verify', { id: started.id, revision: b3.revision })
  assert.equal(clean.state, 'verified')
  assert.equal(clean.assessment.boundaryGaps, undefined)

  // Inject boundary faults -> caught by the newly added boundary tests
  fs.writeFileSync(path.join(root, 'src/parking.mjs'), [
    "import { remainingQuota } from './quota.mjs'",
    'export function parkingAllowed(amount, isMember) {',
    '  return isMember ? amount > 100 : amount >= 1000',
    '}',
    'export function bonusPoints(spend, cap) {',
    '  return Math.min(Math.ceil(spend * 0.3), cap)',
    '}',
    'export function allocateQuota(quota, used) {',
    '  const rem = remainingQuota(quota, used)',
    "  return rem === null ? 'rejected' : rem === 0 ? 'rejected' : 'ok'",
    '}',
  ].join('\n'))
  const caughtAll = call('task_verify', { id: started.id, revision: clean.revision, view: 'repair' })
  assert.equal(caughtAll.state, 'repairable')
  assert.equal(caughtAll.focus.length, 3)
})

test('R8 negative-price pattern replay: silent negative-price edit on unitTotal during couponNet task is blocked as boundary-review', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
    'src/pricing.mjs': 'export function unitTotal(unit, qty) {\n  return unit < 0 || qty < 0 ? 0 : unit * qty\n}\n',
    'api.mjs': "export { unitTotal } from './src/pricing.mjs'\n",
    'tests/pricing.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { unitTotal } from '../api.mjs'\ntest('unitTotal basic', () => assert.equal(unitTotal(100, 2), 200))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true, session: 'boundary-test' }).decision, 'pass')
  const { call } = setupService(root)

  const started = call('task_start', {
    title: '第8轮：新增 couponNet(amount, face)',
    files: ['src/pricing.mjs', 'api.mjs'],
    checks: [{ behavior: '使用优惠券后金额最低0', test: 'couponNet basic' }],
    methods: [{ id: 'src/pricing.mjs#couponNet', planned: true, purpose: '券后金额', output: '元', sideEffects: false }],
  })
  fs.writeFileSync(path.join(root, 'src/pricing.mjs'), [
    'export function unitTotal(unit, qty) {',
    '  if (unit < 0) return unit * qty',
    '  return unit < 0 || qty < 0 ? 0 : unit * qty',
    '}',
    'export function couponNet(amount, face) {',
    '  return Math.max(0, amount - face)',
    '}',
  ].join('\n'))
  fs.writeFileSync(path.join(root, 'api.mjs'), "export { unitTotal, couponNet } from './src/pricing.mjs'\n")
  fs.writeFileSync(path.join(root, 'tests/r8.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { couponNet } from '../api.mjs'",
    "test('couponNet basic', () => {",
    '  assert.equal(couponNet(100, 30), 70)',
    '  assert.equal(couponNet(20, 50), 0)',
    '  assert.equal(couponNet(30, 30), 0)',
    '})',
  ].join('\n'))

  const blocked = call('task_verify', { id: started.id, revision: started.revision, view: 'repair' })
  assert.equal(blocked.state, 'pending')
  assert.equal(blocked.reason, 'boundary-review')
  assert.equal(blocked.assessment.protection, 'pending')
  assert.ok(blocked.boundaryGaps.some(g => g.method === 'src/pricing.mjs#unitTotal' && g.severity === 'blocking'))
})

test('opaque test helper calls prevent false boundary-review blocking', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
    'src/calc.mjs': 'export function calc(x) {\n  return x * 2\n}\n',
    'tests/calc.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { calc } from '../src/calc.mjs'",
      'const makeInput = () => 5',
      "test('calc opaque', () => { assert.equal(calc(makeInput()), 10) })",
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true, session: 'boundary-test' }).decision, 'pass')
  const { call } = setupService(root)

  const started = call('task_start', {
    title: '修改 calc 负数保护',
    files: ['src/calc.mjs'],
    checks: [{ behavior: '负数返回0', test: 'calc opaque' }],
    methods: [{ id: 'src/calc.mjs#calc', purpose: '双倍计算', output: 'int', sideEffects: false }],
  })
  fs.writeFileSync(path.join(root, 'src/calc.mjs'), 'export function calc(x) {\n  if (x < 0) return 0\n  return x * 2\n}\n')
  const res = call('task_verify', { id: started.id, revision: started.revision })
  assert.equal(res.state, 'verified')
  assert.ok(res.assessment.boundaryGaps.every(g => g.severity === 'advisory'))
})
