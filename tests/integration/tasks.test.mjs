import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { capabilities, changeSettings, defaults, settingsFor, runDetail } from '../../e2e-suite/lib/project-store.mjs'
import { randomUUID } from 'node:crypto'

const original = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { total } from '../price.mjs'\ntest('regular',()=>assert.equal(total(2),60))\n"
const source = 'export const total = (qty) => qty * 30\n'
const green = 'qty >= 3 ? qty * 25 : qty * 30'
const method = { id: 'price.mjs#total', purpose: '计算总价', output: '元', sideEffects: false }
const spec = { title: '批量折扣', checks: [{ behavior: '三件合计 75 元', test: 'bulk' }], files: ['price.mjs'], methods: [method] }
const example = { method: method.id, file: 'tests/unit/bulk.test.mjs', test: 'bulk', args: [3], expected: 75 }
const fix = { failure: 'regular', file: 'price.mjs', before: 'qty * 25', after: green, reason: '保留原价，仅满三件优惠' }
function fixture(t, policy = {}) {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'price.mjs': source, 'tests/old.test.mjs': original })
  t.after(() => cleanup(root))
  commitFixture(root)
  const service = createProjectService('a')
  service.bind([root])
  const { binding } = service.call('project_overview').project
  const call = (name, args = {}) => service.call(name, { binding, ...args })
  const update = patch => changeSettings(root, 'a', {
    revision: settingsFor(root, 'a').revision, operationId: randomUUID(), patch })
  update({ level: 4, mode: 'autonomous', taskRepair: true, ...policy })
  const write = (value, file = 'price.mjs') => fs.writeFileSync(path.join(root, file), value)
  let task
  const step = (name, args) => {
    const ref = task ? { id: task.id, revision: task.revision } : {}
    task = call('task_' + name, { ...ref, ...args })
    return task
  }
  return { root, call, write, step, update }
}

test('两个功能共用计价方法，补测通过但原价回归，限定补丁后两者通过且旧断言不变', t => {
  const { root, call, write, step } = fixture(t)
  const assets = call('task_assets', { query: 'total' })
  assert.deepEqual(assets.methods[0].callers, ['tests/old.test.mjs'])
  const start = step('start', spec)
  assert.deepEqual(start.protectedCases, ['regular'])
  assert.equal(start.level, 4)
  assert.equal(call('project_overview').capabilities.level, 4)
  assert.throws(() => step('backfill', { ...example, file: '../over.test.mjs' }))
  assert.throws(() => step('backfill', { ...example, file: 'tests/old.test.mjs' }), /仅可新增/)
  const added = step('backfill', example)
  assert.throws(() => step('backfill', example), /未覆盖/)
  assert.throws(() => call('task_verify', { id: start.id, revision: start.revision }), /已变化/)
  const red = step('verify')
  assert.deepEqual(red.history[0].related, ['bulk'])
  write(source.replace('qty * 30', 'qty * 25'))
  const regression = step('verify')
  assert.equal(regression.state, 'repairable', JSON.stringify(regression))
  assert.equal(regression.checks[0].status, 'passed')
  assert.deepEqual(regression.history[1].regressions, ['regular'])
  assert.throws(() => step('repair', { ...fix, file: added.added[0].file }), /范围/)
  assert.throws(() => step('repair', { ...fix, failure: 'other' }), /关联/)
  const done = step('repair', fix)
  assert.equal(done.state, 'verified', JSON.stringify(done))
  assert.equal(done.attempts, 1)
  assert.equal(done.history.length, 3)
  const initialFail = runDetail(root, done.history[0].runId)
  assert.equal(initialFail.taskId, done.id)
  assert.deepEqual(initialFail.failing, ['bulk'])
  assert.deepEqual(runDetail(root, done.history[2].runId).passed.sort(), ['bulk', 'regular'])
  assert.equal(fs.readFileSync(path.join(root, 'tests/old.test.mjs'), 'utf8'), original)
  assert.deepEqual(call('task_assets').methods[0].callers.sort(), ['tests/old.test.mjs', 'tests/unit/bulk.test.mjs'])
  assert.equal(call('task_get', { id: done.id }).methods[0].verifiedRun, done.history[2].runId)
  assert.equal(call('project_overview').task.state, 'verified')
  const different = createProjectService('another-session')
  different.bind([root])
  const binding = different.call('project_overview').project.binding
  assert.equal(different.call('task_assets', { binding, query: '计算总价' }).methods[0].verifiedRun, done.history[2].runId)
  fs.writeFileSync(path.join(root, 'price.mjs'), source)
  assert.equal(different.call('task_assets', { binding, query: 'total' }).methods[0].verifiedRun, undefined)
})

test('L3 补测受限，未执行的验收项、缺失清理证据与被改动的原测试不能验收', t => {
  const { write, step, update, call } = fixture(t, { level: 3, taskRepair: false, autoRepair: true })
  assert.throws(() => step('start', { ...spec, methods: [{ ...method, sideEffects: '写入缓存' }] }), /清理/)
  assert.throws(() => step('start', { ...spec, methods: [{ ...method, sideEffects: '写入缓存', cleanup: '退出进程释放缓存' }] }),
    e => e.details.code === 'unknown-cleanup-test')
  const start = step('start', { ...spec, checks: [...spec.checks,{behavior:'清理缓存',test:'cache cleared'}],
    methods: [{ ...method, sideEffects: '写入缓存', cleanup: 'cache cleared', cleanupNote:'退出进程释放缓存' }] })
  assert.equal(start.level, 3)
  assert.equal(call('project_overview').capabilities.autoRepair, false)
  assert.throws(() => step('backfill', example), /副作用/)
  const pending = step('verify')
  assert.equal(pending.reason, 'missing-evidence')
  assert.deepEqual(pending.history[0].missing, ['bulk', 'cache cleared'])
  update({ level: 4, taskRepair: true })
  assert.throws(() => step('repair', fix), /未授权/)
  write(original.replace('assert.equal(total(2),60)', 'true'), 'tests/old.test.mjs')
  assert.throws(() => step('verify'), /受保护测试/)
})

test('连续两次无改善停止，预算耗尽不能通过多次验证重置', t => {
  const { write, step } = fixture(t)
  step('start', spec)
  step('backfill', example)
  write(source.replace('qty * 30', 'qty * 25'))
  step('verify')
  const a = step('repair', { ...fix, after: 'qty * 25 + 0' })
  assert.equal(a.stalled, 1)
  const b = step('repair', { ...fix, before: '25 + 0', after: '25 - 0' })
  assert.equal(b.reason, 'no-improvement')
  assert.equal(b.attempts, 2)
  assert.throws(() => step('repair', fix), /预算/)
  assert.equal(step('verify').reason, 'no-improvement')
})

test('原有无关失败只记录，不授权自动改动；项目内旧测试禁止加入修复范围', t => {
  const { root, step } = fixture(t)
  fs.writeFileSync(path.join(root, 'tests/unrelated.test.mjs'), "import test from 'node:test'; test('unrelated',()=>{throw Error('existing')})")
  commitFixture(root)
  assert.throws(() => step('start', { ...spec, files: ['tests/old.test.mjs'] }), /实现文件/)
  step('start', { ...spec, checks: [{ behavior: '原价', test: 'regular' }] })
  const pending = step('verify')
  assert.equal(pending.reason, 'unrelated-failures')
  assert.equal(pending.state,'completed-with-history')
  assert.equal(pending.assessment.health,'failed')
  assert.equal(pending.assessment.requirements,'passed')
  assert.deepEqual(pending.assessment.historical,['unrelated'])
  assert.deepEqual(pending.history[0].unrelated, ['unrelated'])
  assert.throws(() => step('repair', { ...fix, failure: 'unrelated' }), /关联失败/)
})

test('共享配置和旧预览偏好不能单独授权写入，关闭任务补测后只能手动验证', t => {
  const layers = { defaults, global: { taskRepair: true }, shared: { level: 4, mode: 'autonomous' } }
  const effective = capabilities({ ...defaults, ...layers.global, ...layers.shared }, true, true, layers)
  assert.equal(effective.level, 3)
  assert.equal(effective.autoRepair, false)
  const { root, step, call } = fixture(t, { level: 2, mode: 'automatic', taskRepair: false, autoRepair: true })
  fs.mkdirSync(path.join(root,'.e2e-suite'))
  fs.writeFileSync(path.join(root,'.e2e-suite/config.json'), JSON.stringify({
    schemaVersion: 1, autonomy: { level: 4, mode: 'autonomous' } }))
  commitFixture(root)
  const task = step('start', spec)
  assert.equal(task.level, 2)
  assert.equal(call('project_overview').capabilities.level, 2)
  assert.throws(() => step('backfill', example), /L3/)
  assert.equal(step('verify').reason, 'missing-evidence')
  assert.equal(fs.existsSync(path.join(root,example.file)), false)
})

test('修复前复核源文件和最新配置，次数封顶，跨会话与跨项目不可混用', t => {
  const { root, write, step, update } = fixture(t, { repairLimit: 1 })
  const task = step('start', spec)
  const other = createProjectService('b')
  other.bind([root])
  const { binding } = other.call('project_overview').project
  assert.throws(() => other.call('task_get', { binding, id: task.id }), /会话/)
  assert.throws(() => fixture(t).call('task_get', { id: task.id }))
  step('backfill', example)
  write(source.replace('qty * 30', 'qty * 25'))
  step('verify')
  update({ taskRepair: false })
  assert.throws(() => step('repair', fix), /未授权/)
  update({ taskRepair: true, repairLimit: 5 })
  write(source)
  assert.throws(() => step('repair', fix), /源码已变化/)
  write(source.replace('qty * 30', 'qty * 25'))
  assert.equal(step('repair', { ...fix, after: 'qty * 25 + 0' }).reason, 'budget-exhausted')
  assert.throws(() => step('repair', fix), /预算/)
})
