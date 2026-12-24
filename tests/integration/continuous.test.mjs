import {test} from 'node:test'
import {spawnSync} from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {tmpProject,commitFixture,cleanup} from '../harness/project.mjs'
import {createProjectService} from '../../e2e-suite/mcp/project.mjs'
import {finishManaged} from '../../e2e-suite/lib/managed.mjs'
import {git} from '../../e2e-suite/lib/task-assets.mjs'
import {projectDir,protectionFor} from '../../e2e-suite/lib/project-store.mjs'
import {runGate} from '../../e2e-suite/lib/gate-core.mjs'

const a='export const first=1\n'
const b='export const second=1\n'
const header="import test from 'node:test';import assert from 'node:assert/strict';"
const sum=header+"import {first} from '../a.mjs';import {second} from '../b.mjs';test('sum',()=>assert.equal(first+second,5))"
const spec={title:'合计',files:['a.mjs','b.mjs'],checks:[{test:'sum',behavior:'合计为 5'}]}
const edits=[{file:'a.mjs',before:'first=1',after:'first=2'},{file:'b.mjs',before:'second=1',after:'second=3'}]
const batch={edits,reason:'联动修改两个模块',requestId:'group-one'}
function fixture(t){
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}','a.mjs':a,'b.mjs':b,
    'tests/old.test.mjs':header+"test('old',()=>{})"})
  t.after(()=>cleanup(root))
  const head=commitFixture(root)
  const svc=createProjectService('one',{defaultView:'compact'})
  svc.bind([root])
  const {project:{binding}}=svc.call('project_overview')
  const call=(name,args={})=>svc.call(name,{binding,...args})
  const update=patch=>call('settings_update',{operationId:randomUUID(),revision:call('project_overview').revision,patch})
  update({level:4,taskRepair:true,mode:'autonomous',repairLimit:3,deliveryMode:'adaptive'})
  const write=(f,s)=>fs.writeFileSync(path.join(root,f),s)
  const read=f=>fs.readFileSync(path.join(root,f),'utf8')
  const start=()=>call('task_start',spec)
  const verify=(args={})=>call('task_verify',{view:'repair',...args})
  const ref=task=>({id:task.id,revision:task.revision})
  const fix=(task,patch=batch)=>call('task_repair',{view:'repair',...ref(task),...patch})
  const full=t=>call('task_get',{id:t.id,view:'full'})
  const red=()=>{start();write('tests/sum.test.mjs',sum);return verify()}
  return {root,head,call,update,write,read,start,verify,ref,fix,full,red}
}

test('整批预检拒绝越界、重叠、混用与无效原文，全部合法才一次写入和全量验收',t=>{
  const {red,read,full,fix}=fixture(t)
  const failed=red()
  assert.equal(failed.state,'repairable')
  for (const patch of [
    {edits:[edits[0],{...edits[1],file:'tests/old.test.mjs'}]},
    {edits:[edits[0],{...edits[1],before:'absent'}]},
    {edits:[edits[0],edits[0]]},{edits:[]},{edits:Array(9).fill(edits[0])},
    {file:'a.mjs'},{edits:[edits[0],{...edits[1],hidden:true}]}]) {
    assert.throws(()=>fix(failed,{...batch,...patch}),e=>['invalid-batch','out-of-scope','invalid-patch'].includes(e.details?.code))
  }
  assert.equal(read('a.mjs'),a)
  assert.equal(read('b.mjs'),b)
  assert.equal(full(failed).used,0)
  const done=fix(failed)
  assert.equal(done.state,'verified')
  const record=full(done)
  assert.equal(record.history.length,2)
  assert.equal(record.used,1)
  assert.equal(record.externalAttempts,0)
  assert.deepEqual(record.history[1].changes.patches.map(x=>x.status),['applied','applied'])
  assert.ok(!JSON.stringify(record.history[1].edit).includes('first=2'))
  assert.equal(fix(failed).executed,false)
  assert.throws(()=>fix(failed,{...batch,edits:[edits[0],{...edits[1],after:'second=4'}]}),e=>e.details.code==='request-reused')
})

test('第二个文件替换抛错回滚整批，重复请求不写入，恢复时整批只扣一次',t=>{
  const {red,read,call,full,fix,verify,write}=fixture(t)
  const fail=red()
  const rename=fs.renameSync
  try {
    fs.renameSync=(src,dst)=>{if(path.basename(dst)==='b.mjs') throw Error('interrupt');return rename(src,dst)}
    assert.throws(()=>fix(fail),/interrupt/)
  } finally {fs.renameSync=rename}
  assert.equal(read('a.mjs'),a)
  assert.equal(read('b.mjs'),b)
  assert.equal(fix(fail).executed,false)
  const pending=call('task_get',{view:'repair'})
  assert.deepEqual(pending.interrupted.map(e=>e.status),['unchanged','unchanged'])
  assert.equal(pending.next,'task_verify')
  write('a.mjs',a.replace('1','2'))
  write('b.mjs',b.replace('1','3'))
  const done=verify()
  assert.equal(done.state,'verified')
  assert.equal(full(done).used,1)
})

test('原生编辑自动续接唯一任务，多个待办、无绑定和显式过期版本不能隐式写入',t=>{
  const {root,call,red,verify,ref,full,write,fix}=fixture(t)
  assert.equal(verify().next,'no-open-task')
  assert.equal(call('task_verify',{view:'compact'}).next,'no-open-task')
  const failed=red()
  write('a.mjs',a.replace('1','2'))
  const one=verify()
  assert.equal(one.id,failed.id)
  assert.equal(full(one).history.at(-1).changes.kind,'initial')
  assert.throws(()=>verify(ref(failed)),e=>e.details.code==='stale-revision')
  write('b.mjs',b.replace('1','3'))
  const done=verify()
  assert.equal(done.state,'verified')
  assert.equal(done.budget.used,1)
  assert.equal(full(done).history.at(-1).changes.kind,'external-repair')
  assert.throws(()=>fix(failed),e=>e.details.code==='stale-revision')
  commitFixture(root)
  const task=call('task_start',spec)
  call('task_start',{...spec,title:'另一个任务'})
  assert.equal(verify().next,'select-task')
  assert.equal(call('task_verify',{view:'compact'}).candidates.length,2)
  assert.equal(finishManaged(root,root,'one','stop').reason,'ambiguous-task')
  assert.equal(full(task).history.length,0)
  write('b.mjs',b)
  assert.equal(finishManaged(root,root,'one','stop2').decision,'block')
  assert.equal(full(task).history.length,0)
  const other=createProjectService('two')
  other.bind([root])
  assert.throws(()=>other.call('task_verify',{view:'repair'}),/缺少参数 binding/)
  assert.equal(other.call('task_get',{view:'repair'}).next,'no-open-task')
})

test('证据复用只确认旧收据，缺失记录、权限变更、源码变化及明确复验都执行新运行',t=>{
  const {root,red,fix,verify,full,ref,update,write}=fixture(t)
  let done=fix(red())
  const reuse=()=>verify({...ref(done),reuseRunId:done.runId})
  const receipt=reuse()
  assert.equal(receipt.executed,false)
  assert.equal(receipt.state,undefined)
  assert.equal(full(done).history.length,2)
  update({taskRepair:false})
  done=reuse()
  assert.equal(done.state,'verified')
  assert.equal(full(done).history.length,3)
  fs.unlinkSync(path.join(projectDir(root),'runs',done.runId+'.json'))
  done=reuse()
  assert.equal(full(done).history.length,4)
  done=verify(ref(done))
  assert.equal(full(done).history.length,5)
  write('input.json','{}')
  done=reuse()
  assert.equal(full(done).history.length,6)
  fs.unlinkSync(path.join(root,'input.json'))
  done=reuse()
  assert.equal(full(done).history.length,7)
  assert.equal(reuse().executed,false)
  write('a.mjs',a)
  const redAgain=reuse()
  assert.equal(redAgain.assessment.requirements,'failed')
  assert.equal(full(done).history.length,8)
})

test('干净开工积累跨轮通过用例，改名或删减不能通过，同级分支不继承',t=>{
  const {root,head,start,red,fix,write,verify,ref}=fixture(t)
  fix(red())
  const baseline=protectionFor(root)
  const second=commitFixture(root)
  write('tests/sum.test.mjs',sum.replace('assert.equal(first+second,5)','assert.ok(first+second)'))
  assert.equal(runGate(root,{force:true,full:true}).reason,'assertion-review')
  // 新任务创建前，也必须发现刚提交的用例被同数量的新名称替换。
  write('tests/sum.test.mjs',sum.replace("'sum'","'new-name'"))
  assert.deepEqual(runGate(root,{force:true,full:true}).missingCases,['sum'])
  write('tests/sum.test.mjs',sum)
  const task=start()
  assert.equal(verify(ref(task)).state,'verified')
  write('tests/sum.test.mjs',sum.replace("'sum'","'replacement'"))
  commitFixture(root)
  const reduced=runGate(root,{force:true,full:true})
  assert.equal(reduced.reason,'coverage-reduced')
  assert.deepEqual(reduced.missingCases,['sum'])
  assert.throws(start,/保护证据不足/)
  assert.equal(protectionFor(root).id,baseline.id)
  git(root,'checkout','-q','--detach',head)
  write('b.mjs',b+'// sibling')
  commitFixture(root)
  assert.equal(runGate(root,{force:true,full:true}).decision,'pass')
  git(root,'checkout','-q','--detach',second)
  fs.unlinkSync(path.join(root,'tests/sum.test.mjs'))
  assert.equal(runGate(root,{force:true,full:true}).reason,'coverage-reduced')
})

test('失败后新增独立补测可直接批量修复，所有新增用例必须执行，重发不重复扣费',t=>{
  const {red,write,call,fix,full}=fixture(t)
  const failed=red()
  write('tests/edge.test.mjs',sum.replace("'sum'","'edge'"))
  const brief=call('task_get',{view:'repair'})
  assert.deepEqual(brief.pendingTests,['tests/edge.test.mjs'])
  assert.equal(brief.next,'task_repair')
  const done=fix(failed)
  assert.equal(done.state,'verified')
  assert.deepEqual(done.includedTests,['tests/edge.test.mjs'])
  assert.equal(full(done).history.length,2)
  assert.equal(full(done).history.at(-1).total,3)
  assert.equal(fix(failed).executed,false)
  assert.equal(full(done).used,1)
})

test('新增测试合并仍拒绝同名、入口变动、其他修改及未执行用例',t=>{
  const {red,write,root,read,fix,full}=fixture(t)
  const failed=red()
  const edge='tests/edge.test.mjs'
  const reject=()=>assert.throws(()=>fix(failed),e=>e.details?.code==='snapshot-changed')
  write(edge,sum)
  reject()
  write(edge,sum.replace("'sum'","'edge'"))
  write('data.json','{}')
  reject()
  fs.unlinkSync(path.join(root,'data.json'))
  write('a.mjs',a+'// change')
  reject()
  write('a.mjs',a)
  write('tests/sum.test.mjs',sum+'// change')
  reject()
  write('tests/sum.test.mjs',sum)
  assert.equal(full(failed).used,0)
  assert.equal(read('b.mjs'),b)
  write(edge,header+"if(false)test('never',()=>{})")
  const result=fix(failed)
  assert.equal(result.state,'pending')
  assert.ok(result.missing.includes('never'))
})

test('修复联动文件时在副本确认循环创建的动态用例，交接读取只给计划',t=>{
  const {red,write,call,fix,full,root}=fixture(t)
  const failed=red()
  write('tests/dynamic.test.mjs',header+"import {first} from '../a.mjs';import {second} from '../b.mjs';for (const [n,v] of [[1,first],[2,second]]) test(`dynamic-${n}`,()=>assert.equal(v,n+1))")
  const hint=call('task_get',{view:'repair'})
  assert.deepEqual(hint.pendingTests,['tests/dynamic.test.mjs'])
  const done=fix(failed)
  assert.equal(done.state,'verified',JSON.stringify(done))
  const record=full(done)
  assert.equal(record.history.length,2)
  assert.equal(record.history.at(-1).total,4)
  assert.deepEqual(record.history.at(-1).edit.includedTests[0].names,['dynamic-1','dynamic-2'])
  assert.equal(record.used,1)
  commitFixture(root)
  fs.unlinkSync(path.join(root,'tests/dynamic.test.mjs'))
  commitFixture(root)
  const reduced=runGate(root,{force:true,full:true})
  assert.equal(reduced.reason,'coverage-reduced')
  assert.ok(reduced.missingCases.includes('dynamic-1'))
})

test('动态同名、跳过、候选失败或清单随实现改变均不写入，不扣预算',t=>{
  const {red,write,fix,full,read}=fixture(t)
  const failed=red()
  for (const body of [
    "for(const n of ['sum']) test(n,()=>{})",
    "for(const n of ['x','x']) test(n,()=>{})",
    "for(const n of ['x']) test(n,{skip:true},()=>{})",
    "for(const n of ['x']) test(n,()=>assert.fail())",
    "import {first} from '../a.mjs';test(String(first),()=>{})"
  ]) {
    write('tests/dynamic.test.mjs',header+body)
    assert.throws(()=>fix(failed),e=>e.details?.code==='dynamic-unverified')
    assert.equal(read('a.mjs'),a)
    assert.equal(full(failed).used,0)
  }
})

test('回滚保留用户在两次写入之间保存的内容，恢复视图标记冲突',t=>{
  const {red,read,write,fix,call}=fixture(t)
  const failed=red()
  const rename=fs.renameSync
  try {
    fs.renameSync=(src,dst)=>{
      if(path.basename(dst)==='b.mjs'){
        write('a.mjs','export const first=777')
        throw Error('interrupt')
      }
      return rename(src,dst)
    }
    assert.throws(()=>fix(failed),e=>e.details?.code==='rollback-conflict')
  } finally {fs.renameSync=rename}
  assert.equal(read('a.mjs'),'export const first=777')
  assert.deepEqual(call('task_get',{view:'repair'}).interrupted.map(e=>e.status),['modified','unchanged'])
})

test('修复进程直接退出仍保留部分写入，接续时不重放补丁',t=>{
  const {root,red,read,call,ref,fix,write,verify,full}=fixture(t)
  const fail=red()
  const child=[
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    "import {createProjectService} from "+JSON.stringify(new URL('../../e2e-suite/mcp/project.mjs',import.meta.url).href),
    "const svc=createProjectService('one',{defaultView:'compact'})",
    "svc.bind([process.env.REPAIR_FIXTURE])",
    "const {binding}=svc.resolveProject({})",
    "const rename=fs.renameSync",
    "fs.renameSync=(src,dst)=>{if(path.basename(dst)==='b.mjs')process.exit(47);return rename(src,dst)}",
    "svc.call('task_repair',{binding,...JSON.parse(process.env.REPAIR_ARGS)})",
  ].join('\n')
  const result=spawnSync(process.execPath,['--input-type=module','-e',child],{windowsHide:true,encoding:'utf8',timeout:30000,
    env:{...process.env,REPAIR_FIXTURE:root,REPAIR_ARGS:JSON.stringify({view:'repair',...ref(fail),...batch})}})
  assert.equal(result.status,47,result.stderr)
  assert.equal(read('a.mjs'),a.replace('1','2'))
  assert.equal(read('b.mjs'),b)
  assert.equal(fix(fail).executed,false)
  const pending=call('task_get',{view:'repair'})
  assert.deepEqual(pending.interrupted.map(e=>e.status),['applied','unchanged'])
  write('b.mjs',b.replace('1','3'))
  const done=verify()
  assert.equal(done.state,'verified')
  assert.equal(full(done).used,1)
})
