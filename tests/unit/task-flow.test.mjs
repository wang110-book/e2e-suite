import {test} from 'node:test'
import assert from 'node:assert/strict'
import {summarizeFlow, flowTrend, trackTask, taskFlow} from '../../e2e-suite/lib/task-flow.mjs'
import {tmpProject,cleanup} from '../harness/project.mjs'

test('同一组连续拒绝最终受理只计一次，其他操作不替代恢复证据',()=>{
  const ev=(key,code)=>({key,code,ms:5})
  assert.deepEqual(summarizeFlow([ev('A','path'),ev('B'),ev('A','path'),ev('A','method'),ev('A'),ev('A'),ev('C','path')]),
    {calls:7,rejected:4,repeated:1,recovered:1,pending:1,durationMs:35,reasons:{path:3,method:1}})
})

test('统计按会话、任务与用例隔离，预览和只读不计入，窗口最多 100 条', t=>{
  const root=tmpProject()
  t.after(()=>cleanup(root))
  const send=(session,id,test,fail=false)=>trackTask({root},session,'task_backfill',{id,test},()=>{
    if (fail) throw Error('fail')
  })
  assert.throws(()=>send('a','1','x',true))
  send('b','1','x')
  send('a','2','x')
  send('a','1','y')
  assert.equal(taskFlow(root).recovered,0)
  send('a','1','x')
  assert.equal(taskFlow(root).recovered,1)
  for (let i=0;i<101;i++) send('a','1','x')
  assert.equal(taskFlow(root).calls,100)
  assert.equal(taskFlow(root).recovered,0)
  assert.ok(taskFlow(root).trend)
  assert.equal(taskFlow(root).trend.byTool.task_backfill,100)
})

test('flowTrend 计算均值、P95 与工具分布',()=>{
  const events=[10,20,30,40,100].map((ms,i)=>({name:i%2?'task_verify':'task_repair',ms}))
  assert.deepEqual(flowTrend(events),{avgMs:40,p95Ms:100,byTool:{task_repair:3,task_verify:2}})
  assert.deepEqual(flowTrend([]),{avgMs:0,p95Ms:0,byTool:{}})
})
