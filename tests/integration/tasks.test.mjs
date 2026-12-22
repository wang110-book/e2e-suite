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
    if (name === 'get') return call('task_get', { id: task.id })
    const ref = task ? { id: task.id, revision: task.revision } : {}
    task = call('task_' + name, { ...ref, ...args })
    return task
  }
  return { root, call, write, step, update }
}

test('计划方法不扩大范围，缺失或没有调用证据不可验收，实际实现后可补测', t => {
  const {call, step, write} = fixture(t)
  const id = 'price.mjs#bulk'
  const planned = {...method,id,planned:true}
  for (const bad of [method.id,'tests/old.test.mjs#extra','other.mjs#bulk','price.mjs#bad-name']) {
    assert.throws(()=>step('start',{...spec,methods:[{...planned,id:bad}]}),e=>e.details.code==='invalid-plan')
  }
  const task=step('start',{...spec,methods:[planned]})
  assert.equal(task.methods[0].status,'planned')
  assert.deepEqual(task.guidance.methodIds,[])
  assert.throws(()=>step('backfill',{...example,method:id}),e=>e.details.code==='ineligible-method')
  assert.ok(step('verify').history.at(-1).missing.includes(id))
  write(source+'export function bulk(n){return n*25}\n')
  assert.deepEqual(step('get').guidance.changedFiles,['price.mjs'])
  const untested=step('verify')
  assert.equal(untested.methods[0].status,'implemented')
  assert.equal(untested.state,'pending')
  assert.deepEqual(untested.guidance.methodIds,[id])
  step('backfill',{...example,method:id})
  const done=step('verify')
  assert.equal(done.state,'verified')
  assert.equal(done.methods[0].status,'verified')
  assert.equal(call('task_assets',{query:'bulk'}).methods[0].verifiedRun,done.assessment.runId)
})

test('项目统计跨服务保留拒绝、重复与受理，读取和预览不计数，统计失败不改变任务', t => {
  const {root,call,step}=fixture(t)
  const flow=()=>call('project_overview').taskFlow
  assert.equal(flow().calls,0)
  const task=step('start',spec)
  for (let i=0;i<2;i++) assert.throws(()=>step('backfill',{...example,file:'price.mjs'}))
  const proposed=step('backfill',{...example,previewOnly:true})
  assert.equal(proposed.revision,task.revision)
  assert.equal(flow().calls,3)
  assert.equal(flow().repeated,1)
  assert.equal(flow().pending,1)
  assert.equal(flow().recovered,0)
  step('backfill',example)
  const other=createProjectService('a')
  other.bind([root])
  const summary=other.call('project_overview').taskFlow
  assert.equal(summary.calls,4)
  assert.equal(summary.reasons['invalid-test-target'],2)
  assert.equal(summary.recovered,1)
  assert.equal(summary.pending,0)
  assert.ok(summary.durationMs>0)
  assert.equal(fixture(t).call('project_overview').taskFlow.calls,0)
  const log=path.join(projectDir(root),'task-flow.jsonl')
  const contents=fs.readFileSync(log,'utf8')
  assert.ok(!contents.includes('price.mjs') && !contents.includes(task.id) && !contents.includes(spec.title))
  fs.appendFileSync(log,'bad\n')
  assert.equal(flow(),null)
  assert.equal(step('get').used,0)
})

test('S3/S4/S8 依据建议调整方法、目标文件和验收条件，拒绝不写文件或增加版本', t => {
  const {root,call,step,write}=fixture(t)
  const found=call('task_assets',{query:'total'})
  assert.deepEqual(found.testFiles,['tests/old.test.mjs'])
  assert.equal(found.recommendedTestFile,'tests/example.test.mjs')
  assert.throws(()=>step('start',{...spec,methods:[{...method,id:'price.mjs#future'}]}),
    e=>e.details.code==='unknown-method' && e.details.recovery.tool==='task_assets')
  assert.equal(call('project_overview').task,null)
  const start=step('start',{...spec,checks:[...spec.checks,{test:'regular',behavior:'保留原价'}]})
  const g=start.guidance
  assert.deepEqual(g.protectedFiles,found.testFiles)
  assert.equal(g.canBackfill,true)
  assert.deepEqual(g.eligibleChecks,['bulk'])
  assert.deepEqual(g.methodIds,[method.id])
  assert.deepEqual(g.recommendations,[{test:'bulk',file:'tests/bulk.test.mjs'}])
  assert.deepEqual(call('task_assets',{id:start.id,query:'missing'}).guidance,{...g,changedFiles:[]})
  assert.throws(()=>step('backfill',{...example,method:'total'}),
    e=>e.details.recovery.methodIds[0]===method.id)
  assert.throws(()=>step('backfill',{...example,file:'price.mjs'}),
    e=>e.details.recovery.file==='tests/bulk.test.mjs')
  for(const test of ['regular','unknown']) {
    assert.throws(()=>step('backfill',{...example,test}),
      e=>e.details.code==='ineligible-check' && e.details.recovery.eligibleChecks.join()==='bulk')
  }
  assert.equal(step('get').revision,start.revision)
  assert.equal(fs.readFileSync(path.join(root,'price.mjs'),'utf8'),source)
  assert.deepEqual(fs.readdirSync(path.join(root,'tests')),['old.test.mjs'])
  const added=step('backfill',{...g.recommendations[0],method:g.methodIds[0],args:[3],expected:75})
  assert.equal(added.guidance.canBackfill,false)
  assert.deepEqual(added.guidance.protectedFiles,['tests/old.test.mjs','tests/bulk.test.mjs'])
  write(source.replace('qty * 30',green))
  assert.equal(step('verify').state,'verified')
})

test('忽略规则、文件抢占、手写同名测试和权限降级都会更新提示，旧建议不能越权', t => {
  const {root,step,write,update}=fixture(t)
  write('tests/bulk.test.mjs\n','.gitignore')
  commitFixture(root)
  const task=step('start',spec)
  const target=task.guidance.recommendations[0].file
  assert.equal(target,'tests/bulk-2.test.mjs')
  assert.throws(()=>step('backfill',{...example,file:'tests/bulk.test.mjs'}),/忽略文件/)
  write('// 占用',target)
  assert.throws(()=>step('backfill',{...example,file:target}),
    e=>e.details.recovery.file==='tests/bulk-3.test.mjs')
  assert.equal(fs.readFileSync(path.join(root,target),'utf8'),'// 占用')
  update({level:2})
  assert.equal(step('get').guidance.reason,'level-required')
  assert.throws(()=>step('backfill',example),e=>e.details.retryable===false && e.details.recovery.action==='stop-writing')
  update({level:4})
  write(original.replace('regular','bulk'),'tests/manual.test.mjs')
  assert.equal(step('get').guidance.canBackfill,false)
  assert.throws(()=>step('backfill',example),/已有同名/)
  assert.equal(step('get').revision,task.revision)
})

test('S5 旧文件追加仍会拦截，读取任务保留差异和预算，不自动还原', t => {
  const {root,step,write}=fixture(t)
  const task=step('start',spec)
  const contents=original+"test('extra',()=>{})"
  write(contents,'tests/old.test.mjs')
  assert.throws(()=>step('verify'),e=>e.details.code==='protected-file-changed' &&
    e.details.recovery.file==='tests/old.test.mjs' && !e.details.retryable)
  const current=step('get')
  assert.equal(current.revision,task.revision)
  assert.equal(current.used,0)
  assert.equal(current.guidance.canBackfill,false)
  assert.equal(current.guidance.reason,'protected-file-changed')
  assert.equal(current.guidance.recovery.change.kind,'appended')
  assert.deepEqual(current.guidance.recovery.change.added,['extra'])
  assert.deepEqual(current.guidance.protectedFiles,['tests/old.test.mjs'])
  assert.deepEqual(current.guidance.recommendations,[])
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
  assert.equal(start.guidance.reason,'no-pure-method')
  assert.deepEqual(start.guidance.methodIds,[])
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
  assert.throws(() => step('repair', fix), e=>!e.details.retryable && e.details.recovery.action==='stop-writing')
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
  const { root, write, step, update, call } = fixture(t, { repairLimit: 1 })
  const task = step('start', spec)
  const other = createProjectService('b')
  other.bind([root])
  const { binding } = other.call('project_overview').project
  assert.deepEqual(call('project_overview',{view:'tasks'}).items.map(t => t.id),[task.id])
  assert.deepEqual(other.call('project_overview',{binding,view:'tasks'}).items,[])
  assert.throws(() => other.call('task_get', { binding, id: task.id }), /会话/)
  assert.throws(() => other.call('task_assets', { binding, id: task.id }), /会话/)
  assert.throws(() => fixture(t).call('task_get', { id: task.id }))
  step('backfill', example)
  write(source.replace('qty * 30', 'qty * 25'))
  step('verify')
  update({ taskRepair: false })
  assert.throws(() => step('repair', fix), /未授权/)
  update({ taskRepair: true, repairLimit: 5 })
  write(source)
  assert.throws(() => step('repair', fix), /源码已变化/)
  assert.throws(() => step('repair', fix), e=>e.details.recovery.tool==='task_verify' && e.details.retryable &&
    e.details.recovery.changedFiles.join()==='price.mjs')
  assert.equal(step('get').used,0)
  write(source.replace('qty * 30', 'qty * 25'))
  assert.equal(step('repair', { ...fix, after: 'qty * 25 + 0' }).reason, 'budget-exhausted')
  assert.throws(() => step('repair', fix), /预算/)
})
