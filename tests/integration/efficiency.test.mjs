import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { changeSettings, settingsFor } from '../../e2e-suite/lib/project-store.mjs'

const impl = 'export function price(n){return n*2}\n'
const tests = "import test from 'node:test';import assert from 'node:assert/strict';import {price} from '../price.mjs';\n"
const spec = {title:'保留价格',files:['price.mjs'],checks:[{test:'old',behavior:'保留原价'}]}
function fixture(t,files={}) {
  const root=tmpProject({'price.mjs':impl,'package.json':'{"scripts":{"test":"node --test"}}',
    'tests/old.test.mjs':tests+"test('old',()=>assert.equal(price(2),4))",...files})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const service=createProjectService('owner',{defaultView:'compact'})
  service.bind([root])
  const {binding}=service.call('project_overview').project
  const call=(name,args={})=>service.call(name,{binding,...args})
  const write=(contents,file='price.mjs')=>fs.writeFileSync(path.join(root,file),contents)
  return {root,call,write}
}

test('建任务自带相关资产，条件读取感知同路径再次变化、配置、冻结异常与项目边界', t=>{
  const {root,call,write}=fixture(t)
  const before=call('project_overview')
  assert.ok(before.project.binding && before.etag)
  assert.equal(before.layers,undefined)
  assert.equal(call('project_overview',{ifNoneMatch:before.etag}).unchanged,true)
  assert.ok(call('project_overview',{view:'full'}).layers)
  assert.throws(()=>call('project_overview',{view:'bad'}),/view/)
  const task=call('task_start',spec)
  assert.deepEqual(task.relatedAssets.methods,['price.mjs#price'])
  assert.equal(task.relatedAssets.tests[0].file,'tests/old.test.mjs')
  assert.equal(call('project_overview',{ifNoneMatch:before.etag}).task.id,task.id)
  const get=ifNoneMatch=>call('task_get',{id:task.id,ifNoneMatch})
  const initial=get()
  assert.equal(get(initial.etag).unchanged,true)
  write(impl+'// first')
  const changed=get(initial.etag)
  assert.deepEqual(changed.guidance.changedFiles,['price.mjs'])
  write(impl+'// second')
  assert.notEqual(get(changed.etag).etag,changed.etag)
  const old=get().etag
  changeSettings(root,'owner',{revision:settingsFor(root,'owner').revision,operationId:'test',patch:{level:2}})
  assert.equal(get(old).guidance.reason,'level-required')
  const other=createProjectService('other',{defaultView:'compact'})
  other.bind([root])
  const {binding}=other.call('project_overview').project
  assert.throws(()=>other.call('task_get',{binding,id:task.id,ifNoneMatch:old}),/会话/)
  write('// broken','tests/old.test.mjs')
  const blocked=get(old)
  assert.equal(blocked.guidance.reason,'protected-file-changed')
  assert.equal(blocked.unchanged,undefined)
  assert.throws(()=>call('task_verify',{id:task.id,revision:task.revision}),/受保护/)
})

test('同一验证请求只返回收据；主动完整复验仍检出真实回归，完整历史和只读统计可查', t=>{
  const {call,write}=fixture(t)
  const {id,revision}=call('task_start',spec)
  const req={id,revision,requestId:'first'}
  write('export const fee=0','other.mjs')
  const done=call('task_verify',req)
  assert.equal(done.state,'verified')
  assert.equal(done.assessment.protection,'passed')
  assert.equal(done.history[0].total,1)
  assert.deepEqual(done.history[0].changes.outside,['other.mjs'])
  assert.equal(done.runId,done.assessment.runId)
  assert.equal(done.checks,undefined)
  const overview=()=>call('project_overview',{view:'full'})
  const count=overview().taskFlow.calls
  write(impl.replace('n*2','0'))
  const changed=call('task_get',{id})
  assert.equal(changed.state,'pending')
  assert.equal(changed.recordedState,'verified')
  assert.equal(changed.verificationRequired,true)
  assert.equal(changed.assessment,undefined)
  assert.equal(changed.runId,done.runId)
  const replay=call('task_verify',req)
  assert.equal(replay.duplicate,true)
  assert.equal(replay.executed,false)
  assert.equal(replay.runId,done.runId)
  assert.equal(replay.state,undefined)
  assert.equal(overview().taskFlow.calls,count)
  assert.throws(()=>call('task_verify',{...req,revision:done.revision}),/已使用/)
  const red=call('task_verify',{id,revision:done.revision})
  assert.notEqual(red.state,'verified')
  assert.notEqual(red.runId,done.runId)
  assert.deepEqual(red.assessment.regressions,['old'])
  assert.equal(red.history.length,1)
  assert.equal(red.historyCount,2)
  const full=call('task_get',{id,view:'full'})
  assert.equal(full.history.length,2)
  assert.deepEqual(full.protectedFiles,['tests/old.test.mjs'])
  assert.equal(call('run_detail',{id:red.runId}).policy.strict,true)
  assert.throws(()=>call('task_verify',req),/已使用/)
  const same=call('task_verify',{id,revision:red.revision})
  assert.notEqual(same.runId,red.runId)
  assert.equal(same.history[0].sameSourceAs,red.runId)
  assert.equal(same.assessment.protection,'failed')
})

test('静态用例跨文件分页，无遗漏和重复；显式完整视图兼容原有列表', t=>{
  const lines=Array.from({length:125},(_,i)=>"test('v"+i+"',()=>{})\n").join('')
  const functions=Array.from({length:107},(_,i)=>'export function f'+i+'(){}\n').join('')
  const {call}=fixture(t,{'tests/extra.test.mjs':tests+lines,'many.mjs':functions})
  const cases=[],methods=[]
  let offset=0
  do {
    const result=call('task_assets',{offset,limit:9})
    assert.equal(result.page.testCount,126)
    assert.equal(result.page.methodCount,108)
    cases.push(...result.tests.flatMap(t=>t.names))
    methods.push(...result.methods.map(m=>m.id))
    offset=result.page.next
  } while(offset!==null)
  assert.equal(new Set(cases).size,126)
  assert.equal(new Set(methods).size,108)
  assert.equal(call('task_assets',{query:'v124'}).page.testCount,1)
  assert.equal(call('task_assets',{view:'full'}).tests[0].names.length,125)
  for (const args of [{offset:-1},{limit:0},{limit:101},{limit:2.1}]) assert.throws(()=>call('task_assets',args),/分页/)
})

test('历史失败和旧用例不能被摘要转为成功', t=>{
  const {call}=fixture(t,{'tests/past.test.mjs':tests+"test('past',()=>assert.fail())"})
  const {id,revision}=call('task_start',spec)
  const result=call('task_verify',{id,revision})
  assert.equal(result.state,'completed-with-history')
  assert.deepEqual(result.assessment.historical,['past'])
  assert.equal(result.assessment.health,'failed')
  assert.deepEqual(result.history[0].unrelated,['past'])
  assert.equal(result.history[0].decision,'block')
})

test('摘要不隐藏缺失证据，冻结清单即使截断仍保护末尾用例', t=>{
  const more=Object.fromEntries(Array.from({length:12},(_,i)=>[
    'tests/more-'+i+'.test.mjs',tests+"test('extra"+i+"',()=>{})"
  ]))
  const {call,write}=fixture(t,more)
  const {id,revision,guidance}=call('task_start',{...spec,checks:[{test:'missing',behavior:'新需求'}]})
  assert.equal(guidance.truncated.protectedFiles,13)
  const pending=call('task_verify',{id,revision})
  assert.equal(pending.reason,'missing-evidence')
  assert.deepEqual(pending.history[0].missing,['missing'])
  const last=call('task_get',{id,view:'full'}).protectedFiles.at(-1)
  assert.ok(!guidance.protectedFiles.includes(last))
  write('// replaced',last)
  assert.equal(call('task_get',{id}).verificationRequired,true)
  assert.throws(()=>call('task_verify',{id,revision:pending.revision}),/受保护/)
})
