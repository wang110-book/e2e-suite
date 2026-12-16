import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {tmpProject,commitFixture,cleanup} from '../harness/project.mjs'
import {createProjectService} from '../../e2e-suite/mcp/project.mjs'
import {changeSettings,settingsFor,runDetail} from '../../e2e-suite/lib/project-store.mjs'

const src='export function amount(n){return n*30}\n'
const code=(name,n,v)=>"import test from 'node:test';import assert from 'node:assert/strict';import {amount} from '../a.mjs';test('"+name+"',()=>assert.equal(amount("+n+"),"+v+"))"
const spec={title:'会员价',files:['a.mjs'],checks:[{test:'discount',behavior:'满三件按每件25元计价'}],
  methods:[{id:'a.mjs#amount',purpose:'计价',output:'元',sideEffects:false}]}
const fix={before:'n*30',after:'n>=3?n*25:n*30',reason:'保留原价',requestId:'same'}
function fixture(t,options={}){
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}','a.mjs':src,
    'b.mjs':'export const tax=0','tests/old.test.mjs':code('old',1,30),...options})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const service=createProjectService('one',{defaultView:'compact'})
  service.bind([root])
  const {binding}=service.call('project_overview').project
  const update=patch=>changeSettings(root,'one',{revision:settingsFor(root,'one').revision,operationId:randomUUID(),patch})
  update({level:4,mode:'autonomous',taskRepair:true,repairLimit:4})
  const call=(name,args={})=>service.call(name,{binding,...args})
  const write=(file,text)=>fs.writeFileSync(path.join(root,file),text)
  const resume=(args={})=>service.call('task_get',{view:'repair',...args})
  const run=(name,task,args={})=>call(name,{id:task.id,revision:task.revision,view:'repair',...args})
  function red(params=spec){
    const task=call('task_start',params)
    write('tests/discount.test.mjs',code('discount',3,75))
    return run('task_verify',task)
  }
  return {root,service,call,binding,update,write,resume,run,red}
}

test('一次续接提供失败位置与范围，单目标补丁自动严格复验，重发不能重复写入或签发通过',t=>{
  const {root,red,resume,run,call,binding,write}=fixture(t)
  const fail=red()
  assert.equal(fail.next,'task_repair')
  assert.equal(fail.strategy,'single-patch')
  const handoff=resume()
  assert.deepEqual(handoff,fail)
  assert.deepEqual(handoff.focus,[{test:'discount',behavior:spec.checks[0].behavior,testFiles:['tests/discount.test.mjs']}])
  assert.equal(handoff.binding,binding)
  assert.equal(handoff.requireFile,false)
  assert.equal(handoff.requireFailure,false)
  const done=run('task_repair',handoff,fix)
  assert.equal(done.next,'done')
  assert.equal(done.budget.remaining,3)
  assert.deepEqual(done.progress.cleared,['discount'])
  const result=runDetail(root,done.runId)
  assert.equal(result.policy.strict,true)
  assert.equal(result.scope,'full')
  assert.equal(result.methodEvidence.complete,true)
  assert.equal(result.evidence.total,2)
  const calls=call('project_overview',{view:'full'}).taskFlow.calls
  write('a.mjs',src)
  const receipt=run('task_repair',handoff,fix)
  assert.equal(receipt.runId,done.runId)
  assert.equal(receipt.executed,false)
  assert.equal(receipt.state,undefined)
  assert.equal(call('project_overview',{view:'full'}).taskFlow.calls,calls)
  assert.throws(()=>run('task_repair',handoff,{...fix,after:'0'}),e=>e.details.code==='request-reused')
  assert.equal(resume({id:done.id}).next,'task_verify')
  assert.equal(run('task_verify',done).state,'repairable')
})

test('多个文件、多个失败不猜测；过期状态及权限变更不能沿用旧授权',t=>{
  const {call,write,resume,run,update}=fixture(t)
  const start=call('task_start',{...spec,files:['a.mjs','b.mjs']})
  write('tests/discount.test.mjs',code('discount',3,75))
  write('a.mjs',src.replace('n*30','n*20'))
  const failed=run('task_verify',start)
  assert.equal(failed.requireFile,true)
  assert.equal(failed.requireFailure,true)
  assert.deepEqual(failed.regressions,['old'])
  assert.throws(()=>run('task_repair',failed,fix),e=>e.details.recovery.field==='failure')
  assert.throws(()=>run('task_repair',failed,{...fix,failure:'old'}),e=>e.details.recovery.field==='file')
  assert.equal(resume().budget.used,0)
  update({taskRepair:false})
  assert.equal(resume().next,'stop-writing')
  assert.equal(resume().state,'pending')
  assert.equal(resume().reason,'manual-repair')
  assert.throws(()=>run('task_repair',failed,fix),/未授权/)
  update({taskRepair:true})
  write('a.mjs',src)
  assert.equal(resume().next,'task_verify')
  assert.throws(()=>run('task_repair',failed,{...fix,file:'a.mjs',failure:'old'}),/源码已变化/)
  write('tests/old.test.mjs','// tampered')
  assert.equal(resume().reason,'protected-file-changed')
  assert.throws(()=>run('task_repair',failed,fix),/受保护/)
})

test('同提交多任务必须选择，不能跨会话、跨项目或无标识自动接手',t=>{
  const {root,call,resume,service,binding}=fixture(t)
  assert.equal(resume().next,'no-open-task')
  const a=call('task_start',spec)
  call('task_start',{...spec,title:'第二个'})
  assert.equal(resume().next,'select-task')
  assert.equal(resume().candidates.length,2)
  assert.equal(resume({id:a.id}).next,'task_verify')
  assert.equal(resume({id:a.id}).checks[0].behavior,spec.checks[0].behavior)
  assert.throws(()=>call('task_get'),/缺少参数 id/)
  assert.throws(()=>call('task_get',{view:'repair',ifNoneMatch:'a'.repeat(32)}),/compact/)
  const second=createProjectService('two')
  second.bind([root])
  assert.equal(second.call('task_get',{view:'repair'}).next,'no-open-task')
  assert.throws(()=>second.call('task_get',{id:a.id,view:'repair'}),/会话/)
  const anonymous=createProjectService('')
  anonymous.bind([root])
  assert.throws(()=>anonymous.call('task_get',{view:'repair'}),/会话标识/)
  service.bind([root])
  assert.throws(()=>resume({binding}),/绑定/)
})

test('首次未改善升级核对，阻止回到已失败快照，连续无改善停止，允许手动恢复',t=>{
  const {red,run,resume,write}=fixture(t)
  const fail=red()
  const first=run('task_repair',fail,{...fix,after:'n*31'})
  assert.equal(first.strategy,'review-scope')
  assert.equal(first.lastAttempt.file,'a.mjs')
  assert.equal(first.progress.status,'new-failures')
  assert.deepEqual(first.progress.introduced,['old'])
  assert.throws(()=>run('task_repair',first,{failure:'discount',before:'n*31',after:'n*30',reason:'回退'}),
    e=>e.details.code==='repeat-failed-snapshot' && e.details.recovery.runId===fail.runId)
  assert.equal(resume().budget.used,1)
  const second=run('task_repair',first,{failure:'old',before:'n*31',after:'n*32',reason:'换方案'})
  assert.equal(second.reason,'no-improvement')
  assert.equal(second.next,'stop-writing')
  assert.equal(second.budget.used,2)
  assert.throws(()=>run('task_repair',second,{...fix,requestId:'blocked'}),/预算/)
  write('a.mjs',src.replace(fix.before,fix.after))
  assert.equal(run('task_verify',second).state,'verified')
})

test('缺少用例执行证据不计为恢复，补回证据后仍可验收',t=>{
  const {red,run,write,resume}=fixture(t)
  const failed=red()
  write('tests/discount.test.mjs',code('other',1,30))
  const missing=run('task_verify',failed)
  assert.equal(missing.progress.status,'incomplete')
  assert.equal(missing.next,'check-evidence')
  assert.deepEqual(missing.missing,['discount'])
  assert.equal(resume().budget.used,0)
  write('tests/discount.test.mjs',code('discount',3,75))
  write('a.mjs',src.replace(fix.before,fix.after))
  assert.equal(run('task_verify',missing).state,'verified')
})

test('补丁写入中断保留意图，重发只给恢复指引；历史失败不会被交接摘要掩盖',t=>{
  const {root,red,run,resume,write}=fixture(t,{'tests/past.test.mjs':code('past',1,999)})
  const fail=red()
  assert.deepEqual(fail.historical,['past'])
  const rename=fs.renameSync
  try {
    fs.renameSync=(from,to)=>{if(to===path.join(root,'a.mjs'))throw Error('simulated interruption');return rename(from,to)}
    assert.throws(()=>run('task_repair',fail,fix),/simulated interruption/)
  } finally {fs.renameSync=rename}
  assert.equal(run('task_repair',fail,fix).next,'task_verify')
  const pending=resume()
  assert.equal(pending.budget.used,1)
  assert.equal(pending.next,'task_verify')
  write('a.mjs',src.replace(fix.before,fix.after))
  const done=run('task_verify',pending)
  assert.equal(done.next,'report-history')
  assert.equal(done.assessment.health,'failed')
  assert.deepEqual(done.historical,['past'])
  assert.equal(done.budget.used,1)
})
