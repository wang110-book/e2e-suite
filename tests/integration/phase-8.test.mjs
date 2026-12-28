import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { finishManaged } from '../../e2e-suite/lib/managed.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'
import { changeSettings, settingsFor } from '../../e2e-suite/lib/project-store.mjs'

const header = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { total } from '../price.mjs'\n"
const price = (expr='q * 30') => 'export function total(q){return '+expr+'}\n'
const spec = {title:'Discount', files:['price.mjs'], checks:[{test:'bulk',behavior:'三件合计 75 元'}],
  methods:[{id:'price.mjs#total',purpose:'total',output:'yuan',sideEffects:false}]}
const anchored = {...spec, checks:[{...spec.checks[0],examples:[[[3],75]]}]}
function fixture(t) {
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}',
    'price.mjs':price(),'tests/old.test.mjs':header+"test('regular',()=>assert.equal(total(2),60))\n"})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const svc=createProjectService('p8')
  svc.bind([root])
  const {binding}=svc.call('project_overview').project
  const call=(name,args={})=>svc.call(name,{binding,...args})
  const write=(file,body)=>fs.writeFileSync(path.join(root,file),body)
  const add=body=>write('tests/new.test.mjs',header+"test('bulk',()=>"+body+")\n")
  const set=patch=>changeSettings(root,'p8',{revision:settingsFor(root,'p8').revision,operationId:randomUUID(),patch})
  const verify=task=>call('task_verify',{id:task.id,revision:task.revision})
  return {root,call,write,add,set,verify}
}

test('P0 显式全量与严格策略优先于新增测试快验和缓存',t=>{
  const {root,add}=fixture(t)
  runGate(root,{prepare:true})
  add('assert.equal(total(3),90)')
  for (const once of [{testScope:'full'},{profile:'strict'},{testScope:'full',profile:'strict'}]) {
    const r=runGate(root,{once})
    assert.equal(r.scope,'full')
    assert.equal(r.evidence.total,2)
  }
})

test('P0 标准收工保留未完成任务，不写测试或把普通绿灯当交付',t=>{
  const {root,call,write,add}=fixture(t)
  const task=call('task_start',anchored)
  write('price.mjs',price('q>=3?q*26:q*30'))
  add('assert.equal(total(3),78)')
  const r=finishManaged(root,root,'p8')
  assert.equal(r.decision,'unevaluated')
  assert.equal(r.reason,'task-awaiting-verification')
  assert.match(r.messages.join(' '),/task_verify/)
  assert.doesNotMatch(r.messages.join(' '),/全绿/)
  const hook=fileURLToPath(new URL('../../e2e-suite/hooks/gate-hook.mjs',import.meta.url))
  const proc=spawnSync(process.execPath,[hook],{cwd:root,windowsHide:true,encoding:'utf8',
    env:{...process.env,ZCODE_PROJECT_DIR:root,E2E_SUITE_SESSION_ID:'p8',TEST_GATE_SKIP:'0'},
    input:JSON.stringify({hook_event_name:'Stop',session_id:'p8',cwd:root})})
  assert.equal(proc.status,0)
  assert.match(proc.stderr,/task_verify/)
  assert.doesNotMatch(proc.stderr,/全绿|手动确认/)
  assert.equal(call('task_get',{id:task.id}).revision,task.revision)
})

test('P0 同错、旧用例和无效断言不能证明新需求',t=>{
  const {call,verify,write,add}=fixture(t)
  const second=fixture(t)
  const third=fixture(t)
  const old=second.call('task_start',{...anchored,checks:[{...anchored.checks[0],test:'regular'}]})
  const task=call('task_start',anchored)
  const vague=third.call('task_start',{...spec,checks:[{test:'bulk',behavior:'支持批量处理'}]})
  assert.equal(second.verify(old).reason,'expectation-conflict')
  write('price.mjs',price('q>=3?q*26:q*30'))
  add('assert.equal(total(3),78)')
  assert.equal(verify(task).reason,'expectation-conflict')
  third.add('assert.ok(true)')
  const pending=third.verify(vague)
  assert.equal(pending.state,'pending')
  assert.equal(pending.assessment.requirements,'pending')
})

test('P0 单一纯函数的验收测试必须实际调用目标，不能借用另一文件的调用',t=>{
  const {call,verify,add}=fixture(t)
  const task=call('task_start',{...spec,checks:[{test:'bulk',behavior:'验证目标方法'}]})
  add('assert.equal(2+2,4)')
  assert.equal(verify(task).reason,'check-evidence')
})

test('P1 手写测试只覆盖四件时，明确的三件样例也随提交进入常规测试入口',t=>{
  const {call,verify,write,add,root}=fixture(t)
  const task=call('task_start',anchored)
  write('price.mjs',price('q>=3?q*25:q*30'))
  add('assert.equal(total(4),100)')
  const done=verify(task)
  assert.equal(done.state,'verified',JSON.stringify(done.assessment))
  assert.equal(done.assessment.examples?.protected,1)
  const flow=call('project_overview').taskFlow
  assert.equal(flow.cost.fullRuns,2)
  commitFixture(root)
  write('price.mjs',price('q>3?q*25:q*30'))
  const r=runGate(root,{force:true,full:true,once:{profile:'strict'}})
  assert.equal(r.decision,'block')
  assert.ok(r.failing.some(n=>n.startsWith('example-')))
})

test('P1 禁用补测时只做复核，明确交代没有持久化的样例',t=>{
  const {call,verify,write,add}=fixture(t)
  const task=call('task_start',{...anchored,autoBackfill:false})
  write('price.mjs',price('q>=3?q*25:q*30'))
  add('assert.equal(total(4),100)')
  const done=verify(task)
  assert.equal(done.state,'verified')
  assert.equal(done.assessment.examples?.protected,0)
  assert.equal(done.added.length,0)
})

test('文字描述只标记测试范围，跨提交复用相同源码的历史测试线索',t=>{
  const {root,call,verify,write,add}=fixture(t)
  const first=call('task_start',spec)
  write('price.mjs',price('q>=3?q*26:q*30'))
  add('assert.equal(total(3),78)')
  const done=verify(first)
  assert.equal(done.assessment.basis,'tests')
  assert.equal(done.assessment.examples,undefined)
  assert.equal(done.added.length,0)
  commitFixture(root)
  const next=call('task_start',spec)
  assert.equal(next.relatedAssets.previous[0].runId,done.assessment.runId)
  assert.equal(next.state,'planned')
})

test('失败定位直接带出可重放的数值样例',t=>{
  const {call,write}=fixture(t)
  const {id,revision}=call('task_start',anchored)
  write('price.mjs',price('q>=3?q*26:q*30'))
  const result=call('task_verify',{id,revision,view:'repair'})
  assert.equal(result.assessment.requirements,'failed')
  assert.deepEqual(result.reproduce?.[0]?.args,[3])
  assert.equal(result.reproduce[0].method,'price.mjs#total')
})

test('P1 缓存识别进程变量和忽略的环境文件变化',t=>{
  const {root,write}=fixture(t)
  const key='PHASE8_TEST_INPUT'
  t.after(()=>{delete process.env[key]})
  write('.gitignore','.env\n')
  write('tests/old.test.mjs',header+"test('regular',()=>assert.notEqual(process.env.PHASE8_TEST_INPUT,'bad'))\n")
  commitFixture(root)
  write('price.mjs',price()+'// delta\n')
  assert.equal(runGate(root).decision,'pass')
  assert.equal(runGate(root).reason,'verified-unchanged')
  write('.env','FEATURE=1')
  assert.equal(runGate(root).scope,'full')
  process.env[key]='bad'
  assert.equal(runGate(root).decision,'block')
})

test('P1 仅验证模式允许已有修改，不吸收为 HEAD 基线、不自动写项目',t=>{
  const {root,call,write,set,verify,add}=fixture(t)
  set({level:4,taskRepair:true,mode:'autonomous'})
  write('price.mjs',price('q>=3?q*26:q*30'))
  write('notes.md','user')
  const task=call('task_start',{...anchored,readOnly:true})
  assert.equal(task.readOnly,true)
  const missing=verify(task)
  assert.equal(missing.state,'pending')
  assert.deepEqual(fs.readdirSync(path.join(root,'tests')),['old.test.mjs'])
  add('assert.equal(total(3),75)')
  const failed=verify(missing)
  assert.equal(failed.assessment.requirements,'failed')
  assert.notEqual(failed.state,'repairable')
  assert.throws(()=>call('task_repair',{id:failed.id,revision:failed.revision,failure:'bulk',file:'price.mjs',before:'26',after:'25',reason:'fix'}),e=>e.details?.code==='read-only-task')
  assert.equal(fs.readFileSync(path.join(root,'notes.md'),'utf8'),'user')
  assert.match(fs.readFileSync(path.join(root,'price.mjs'),'utf8'),/26/)
})

