import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { capabilities, changeSettings, defaults, settingsFor, runDetail } from '../../e2e-suite/lib/project-store.mjs'
import { randomUUID } from 'node:crypto'
import { projectDir } from '../../e2e-suite/lib/project-store.mjs'

const original = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { total } from '../price.mjs'\ntest('regular',()=>assert.equal(total(2),60))\n"
const source = 'export const total = (qty) => qty * 30\n'
const green = 'qty >= 3 ? qty * 25 : qty * 30'
const method = { id: 'price.mjs#total', purpose: '计算总价', output: '元', sideEffects: false }
const spec = { title: '批量折扣', checks: [{ behavior: '三件合计 75 元', test: 'bulk' }], files: ['price.mjs'], methods: [method] }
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
  update({ gateMode: 'smart', ...policy })
  const write = (value, file = 'price.mjs') => {
    const dest = path.join(root, file)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, value)
  }
  let task
  const step = (name, args) => {
    if (name === 'get') return call('task_get', { id: task.id })
    const ref = task ? { id: task.id, revision: task.revision } : {}
    task = call('task_' + name, { ...ref, ...args })
    return task
  }
  return { root, call, write, step, update }
}

test('计划方法不扩大范围，缺失或没有调用证据不可验收，实际实现并写入测试后可验收', t => {
  const {call, step, write} = fixture(t)
  const id = 'price.mjs#bulk'
  const planned = {...method,id,planned:true}
  for (const bad of [method.id,'tests/old.test.mjs#extra','other.mjs#bulk','price.mjs#bad-name']) {
    assert.throws(()=>step('start',{...spec,methods:[{...planned,id:bad}]}),e=>e.details.code==='invalid-plan')
  }
  const task=step('start',{...spec,methods:[planned]})
  assert.equal(task.methods[0].status,'planned')
  assert.deepEqual(task.guidance.methodIds,[])
  assert.ok(step('verify').history.at(-1).missing.includes(id))
  write(source+'export function bulk(n){return n*25}\n')
  assert.deepEqual(step('get').guidance.changedFiles,['price.mjs'])
  const untested=step('verify')
  assert.equal(untested.methods[0].status,'implemented')
  assert.equal(untested.state,'pending')
  assert.deepEqual(untested.guidance.methodIds,[])
  assert.equal(untested.guidance.reason,'read-only-plugin')
  write("import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { bulk } from '../../price.mjs'\ntest('bulk',()=>assert.equal(bulk(3),75))\n",'tests/unit/bulk.test.mjs')
  const done=step('verify')
  assert.equal(done.state,'verified')
  assert.equal(done.methods[0].status,'verified')
  assert.equal(call('task_assets',{query:'bulk'}).methods[0].verifiedRun,done.assessment.runId)
})

test('受保护旧测试文件任何改动（追加、换行、改断言、跳过、删除）都会拦截验证', t => {
  const {root,step,write}=fixture(t)
  const task=step('start',spec)
  const contents=original+"test('extra',()=>{})"
  write(contents,'tests/old.test.mjs')
  assert.throws(()=>step('verify'),e=>e.details.code==='protected-file-changed' &&
    e.details.recovery.file==='tests/old.test.mjs' && !e.details.retryable)
  const current=step('get')
  assert.equal(current.revision,task.revision)
  assert.equal(current.used,0)
  assert.equal(current.guidance.reason,'protected-file-changed')
  assert.equal(current.guidance.recovery.change.kind,'appended')
  assert.deepEqual(current.guidance.recovery.change.added,['extra'])
  assert.deepEqual(current.guidance.protectedFiles,['tests/old.test.mjs'])
  assert.equal(fs.readFileSync(path.join(root,'tests/old.test.mjs'),'utf8'),contents)
  for (const [text,kind] of [
    [original.replaceAll('\n','\r\n'),'line-endings'],
    [original.replace('60','0'),'modified'],
    [original.replace("test('regular'", "test.skip('regular'"),'missing-names']
  ]) {
    write(text,'tests/old.test.mjs')
    assert.throws(()=>step('verify'), e=>e.details.recovery.change.kind===kind && e.details.retryable===false)
  }
  fs.unlinkSync(path.join(root,'tests/old.test.mjs'))
  assert.throws(()=>step('verify'), e=>e.details.recovery.change.kind==='missing-or-inaccessible')
  assert.equal(step('get').revision,task.revision)
})

test('两个功能共用计价方法，原价回归时报告可修复，工作区修复后两者通过且旧断言不变', t => {
  const { root, call, write, step } = fixture(t)
  const assets = call('task_assets', { query: 'total' })
  assert.deepEqual(assets.methods[0].callers, ['tests/old.test.mjs'])
  const start = step('start', spec)
  assert.deepEqual(start.protectedCases, ['regular'])
  write("import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { total } from '../../price.mjs'\ntest('bulk',()=>assert.equal(total(3),75))\n",'tests/unit/bulk.test.mjs')
  const red = step('verify')
  assert.deepEqual(red.history[0].related, ['bulk'])
  write(source.replace('qty * 30', 'qty * 25'))
  const regression = step('verify')
  assert.equal(regression.state, 'pending', JSON.stringify(regression))
  assert.equal(regression.reason, 'manual-repair')
  assert.equal(regression.checks[0].status, 'passed')
  assert.deepEqual(regression.history[1].regressions, ['regular'])
  write(source.replace('qty * 30', green))
  const done = step('verify')
  assert.equal(done.state, 'verified', JSON.stringify(done))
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

test('副作用方法需声明清理测试，未执行的验收项与被改动的原测试不能验收', t => {
  const { write, step } = fixture(t)
  assert.throws(() => step('start', { ...spec, methods: [{ ...method, sideEffects: '写入缓存' }] }), /清理/)
  assert.throws(() => step('start', { ...spec, methods: [{ ...method, sideEffects: '写入缓存', cleanup: '退出进程释放缓存' }] }),
    e => e.details.code === 'unknown-cleanup-test')
  const start = step('start', { ...spec, checks: [...spec.checks,{behavior:'清理缓存',test:'cache cleared'}],
    methods: [{ ...method, sideEffects: '写入缓存', cleanup: 'cache cleared', cleanupNote:'退出进程释放缓存' }] })
  assert.equal(start.guidance.reason,'read-only-plugin')
  assert.deepEqual(start.guidance.methodIds,[])
  const pending = step('verify')
  assert.equal(pending.reason, 'missing-evidence')
  assert.deepEqual(pending.history[0].missing, ['bulk', 'cache cleared'])
  write(original.replace('assert.equal(total(2),60)', 'true'), 'tests/old.test.mjs')
  assert.throws(() => step('verify'), /受保护测试/)
})

test('原有无关失败只记录，旧测试文件禁止作为实现文件，跨会话隔离保持有效', t => {
  const { root, step, call } = fixture(t)
  fs.writeFileSync(path.join(root, 'tests/unrelated.test.mjs'), "import test from 'node:test'; test('unrelated',()=>{throw Error('existing')})")
  commitFixture(root)
  assert.throws(() => step('start', { ...spec, files: ['tests/old.test.mjs'] }), /实现文件/)
  const task = step('start', { ...spec, checks: [{ behavior: '原价', test: 'regular' }] })
  const pending = step('verify')
  assert.equal(pending.reason, 'unrelated-failures')
  assert.equal(pending.state,'completed-with-history')
  assert.equal(pending.assessment.health,'failed')
  assert.equal(pending.assessment.requirements,'passed')
  assert.deepEqual(pending.assessment.historical,['unrelated'])
  assert.deepEqual(pending.history[0].unrelated, ['unrelated'])
  const other = createProjectService('b')
  other.bind([root])
  const { binding } = other.call('project_overview').project
  assert.deepEqual(call('project_overview',{view:'tasks'}).items.map(t => t.id),[task.id])
  assert.deepEqual(other.call('project_overview',{binding,view:'tasks'}).items,[])
  assert.throws(() => other.call('task_get', { binding, id: task.id }), /会话/)
  assert.throws(() => other.call('task_assets', { binding, id: task.id }), /会话/)
  assert.throws(() => fixture(t).call('task_get', { id: task.id }))
})

test('只读模式能力摘要不含旧自动修复字段，旧配置不绕过零写入边界', t => {
  const layers = { defaults, global: { taskRepair: true }, shared: { level: 4, mode: 'autonomous' } }
  const effective = capabilities({ ...defaults, ...layers.global, ...layers.shared }, true, true, layers)
  assert.equal(effective.autoRepair, undefined)
  assert.equal(effective.mode, 'smart')
  const { root, step } = fixture(t)
  fs.mkdirSync(path.join(root,'.e2e-suite'))
  fs.writeFileSync(path.join(root,'.e2e-suite/config.json'), JSON.stringify({
    schemaVersion: 1, autonomy: { level: 4, mode: 'autonomous' } }))
  commitFixture(root)
  step('start', spec)
  assert.equal(step('verify').reason, 'missing-evidence')
  assert.equal(fs.existsSync(path.join(root,'tests/unit/bulk.test.mjs')), false)
})
