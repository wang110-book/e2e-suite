import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'
import {tmpProject,commitFixture,cleanup} from '../harness/project.mjs'
import {createProjectService} from '../../e2e-suite/mcp/project.mjs'
import {runDetail,settingsFor} from '../../e2e-suite/lib/project-store.mjs'
import {inspectDelivery} from '../../e2e-suite/lib/delivery.mjs'
import {git} from '../../e2e-suite/lib/task-assets.mjs'
import {detect} from '../../e2e-suite/lib/gate-core.mjs'

const script = name=>fileURLToPath(new URL('../../e2e-suite/'+name,import.meta.url))
const src='export function fee(n){return n*2}\n'
const old="import test from 'node:test'; import assert from 'node:assert/strict'; import {fee} from '../fee.mjs'; test('old',()=>assert.equal(fee(2),4))\n"
const extra=old.replace("'old'","'new'").replace('fee(2),4','fee(3),6')
function fixture(t) {
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}',
    'fee.mjs':src,'tests/old.test.mjs':old})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const svc=createProjectService('one',{defaultView:'compact'})
  svc.bind([root])
  const page=svc.call('project_overview')
  const binding=page.project.binding
  const call=(name,args={})=>svc.call(name,{binding,...args})
  const write=(file,text)=>fs.writeFileSync(path.join(root,file),text)
  const update=patch=>call('settings_update',{revision:svc.call('project_overview').revision,operationId:JSON.stringify(patch),patch})
  const stop=(session='one',event_id)=>spawnSync(process.execPath,[script('hooks/gate-hook.mjs')],{
    cwd:root,env:{...process.env,ZCODE_PROJECT_DIR:root,E2E_SUITE_SESSION_ID:session},
    input:JSON.stringify({cwd:root,hook_event_name:'Stop',event_id}),windowsHide:true,encoding:'utf8'})
  return {root,svc,call,page,write,update,stop}
}

test('显式原生入口保留完整证据，包生命周期与自定义参数必须走 npm',t=>{
  const {root,write,call}=fixture(t)
  const previous=process.env.E2E_SUITE_NODE_ENTRY
  t.after(()=>{ if (previous===undefined) delete process.env.E2E_SUITE_NODE_ENTRY
    else process.env.E2E_SUITE_NODE_ENTRY=previous })
  delete process.env.E2E_SUITE_NODE_ENTRY
  assert.equal(detect(root).test.cmd,'npm')
  process.env.E2E_SUITE_NODE_ENTRY='native'
  const result=call('baseline_prepare')
  const attempt=runDetail(root,result.runId).attempts.at(-1)
  assert.equal(attempt.entry,'node')
  const {elapsedMs,startupMs,workersMs,drainMs}=attempt.timing
  assert.equal(startupMs+workersMs+drainMs,elapsedMs)
  assert.equal(attempt.evidence.total,1)
  for(const scripts of [{pretest:'echo hi'},{posttest:'echo done'},{test:'node --test tests'}]){
    write('package.json',JSON.stringify({scripts:{test:'node --test',...scripts}}))
    assert.equal(detect(root).test.cmd,'npm')
  }
})

test('托管会话仅合并相同收工事件，变更、重复失败和主动复验始终重新执行',t=>{
  const {call,write,update,stop}=fixture(t)
  update({deliveryMode:'adaptive'})
  const {id}=call('task_start',{title:'费用',files:['fee.mjs'],checks:[{behavior:'计价',test:'old'}]})
  const current=()=>call('task_get',{id,view:'full'})
  assert.equal(stop('one','evt').status,0)
  assert.match(stop('one','evt').stderr,/重复收工/)
  assert.equal(current().history.length,1)
  write('fee.mjs',src.replace('n*2','0'))
  assert.equal(stop('one','evt').status,2)
  assert.equal(stop('one','evt').status,2)
  assert.equal(current().history.length,3)
  write('fee.mjs',src)
  assert.equal(call('task_verify',{id,revision:current().revision}).state,'verified')
  assert.equal(current().history.length,4)
})

test('自适应收工要求独立补测，变更重新验收，冻结用例即使全绿也不能修改',t=>{
  const {root,call,page,write,update,stop}=fixture(t)
  assert.equal(page.deliveryMode,'standard')
  update({deliveryMode:'adaptive'})
  assert.equal(call('baseline_prepare').reason,'green')
  write('fee.mjs',src+'//1')
  const missing=stop()
  assert.equal(missing.status,2,missing.stderr)
  assert.match(missing.stderr,/独立测试/)
  write('tests/new.test.mjs',extra.replace('fee(3),6','6,6'))
  const fake=call('project_run',{delivery:true})
  assert.equal(fake.reason,'missing-call-evidence')
  assert.equal(fake.pending,true)
  write('tests/new.test.mjs',extra)
  const ok=stop()
  assert.equal(ok.status,0,ok.stderr)
  assert.match(ok.stderr,/完整回归通过/)
  const last=call('project_overview').lastRun
  const detail=runDetail(root,last.id)
  assert.equal(detail.scope,'full')
  assert.equal(detail.policy.strict,true)
  assert.equal(detail.schedule.delivery.status,'checked')
  assert.deepEqual(detail.schedule.delivery.called,['fee.mjs#fee'])
  assert.equal(detail.evidence.total,2)
  assert.equal(call('project_overview').task,null)
  write('fee.mjs',src+'//2')
  const manual=call('project_run',{delivery:true})
  assert.notEqual(manual.runId,last.id)
  assert.notEqual(manual.delivery.digest,detail.schedule.delivery.digest)
  write('tests/old.test.mjs',old.replace('fee(2),4','4,4'))
  const blocked=call('project_run',{delivery:true})
  assert.equal(blocked.decision,'block')
  assert.equal(blocked.reason,'frozen-test')
  assert.equal(blocked.testResult,'passed')
  fs.unlinkSync(path.join(root,'tests/old.test.mjs'))
  assert.equal(stop().status,2)
  assert.throws(()=>call('project_run',{feedbackOnly:true,delivery:true}),/不能同时/)
})

test('没有基线、未知依赖和敏感范围不能取得轻量交付通过；真实失败仍拦截',t=>{
  const {call,write,root}=fixture(t)
  write('fee.mjs',src+'//edit')
  assert.equal(call('project_run',{delivery:true}).reason,'baseline-required')
  write('fee.mjs',src)
  call('baseline_prepare')
  const page=call('project_overview',{view:'full'})
  const head=git(root,'rev-parse','HEAD').trim()
  write('tests/new.test.mjs',extra)
  write('fee.mjs',src+"const loader=()=>import('./other.mjs')")
  const risk=call('project_run',{delivery:true})
  assert.equal(risk.scope,'full')
  assert.equal(risk.pending,true)
  assert.equal(risk.reason,'unknown-dependency')
  write('fee.mjs',src.replace('n*2','0'))
  assert.equal(call('project_run',{delivery:true}).decision,'block')
  write('auth.mjs',src)
  const before={...page.protection,commit:head,runner:'node-test',failing:[]}
  assert.equal(inspectDelivery(root,before,head).issue,'sensitive-change')
})

test('收工只接管本会话自适应任务，保持真实方法验证、冻结保护与关闭能力',t=>{
  const {call,write,update,stop}=fixture(t)
  update({deliveryMode:'adaptive'})
  const task=call('task_start',{title:'费用',files:['fee.mjs'],checks:[{behavior:'费用翻倍',test:'new'}],
    methods:[{id:'fee.mjs#fee',purpose:'计价',output:'分',sideEffects:false}]})
  assert.equal(task.managed,true)
  const latest=()=>call('task_get',{id:task.id,view:'full'})
  write('tests/new.test.mjs',extra)
  stop('other')
  assert.equal(latest().revision,task.revision)
  const ok=stop()
  assert.equal(ok.status,0,ok.stderr)
  assert.equal(latest().state,'verified')
  assert.ok(latest().history[0].methodEvidence.complete)
  write('tests/old.test.mjs',old+'// tamper')
  assert.equal(stop().status,2)
  update({level:0})
  assert.equal(stop().status,0)
  assert.equal(latest().history.length,1)
})

test('文档单独修改时不自动启动测试，手动交付请求仍执行完整入口',t=>{
  const {write,call,update,stop}=fixture(t)
  update({deliveryMode:'adaptive'})
  write('README.md','fixture')
  assert.equal(stop().status,0)
  assert.equal(call('runs_list').items.length,0)
  const result=call('project_run',{delivery:true})
  assert.equal(result.scope,'full')
  assert.equal(result.reason,'docs-only')
  assert.equal(result.pending,true)
})

test('单根只读复用绑定，多根和换根拒绝歧义，所有写入仍需绑定',t=>{
  const {root,svc,page}=fixture(t)
  const b=tmpProject()
  t.after(()=>cleanup(b))
  assert.equal(svc.call('task_assets').page.testCount,1)
  assert.equal(svc.call('settings_get').project.binding,page.project.binding)
  assert.throws(()=>svc.call('project_run',{delivery:true}),/binding/)
  svc.bind([root,b])
  assert.throws(()=>svc.call('task_assets'),/绑定/)
  svc.bind([b])
  assert.throws(()=>svc.call('settings_get',{binding:page.project.binding}),/绑定/)
  fs.mkdirSync(path.join(b,'.e2e-suite'))
  fs.writeFileSync(path.join(b,'.e2e-suite/config.json'),JSON.stringify({schemaVersion:1,gate:{deliveryMode:'adaptive'}}))
  assert.throws(()=>settingsFor(b,'one'),/未知设置/)
})

test('精简目录显式开启，保留完整验收和证据读取，默认仍提供全部工具',()=>{
  function list(mode){
    const result=spawnSync(process.execPath,[script('mcp/server.mjs')],{encoding:'utf8',windowsHide:true,
      env:{...process.env,E2E_SUITE_TOOLSET:mode},input:'{"id":1,"method":"tools/list"}\n'})
    assert.equal(result.status,0,result.stderr)
    return JSON.parse(result.stdout).result.tools
  }
  const daily=list('daily'),all=list('')
  assert.ok(JSON.stringify(daily).length < JSON.stringify(all).length/2)
  assert.deepEqual(daily.map(t=>t.name).sort(),['baseline_prepare','project_overview','project_run','run_detail','task_get','task_start','task_verify'])
  assert.ok(all.some(t=>t.name==='task_repair'))
})
