import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {createProjectService} from '../../e2e-suite/mcp/project.mjs'
import {combinations,expected} from '../../e2e-suite/lib/behavior-plan.mjs'
import {inventory,publicEntry} from '../../e2e-suite/lib/task-assets.mjs'
import {tmpProject,cleanup,commitFixture} from '../harness/project.mjs'

const rule={method:'order.mjs#loyalty',domains:[[0,100000],[false,true]],
  expect:['min',200,['mul',2,['floorDiv',['sub','$0',['if','$1',['floorDiv','$0',10],0]],100]]]}
const code='export function loyalty(n,vip){return Math.min(200,2*Math.floor((vip?n-Math.floor(n/10):n)/100))}\n'
const bad={examples:[[[0,true],0],[[99,false],0],[[100,false],2],[[100,true],0],[[109,true],0],
  [[110,true],2],[[11110,true],198],[[11111,true],200],[[100000,true],200]]}
const file='tests/r50.test.mjs'
const ref=({id,revision})=>({id,revision})
function fixture(t,{implementation=code,contract=rule,settings={},behavior='按会员实付金额计算积分'}={}) {
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}','order.mjs':implementation,
    ...(contract?{'e2e.behaviors.json':JSON.stringify({r50:contract})}:{}),
    'tests/old.test.mjs':"import test from 'node:test';test('old',()=>{})"})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const svc=createProjectService('one',{defaultView:'compact'})
  svc.bind([root])
  const {binding}=svc.call('project_overview').project
  const call=(name,args={})=>svc.call(name,{binding,...args})
  const start=()=>call('task_start',{title:'行为检查',files:['order.mjs'],checks:[{test:'r50',behavior}],
    methods:[{id:rule.method,purpose:'计算',output:'整数',sideEffects:false}],...settings})
  const verify=(task,opts={})=>call('task_verify',{...ref(task),view:'repair',...opts})
  const correct=(task,opts={})=>call('task_correct_test',{...ref(task),file,reason:'按开工时登记的规则重新计算',fromPlan:true,...opts})
  const backfill=(task,matrix=bad)=>call('task_backfill',{...ref(task),file,test:'r50',method:rule.method,matrix})
  const read=f=>fs.readFileSync(path.join(root,f),'utf8')
  const write=(f,s)=>fs.writeFileSync(path.join(root,f),s)
  return {root,start,verify,correct,backfill,call,read,write}
}

test('50 轮反例：只改首次失败矩阵的错误预期，保留其余输入和历史，严格复验',t=>{
  const {start,verify,correct,backfill,read,call}=fixture(t)
  const task=start()
  assert.equal(task.testPlan[0].strategy,'property')
  const failure=verify(backfill(task))
  assert.equal(failure.next,'task_correct_test')
  assert.equal(failure.expectationReview.changed,1)
  assert.equal(failure.behavior.passed,0)
  const original=read(file),old=read('tests/old.test.mjs')
  assert.throws(()=>correct(failure,{decode:['/args/0']}))
  assert.throws(()=>correct(failure,{expected:2}))
  const fixed=correct(failure)
  assert.equal(fixed.state,'verified',JSON.stringify(fixed))
  assert.equal(fixed.behavior.passed,9)
  const full=call('task_get',{id:task.id,view:'full'})
  assert.equal(full.used,0)
  assert.equal(full.history.length,2)
  assert.deepEqual(full.history[1].correction.changed,[5])
  assert.equal(full.history[1].correction.previousRun,failure.runId)
  assert.equal(full.rules,undefined)
  assert.equal(full.originals,undefined)
  assert.equal(read('tests/old.test.mjs'),old)
  assert.equal(read('order.mjs'),code)
  const lines=read(file).split('\n')
  assert.equal(lines.length,original.split('\n').length)
  assert.equal(lines.filter((s,i)=>s!==original.split('\n')[i]).length,1)
  assert.throws(()=>correct(fixed),/已.*通过/)
})

test('候选修正仍失败、开工规则改变、实现漂移和无依据都不改写',t=>{
  const f=fixture(t,{implementation:code.replace('2*Math','3*Math')})
  const failure=f.verify(f.backfill(f.start()))
  const before=f.read(file)
  assert.throws(()=>f.correct(failure),e=>e.details?.code==='candidate-failed')
  f.write('order.mjs',code)
  assert.throws(()=>f.correct(failure),/快照/)
  f.write('e2e.behaviors.json','{}')
  assert.throws(()=>f.correct(failure),/业务规则/)
  assert.equal(f.read(file),before)
  const g=fixture(t,{contract:null})
  const red=g.verify(g.backfill(g.start()))
  assert.equal(red.expectationReview,undefined)
  assert.throws(()=>g.correct(red),/依据/)
})

test('首验自动计划一次生成并验证，同请求不重复执行，既有手写用例优先',t=>{
  const f=fixture(t)
  const task=f.start()
  const result=f.verify(task,{requestId:'all'})
  assert.equal(result.state,'verified')
  assert.equal(result.behavior.passed,64)
  assert.equal(f.verify(task,{requestId:'all'}).executed,false)
  const g=fixture(t,{contract:null,behavior:'0至9件收5元，10至20件收0元',implementation:'export function loyalty(n){return n<10?5:0}'})
  const range=g.start()
  assert.equal(range.testPlan[0].strategy,'range')
  g.write('tests/manual.test.mjs',"import test from 'node:test';import {loyalty} from '../order.mjs';test('r50',()=>loyalty(9))")
  assert.equal(g.verify(range).state,'verified')
  assert.equal(fs.existsSync(path.join(g.root,file)),false)
})

test('自动分段补测实际检出内部错误；禁用或缺少可用预期不写测试',t=>{
  const options={contract:null,behavior:'0至9件收5元，10至20件收0元',
    implementation:'export function loyalty(n){return n===3?4:n<10?5:0}'}
  const f=fixture(t,options)
  const fail=f.verify(f.start())
  assert.equal(fail.behavior.planned,21)
  assert.equal(fail.assessment.requirements,'failed')
  assert.equal(fail.expectationReview,undefined)
  const g=fixture(t,{...options,settings:{autoBackfill:false}})
  assert.equal(g.verify(g.start()).state,'pending')
  assert.equal(fs.existsSync(path.join(g.root,file)),false)
})

test('首验公式补测经授权的公开入口，入口失效不能被实现直连掩盖',t=>{
  const api="export {loyalty} from './order.mjs'\n"
  const f=fixture(t,{settings:{files:['order.mjs','api.mjs']}})
  f.write('api.mjs',api)
  commitFixture(f.root)
  const task=f.start()
  const result=f.verify(task)
  assert.equal(result.state,'verified')
  assert.match(f.read(file),/\.\.\/api\.mjs/)
  assert.equal(f.call('task_get',{id:task.id,view:'full'}).added[0].via,'api.mjs')
  f.write('api.mjs','export function loyalty(){return -1}\n')
  assert.equal(f.verify(result).assessment.requirements,'failed')
})

test('公开入口歧义、未授权、含执行逻辑或转出别名时不推断 via',t=>{
  const f=fixture(t)
  const api="export {loyalty} from './order.mjs'\n"
  f.write('api.mjs',api)
  f.write('other.mjs',api)
  const find=(...files)=>{
    const a=inventory(f.root)
    return publicEntry(f.root,files,a,a.methods.find(m=>m.id===rule.method))
  }
  assert.equal(find('order.mjs'),undefined)
  assert.equal(find('api.mjs','other.mjs'),undefined)
  assert.equal(find('api.mjs'),'api.mjs')
  for (const source of [api+'run()\n',api.replace('loyalty','loyalty as credit'),api.replace('order','other')]) {
    f.write('api.mjs',source)
    assert.equal(find('api.mjs'),undefined)
  }
})

test('库存规则确定性组合，覆盖极值、相等和相邻关系，限制整数和表达式',()=>{
  const stock={domains:[[0,1000],[0,1000]],expect:['max',0,['sub','$0','$1']]}
  const {examples}=combinations(stock)
  assert.equal(examples.length,64)
  assert.deepEqual(examples,combinations(stock).examples)
  for (const [a,b] of [[0,0],[0,1000],[1000,0],[500,499],[500,500],[500,501]]) {
    assert.ok(examples.some(([[x,y],v])=>x===a && y===b && v===Math.max(0,a-b)))
  }
  const small=combinations({...stock,domains:[[0,5],[0,7]]})
  assert.equal(small.examples.length,48)
  const pay={domains:[[0,10000],[0,12000]],expect:['floorDiv',['mul','$0','$1'],10000]}
  const rows=combinations(pay).examples
  for (const rate of [9999,10000,10001]) assert.ok(rows.some(([[a,b]])=>a===1 && b===rate))
  assert.deepEqual(combinations({...pay,anchors:[[777,1234]]}).examples[0],[[777,1234],95])
  assert.throws(()=>combinations({...pay,anchors:[[777,12001]]}))
  assert.throws(()=>combinations({...pay,anchors:Array(33).fill([1,1])}))
  assert.equal(expected(rule,[110,true]),0)
  assert.equal(expected(rule,[111,true]),2)
  assert.throws(()=>expected(rule,[110,1]))
  for (const expr of [['floorDiv',1,0],['mul',Number.MAX_SAFE_INTEGER,2],['eval',1,2],['constructor',1,2]]) {
    assert.throws(()=>expected({...stock,expect:expr},[1,2]))
  }
})

test('单方法首验提供矩阵时合并生成，拒绝混用回执及重复覆盖',t=>{
  const f=fixture(t,{contract:null})
  const task=f.start()
  assert.equal(task.testPlan[0].strategy,'supply-matrix')
  const matrix={examples:[[[110,true],0],[[111,true],2]]}
  assert.throws(()=>f.verify(task,{matrix,requestId:'a'}),/混用/)
  assert.equal(fs.existsSync(path.join(f.root,file)),false)
  const done=f.verify(task,{matrix})
  assert.equal(done.behavior.passed,2)
  assert.equal(done.state,'verified')
  assert.throws(()=>f.verify(done,{matrix}),e=>e.details?.code==='plan-unavailable')
})

test('库存两维全量覆盖能检出第三十七件的隐蔽错误，测试文件规模有界',t=>{
  const stock={method:rule.method,domains:[[0,63],[0,63]],expect:['max',0,['sub','$0','$1']]}
  const f=fixture(t,{implementation:'export function loyalty(total,held){return total===37 && held===12?24:Math.max(0,total-held)}',
    contract:stock,behavior:'可用库存不得低于零'})
  const fail=f.verify(f.start())
  assert.equal(fail.behavior.planned,4096)
  assert.equal(fail.behavior.gaps,0)
  assert.equal(fail.assessment.requirements,'failed')
  assert.ok(f.read(file).length<90000)
  assert.throws(()=>f.correct(fail),/依据/)
})

test('实现与预期同错时保留通过的断言，但拒绝业务验收并提示独立规则冲突',t=>{
  const f=fixture(t,{implementation:code.replace('return Math.min','return n===110 && vip?2:Math.min')})
  const result=f.verify(f.start(),{matrix:bad})
  assert.equal(result.state,'pending')
  assert.equal(result.reason,'expectation-conflict')
  assert.equal(result.failureKind,'expectation-conflict')
  assert.deepEqual(result.conflicts,['r50'])
  assert.equal(result.assessment.requirements,'failed')
  assert.equal(result.behavior.passed,0)
  assert.throws(()=>f.correct(result),/已经通过/)
})

test('跨服务中断后凭摘要接续已生成测试，不重放写入也不重复扣费',t=>{
  const f=fixture(t)
  const start=f.start()
  const link=fs.linkSync, write=fs.writeFileSync
  const interrupt=target=>{
    if (typeof target==='string' && path.basename(target)===path.basename(file)) {
      assert.ok(f.read(file).length>0)
      throw Error('模拟进程中断')
    }
  }
  fs.linkSync=(src,target)=>{link(src,target); interrupt(target)}
  fs.writeFileSync=(target,...args)=>{
    write(target,...args)
    if (args[1]?.flag==='wx') interrupt(target)
  }
  try {assert.throws(()=>f.verify(start),/模拟进程中断/)}
  finally {fs.linkSync=link; fs.writeFileSync=write}
  const source=f.read(file)
  const service=createProjectService('one',{defaultView:'compact'})
  service.bind([f.root])
  const {binding}=service.call('project_overview').project
  const hint=service.call('task_get',{binding,view:'repair'})
  assert.equal(hint.resume.file,file)
  assert.equal(hint.next,'task_verify')
  assert.throws(()=>service.call('task_verify',{binding,view:'repair',matrix:bad}),/不带矩阵/)
  const done=service.call('task_verify',{binding,view:'repair'})
  assert.equal(done.state,'verified')
  assert.equal(done.resumedTest,file)
  assert.equal(done.coverageSource,'plan')
  assert.equal(done.budget.used,0)
  assert.equal(f.read(file),source)
  const full=service.call('task_get',{binding,id:start.id,view:'full'})
  assert.equal(full.added.length,1)
  assert.ok(full.history[0].elapsedMs>0)
})

test('大范围显式成本控制分层抽样数量，未配置成本仍保持保守策略',t=>{
  const f=fixture(t,{contract:{...rule,perCallUs:100}})
  const done=f.verify(f.start())
  assert.equal(done.behavior.passed,1024)
  assert.equal(done.coverageSource,'plan')
  assert.equal(done.state,'verified')
})

test('交接返回可执行的补测方案，免费分段与手动提供矩阵的来源可区分',t=>{
  const f=fixture(t,{contract:null,behavior:'0至9件免费，10至20件收5元',implementation:'export function loyalty(n){return n<10?0:5}'})
  const t1=f.start()
  assert.equal(f.call('task_get',{id:t1.id,view:'repair'}).autoBackfill,true)
  assert.equal(f.verify(t1).behavior.passed,21)
  const g=fixture(t,{contract:null})
  const t2=g.start()
  const h=g.call('task_get',{view:'repair'})
  assert.equal(h.testPlan[0].strategy,'supply-matrix')
  assert.equal(h.autoBackfill,false)
  assert.equal(g.verify(t2,{matrix:{examples:[[[110,true],0]]}}).coverageSource,'combined')
})

test('仅显式确认无副作用且唯一时简化方法登记',t=>{
  const opts={contract:null,implementation:'export function loyalty(n){return n<10?0:5}',settings:{methods:undefined,
    checks:[{test:'r50',behavior:'0到9件免费，10到20件收5元',pure:true}]}}
  const f=fixture(t,opts)
  assert.equal(f.verify(f.start()).behavior.passed,21)
  const g=fixture(t,{...opts,implementation:opts.implementation+'\nexport function other(n){return n}'})
  assert.throws(()=>g.start(),e=>e.details?.code==='ambiguous-pure-method')
})
