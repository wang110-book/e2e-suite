import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { protectionFor, runDetail } from '../../e2e-suite/lib/project-store.mjs'

const impl = 'export function amount(n){return n*2}'
const suite = "import test from 'node:test';import assert from 'node:assert/strict';import {amount} from './amount.mjs';"
const original = suite + "test('ordinary',()=>assert.equal(amount(2),4))"
const spec = {title:'数量封顶',files:['amount.mjs'],checks:[{test:'cap',behavior:'最多计三件'}]}
const added = suite + "test('cap',()=>assert.equal(amount(4),6))"
function project(t,files={}) {
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}','amount.mjs':impl,...files})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const svc=createProjectService('owner')
  svc.bind([root])
  const {binding}=svc.call('project_overview').project
  const write=(name,s)=>fs.writeFileSync(path.join(root,name),s)
  let current
  const step=(verb,arg={})=>{
    const ref=current?{id:current.id,revision:current.revision}:{}
    current=svc.call('task_'+verb,{binding,...ref,...arg})
    return current
  }
  return {root,step,write}
}

test('无用例项目先保护旧行为再开发，保留空项目证据和新基线来源',t=>{
  const {root,step,write}=project(t)
  const task=step('start',spec)
  assert.equal(task.reason,'characterization-required')
  assert.equal(task.guidance.reason,'characterization-required')
  assert.equal(task.guidance.canBackfill,false)
  assert.equal(task.level,2)
  assert.equal(task.bootstrap.source,undefined)
  assert.equal(runDetail(root,task.beforeRun).reason,'no-tests-executed')
  assert.equal(protectionFor(root),null)
  assert.throws(()=>step('repair',{file:'amount.mjs',before:'n*2',after:'6',failure:'cap',reason:'cap'}),/无修改前/)
  assert.throws(()=>step('characterize'),/特征测试文件/)
  write('old.test.mjs',original)
  const p=step('characterize')
  assert.equal(p.level,3)
  assert.equal(p.bootstrap.status,'characterized')
  assert.deepEqual(p.protectedCases,['ordinary'])
  assert.deepEqual(p.guidance.protectedFiles,['old.test.mjs'])
  assert.equal(protectionFor(root).initialRun,task.beforeRun)
  assert.equal(runDetail(root,p.bootstrap.runId).testResult,'passed')
  assert.throws(()=>step('characterize'),/仅零测试/)
  write('new.test.mjs',added)
  const failed=step('verify')
  assert.equal(failed.assessment.requirements,'failed')
  assert.equal(failed.assessment.protection,'passed')
  write('amount.mjs',impl.replace('n*2','Math.min(n,3)*2'))
  const done=step('verify')
  assert.equal(done.state,'verified')
  assert.equal(done.assessment.health,'passed')
  write('old.test.mjs',original.replace('4','3'))
  assert.throws(()=>step('verify'),/受保护/)
})

test('没有历史保护也可检查需求，改完代码后不得倒推基线',t=>{
  const {root,step,write}=project(t)
  step('start',spec)
  write('amount.mjs',impl.replace('n*2','Math.min(n,3)*2'))
  write('new.test.mjs',added)
  assert.throws(()=>step('characterize'),/原实现/)
  const result=step('verify')
  assert.equal(result.assessment.requirements,'passed')
  assert.equal(result.assessment.protection,'unknown')
  assert.equal(result.state,'pending')
  assert.equal(result.level,2)
  assert.equal(protectionFor(root),null)
})

test('跳过、失败或冒充需求的用例不能升级保护',t=>{
  const {root,step,write}=project(t)
  step('start',spec)
  for(const content of [original.replace("test('","test.skip('"),original.replace(',4)',',5)'),original.replace('ordinary','cap')]){
    write('check.test.mjs',content)
    const attempt=step('characterize',{view:'compact'})
    assert.equal(attempt.state,'pending')
    assert.equal(attempt.bootstrap.lastAttempt.accepted,false)
    assert.ok(attempt.bootstrap.lastAttempt.runId)
    assert.equal(protectionFor(root),null)
  }
  write('check.test.mjs',original)
  assert.equal(step('characterize').bootstrap.runs.length,4)
})

test('已有用例全部跳过不能冒充零测试项目',t=>{
  const {step}=project(t,{'old.test.mjs':original.replace("test('","test.skip('")})
  assert.throws(()=>step('start',spec),/no-tests-executed/)
})

test('清理 ID 必须真实通过，历史失败和本轮新增的无关失败分别列出',t=>{
  const {root,step,write}=project(t,{'old.test.mjs':original,'legacy.test.mjs':suite+"test('invoice',()=>assert.fail())"})
  const m={id:'amount.mjs#amount',purpose:'计价',output:'分',sideEffects:'记录统计',cleanupNote:'复位统计'}
  const checks=[{test:'ordinary',behavior:'保留原价'},{test:'reset counter',behavior:'清理统计'}]
  assert.throws(()=>step('start',{...spec,checks,methods:[{...m,cleanup:'复位后退出'}]}),e=>e.details.code==='unknown-cleanup-test')
  assert.equal(protectionFor(root),null)
  step('start',{...spec,checks,methods:[{...m,cleanup:'reset counter'}]})
  const missing=step('verify')
  assert.equal(missing.reason,'missing-evidence')
  assert.equal(missing.methods[0].cleanupStatus,'pending')
  write('cleanup.test.mjs',suite+"test('reset counter',()=>assert.fail())")
  const bad=step('verify')
  assert.equal(bad.methods[0].cleanupStatus,'failed')
  assert.equal(bad.assessment.requirements,'failed')
  write('cleanup.test.mjs',suite+"test('reset counter',()=>assert.equal(amount(0),0))")
  const done=step('verify')
  assert.equal(done.state,'completed-with-history')
  assert.equal(done.methods[0].cleanupStatus,'passed')
  assert.equal(done.assessment.requirements,'passed')
  assert.equal(done.assessment.health,'failed')
  assert.equal(runDetail(root,done.assessment.runId).decision,'block')
  write('extra.test.mjs',suite+"test('external',()=>assert.fail())")
  const blocked=step('verify')
  assert.equal(blocked.state,'pending')
  assert.deepEqual(blocked.assessment.unexpected,['external'])
  assert.deepEqual(blocked.assessment.historical,['invoice'])
})
