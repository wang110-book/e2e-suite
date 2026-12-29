import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {tmpProject,commitFixture,cleanup} from '../harness/project.mjs'
import {createProjectService} from '../../e2e-suite/mcp/project.mjs'
import {inventory} from '../../e2e-suite/lib/task-assets.mjs'
import {profile} from '../../e2e-suite/lib/task-cost.mjs'
import {nodeTargets,batchFeedback} from '../../e2e-suite/lib/feedback.mjs'
import {markEdit,stateFor} from '../../e2e-suite/lib/gate-core.mjs'

const src = 'export function amount(){return 2}\n'
const unit = "import test from 'node:test';import assert from 'node:assert/strict';import {amount} from '../a.mjs';test('price',()=>assert.equal(amount(),2))"
function setup(t) {
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}','a.mjs':src,
    'tests/a.test.mjs':unit,'tests/b.test.mjs':"import test from 'node:test';test('stock',()=>{})"})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const service=createProjectService('owner')
  service.bind([root])
  const {binding}=service.call('project_overview').project
  const call=(name,args={})=>service.call(name,{binding,...args})
  const write=(name,text)=>fs.writeFileSync(path.join(root,name),text)
  return {root,write,call}
}

test('索引按内容复用且隔离返回副本，同大小同时间改写和删除不能复用旧关系',t=>{
  const {root,write}=setup(t)
  const first=inventory(root)
  first.methods[0].definition.line=123
  first.tests[0].names.length=0
  const stats={}
  const next=profile(stats,()=>inventory(root))
  assert.equal(stats.reusedFiles,3)
  assert.equal(next.methods[0].definition.line,1)
  assert.deepEqual(next.tests[0].names,['price'])
  const filename=path.join(root,'a.mjs')
  const stamp=fs.statSync(filename).mtime
  write('a.mjs',src.replace('amount','number'))
  fs.utimesSync(filename,stamp,stamp)
  const delta={}
  const changed=profile(delta,()=>inventory(root))
  assert.equal(delta.parsedFiles,1)
  assert.equal(delta.reusedFiles,2)
  assert.deepEqual(changed.methods[0].callers,[])
  write('a.mjs',src)
  fs.unlinkSync(path.join(root,'tests/a.test.mjs'))
  assert.throws(()=>inventory(root))
  assert.equal(nodeTargets(root,['a.mjs']),undefined)
})

test('局部通过保留脏标记和全量义务，显式验证仍严格检查所有旧用例和运行成本',t=>{
  const {root,call,write}=setup(t)
  const {id,revision}=call('task_start',{title:'price',files:['a.mjs'],checks:[{test:'price',behavior:'same'}]})
  write('a.mjs',src+'// changed')
  markEdit(root,'a.mjs')
  const fast=call('project_run',{feedbackOnly:true})
  assert.equal(fast.reason,'feedback-only')
  assert.equal(fast.pending,true)
  assert.equal(fast.scope,'subset')
  assert.equal(fast.evidence.total,1)
  assert.ok(fs.existsSync(stateFor(root).markerPath))
  assert.equal(call('task_get',{id}).state,'planned')
  const verified=call('task_verify',{id,revision})
  assert.equal(verified.state,'verified')
  assert.equal(verified.history[0].total,2)
  const {cost}=call('project_overview').taskFlow
  assert.ok(cost.runnerMs>0 && cost.reusedFiles>0 && cost.gitMs>=0 && cost.saveMs>=0 && cost.recordMs>=0)
  assert.equal(call('project_run').scope,'full')
})

test('局部失败后全量复核；严格模式、共享调用、动态导入及入口变化不缩小范围',t=>{
  const {root,write,call}=setup(t)
  write('a.mjs',src.replace('2','0'))
  const result=call('project_run',{feedbackOnly:true})
  assert.equal(result.scope,'full')
  assert.equal(result.testResult,'failed')
  assert.equal(result.schedule.reason,'subset-fallback')
  const ov=call('project_overview')
  call('settings_update',{revision:ov.revision,operationId:'strict-mode',patch:{gateMode:'strict'}})
  const strict=call('project_run',{feedbackOnly:true})
  assert.equal(strict.schedule.reason,'strict')
  assert.equal(strict.scope,'full')
  write('b.mjs',"export {amount} from './a.mjs'")
  assert.equal(nodeTargets(root,['a.mjs','b.mjs']),undefined)
  write('b.mjs',"const lazy = import('./a.mjs')")
  assert.equal(nodeTargets(root,['a.mjs','b.mjs']),undefined)
  write('package.json','{"scripts":{"test":"node --test","pretest":"echo start"}}')
  assert.equal(nodeTargets(root,['a.mjs']),undefined)
})

test('短时间内仅合并相同项目和参数的开发反馈，窗口结束后重新调度',async()=>{
  let calls=0
  const submit=batchFeedback(()=>++calls,5)
  assert.deepEqual(await Promise.all(['p','p','q'].map(binding=>submit({binding}))),[1,1,2])
  assert.equal(await submit({binding:'p'}),3)
})
