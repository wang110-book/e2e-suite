import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {createProjectService} from '../../e2e-suite/mcp/project.mjs'
import {variants} from '../../e2e-suite/lib/behavior-probe.mjs'
import {expandBehavior,planBehavior,requirementRange} from '../../e2e-suite/lib/behavior.mjs'
import {tmpProject,cleanup,commitFixture} from '../harness/project.mjs'

const source='export function price(n,member){return n>=10 ? 0 : member ? 2 : 5}\n'
const group={args:[0,false],index:0,max:20,bands:[[0,5],[10,0]]}
const matrix={ranges:[group,{...group,args:[0,true],bands:[[0,2],[10,0]]}],examples:[[[8,false],5]]}
const setup=(t,implementation=source,behavior='会员运费2普通5，十件起免运')=>{
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}',
    'price.mjs':implementation,'tests/old.test.mjs':"import test from 'node:test';test('old',()=>{})"})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const svc=createProjectService('one',{defaultView:'compact'})
  svc.bind([root])
  const {binding}=svc.call('project_overview').project
  const call=(name,args={})=>svc.call(name,{binding,...args})
  const method='price.mjs#price'
  const task=call('task_start',{title:'十件包邮',files:['price.mjs'],
    checks:[{test:'shipping',behavior}],
    methods:[{id:method,purpose:'计价',output:'元',sideEffects:false}]})
  const ref=({id,revision})=>({id,revision})
  const data={...ref(task),test:'shipping',method,file:'tests/shipping.test.mjs',matrix}
  return {root,call,ref,data}
}

test('不变异同一行或后续行的相邻函数及模块代码',()=>{
  const def={definition:{line:1}}
  for (const s of ['function a(n){return n>=1}', 'const a=(n)=>n>=1;']) {
    assert.deepEqual(variants(s+' const b=2+3\nconst c=4-1',def,false).map(x=>x.from),['>='])
  }
})

test('分段规则自动展开端点、相邻值与内部代表点，拒绝冲突、越界和超限输入',()=>{
  const {samples,summary}=expandBehavior({matrix})
  assert.equal(summary.count,20)
  assert.deepEqual(samples.filter(x=>x.args[1]).map(x=>x.args[0]),[0,1,4,8,9,10,11,15,19,20])
  assert.equal(samples.find(x=>x.args[0]===10).expected,0)
  for (const bad of [
    {ranges:[{...group,bands:[[0,1],[0,2]]}]},
    {ranges:[{...group,points:[21]}]},
    {ranges:[{...group,index:2}]},
    {ranges:[group,group]},
    {ranges:[group],examples:[[[3,false],9]]},
    {exhaustive:true,ranges:[{...group,max:12000}]},
    {exhaustive:true,...matrix},
    {...matrix,examples:[[[10,false],9]]},
    {examples:Array(65).fill([[1],2])},
    {},{examples:[[['[1]'],2]]},{ranges:[{...group,max:2**54}]}
  ]) assert.throws(()=>expandBehavior({matrix:bad}))
  assert.throws(()=>expandBehavior({args:[],matrix}))
})

test('批量补测先预览，一次写入并实际验证，隔离变异不改工作区和预算',t=>{
  const {root,call,ref,data}=setup(t)
  const preview=call('task_backfill',{...data,previewOnly:true})
  assert.equal(preview.preview.behavior.count,20)
  assert.ok(!fs.existsSync(path.join(root,data.file)))
  const added=call('task_backfill',data)
  assert.equal(added.behavior.planned,20)
  assert.equal(added.behavior.passed,0)
  const done=call('task_verify',{...ref(added),view:'repair'})
  assert.equal(done.state,'verified')
  assert.equal(done.behavior.passed,20)
  const probe=call('task_probe',{...ref(done),test:'shipping',limit:1,budgetMs:15000})
  assert.equal(probe.control,'pass')
  assert.equal(probe.killed,1,JSON.stringify(probe))
  assert.equal(probe.runId,done.runId)
  assert.equal(fs.readFileSync(path.join(root,'price.mjs'),'utf8'),source)
  assert.equal(call('task_get',{id:done.id,view:'full'}).history.length,1)
  assert.throws(()=>call('task_probe',{...ref(done),test:'shipping',limit:20}),/数量/)
  fs.writeFileSync(path.join(root,'price.mjs'),source.replace('>=','>'))
  assert.equal(call('task_get',{id:done.id}).behavior,undefined)
  assert.throws(()=>call('task_probe',{...ref(done),test:'shipping'}),/源码已变化/)
  const failed=call('task_verify',{...ref(done),view:'repair'})
  assert.equal(failed.assessment.requirements,'failed')
  assert.equal(failed.failureKind,'requirement')
  assert.equal(failed.behavior.passed,0)
})

test('小整数域按需穷举并检出内部单点故障，预览不展开大表',t=>{
  const {call,ref,data}=setup(t,source.replace('return ','return n===3 ? 7 : '))
  const args={...data,matrix:{exhaustive:true,ranges:matrix.ranges}}
  const {preview}=call('task_backfill',{...args,previewOnly:true})
  assert.equal(preview.behavior.count,42)
  assert.equal(preview.spans.length,4)
  assert.equal(preview.samples,undefined)
  const added=call('task_backfill',args)
  const failed=call('task_verify',ref(added))
  assert.equal(failed.assessment.requirements,'failed')
  assert.equal(failed.behavior.passed,0)
})

test('弱样本未杀死阈值变异时报告存活，不签发新的验收结果',t=>{
  const {call,ref,data}=setup(t)
  const added=call('task_backfill',{...data,matrix:{examples:[[[1,false],5],[[12,true],0]]}})
  const done=call('task_verify',ref(added))
  const probe=call('task_probe',{...ref(done),test:'shipping'})
  assert.equal(probe.survived,1,JSON.stringify(probe))
  assert.equal(probe.review.action,'check-threshold')
  assert.equal(probe.decision,undefined)
  assert.equal(call('task_get',{id:done.id}).revision,done.revision)
})

test('变异导致方法抛出运行异常时不能冒充生成断言检出',t=>{
  const {call,ref,data}=setup(t,'export function price(n){if(n>=10)return 0;throw new Error()}')
  const args={...data,matrix:{examples:[[[10],0]]}}
  assert.throws(()=>call('task_backfill',{...args,via:'outside.mjs'}),/授权的公开入口/)
  const added=call('task_backfill',args)
  const done=call('task_verify',ref(added))
  assert.equal(done.state,'verified')
  const probe=call('task_probe',{...ref(done),test:'shipping',limit:1,budgetMs:15000})
  assert.equal(probe.control,'pass')
  assert.equal(probe.unknown,1,JSON.stringify(probe))
  assert.equal(probe.killed,0)
  assert.equal(probe.survived,0)
})

test('补测依据独立业务预期，可直接检出原实现潜在错误',t=>{
  const {call,ref,data}=setup(t,source.replace('>=','>'))
  const added=call('task_backfill',data)
  const fail=call('task_verify',ref(added))
  assert.equal(fail.assessment.requirements,'failed')
  assert.equal(fail.behavior.passed,0)
  assert.throws(()=>call('task_probe',{...ref(fail),test:'shipping'}),/已严格通过/)
})

test('需求分段仅接受连续整数和一致单位，低预算与异步降为抽样，保留手动策略',()=>{
  const check={behavior:'0至9件收5元，10至599件收0元。'}
  for (const bad of ['0至9件收5元，11至20件收0元','0至9件收5元，10至20克收0元',
    '会员0至9件收5元','0至9件收5元，10至20件收0分','0至9件收true元','折扣待定']) {
    assert.equal(requirementRange(bad),undefined)
    assert.throws(()=>planBehavior({matrix:{auto:true}},{behavior:bad},{}))
  }
  const args={matrix:{auto:true}},ctx={budgetMs:5000,risky:true}
  assert.equal(planBehavior(args,check,ctx).summary.count,600)
  for (const limited of [{async:true},{budgetMs:1000},{risky:false}]) {
    assert.equal(planBehavior(args,check,{...ctx,...limited}).summary.count,10)
  }
  assert.equal(planBehavior({matrix},check,ctx).summary.count,20)
  assert.throws(()=>planBehavior({matrix:{auto:true,exhaustive:false}},check,ctx))
})

test('从明确需求生成紧凑验收，未通过的生成测试先核对业务依据',t=>{
  const {call,ref,data}=setup(t,source.replace('>=','>'),'0至9件收5元，10至20件收0元')
  const added=call('task_backfill',{...data,matrix:{auto:true}})
  assert.equal(added.addedCount,1)
  assert.equal(added.added[0].behavior.source,'requirement')
  assert.equal(added.behavior.planned,21)
  assert.equal(added.behavior.gaps,0)
  const fail=call('task_verify',{...ref(added),view:'repair'})
  assert.equal(fail.failureKind,'check-expectation')
  assert.equal(fail.assessment.requirements,'failed')
})
