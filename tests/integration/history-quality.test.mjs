import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {tmpProject,commitFixture,cleanup} from '../harness/project.mjs'
import {baselineAssertions,changedAssertions} from '../../e2e-suite/lib/assertion-history.mjs'
import {renderGenerated} from '../../e2e-suite/lib/task-assets.mjs'
import {runGate} from '../../e2e-suite/lib/gate-core.mjs'
import {requirementRange} from '../../e2e-suite/lib/behavior.mjs'
import {combinations} from '../../e2e-suite/lib/behavior-plan.mjs'
import {createProjectService} from '../../e2e-suite/mcp/project.mjs'

function generated(t,py=false) {
  const file=py?'tests/test_fee.py':'tests/fee.test.mjs'
  const test=py?file+'::test_fee':'fee'
  const entry={file:py?'fee.py':'fee.mjs',name:'fee',id:'fee'}
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}',
    'fee.mjs':'export function fee(n){return n<10?0:2}',[file]:''})
  t.after(()=>cleanup(root))
  const render=opts=>renderGenerated(root,py?'pytest':'node-test',{methods:[entry],tests:[]},
    {test},{file,method:'fee',...opts})
  const write=body=>fs.writeFileSync(path.join(root,file),body)
  const baseline=body=>{write(body);return baselineAssertions(root,[test],[file])}
  const changes=(records,body)=>{write(body);return changedAssertions(root,records)}
  return {root,file,test,render,baseline,write,changes}
}
const samples=Array.from({length:80},(_,n)=>({args:[n],expected:n<10?0:2}))
test('4.8 仅保存断言的旧记录从原提交核对，不能用变更后的 HEAD 覆盖',t=>{
  const {root,render,write,baseline}=generated(t)
  const records=baseline(render({samples}))
  delete records[0].template
  const commit=commitFixture(root)
  write(render({samples:samples.slice(1)}))
  commitFixture(root)
  assert.deepEqual(changedAssertions(root,records,commit),['fee'])
  write(render({samples:[...samples,{args:[99],expected:2}]}))
  assert.deepEqual(changedAssertions(root,records,commit),[])
})

test('差值平移和单调关系同时检验两端，保留历史输入，不得从实现推断预期',()=>{
  const stock={domains:[[0,1000],[0,1000]],expect:['max',0,['sub','$0','$1']],anchors:[[167,89]],
    relations:[{delta:[17,17],kind:'equal'},{delta:[0,7],kind:'nonincreasing'}]}
  const {examples,pairs}=combinations(stock)
  assert.equal(examples.length,64)
  assert.ok(pairs>=2)
  assert.deepEqual(examples[0],[[167,89],78])
  assert.ok(examples.some(([[a,b],y])=>a===184 && b===106 && y===78))
  assert.ok(examples.some(([[a,b],y])=>a===167 && b===96 && y===71))
  for(const relation of [{delta:[0,7],kind:'nondecreasing'},{delta:[0],kind:'equal'},
    {delta:[2000,0],kind:'equal'},{delta:[1,1],kind:'execute'},{delta:[0,0],kind:'equal'}]) {
    assert.throws(()=>combinations({...stock,relations:[relation]}))
  }
})

test('折扣乘积取整需覆盖非端点的商变化两侧，控制样本上限并可复现',()=>{
  const payment={domains:[[0,10000],[0,12000]],expect:['max',0,['sub','$0',['floorDiv',['mul','$0','$1'],10000]]]}
  for (const cap of [64,1024]) {
    const result=combinations(payment,64,cap)
    const keys=new Set(result.examples.map(([[a,b]])=>a+','+b))
    assert.equal(keys.size,cap)
    assert.deepEqual(result,combinations(payment,64,cap))
    const edges=result.examples.filter(([[a,b]])=>a>1 && a<100 && b===Math.ceil(10000/a) && keys.has(a+','+(b-1)))
    assert.ok(edges.length>=(cap===64?2:10))
  }
})
for (const py of [false,true]) test((py?'pytest':'Node')+' 生成资产保留输入与预期配对、重复次数、入口和区间',t=>{
  const {test:name,render,baseline,changes}=generated(t,py)
  const table=rows=>render({samples:rows})
  const original=table(samples)
  const before=baseline(original)
  assert.deepEqual(changes(before,table(samples.slice(1))),[name])
  assert.deepEqual(changes(before,table([...samples].reverse())),[])
  assert.deepEqual(changes(before,table([...samples,{args:[90],expected:2}])),[])
  assert.deepEqual(changes(before,table(samples.with(4,{args:[4],expected:2}))),[name])
  assert.deepEqual(changes(before,original.replace(py?'from fee':'fee.mjs',py?'from other':'other.mjs')),[name])
  if(py) assert.deepEqual(changes(before,original.replace('        assert ','    assert ')),[name])
  const appended=py?'\ndef test_other():\n    assert True\n':"\ntest('other',()=>assert.ok(true))\n"
  assert.deepEqual(changes(before,original+appended),[])
  const short=baseline(table(samples.slice(0,4)))
  assert.deepEqual(changes(short,table(samples.slice(1,5))),[name])
  assert.deepEqual(changes(short,table(samples.slice(0,6))),[])
  const twice=baseline(table([...samples,samples[0]]))
  assert.deepEqual(changes(twice,original),[name])
  const ranges=hi=>render({spans:[{args:[0],index:0,lo:0,hi,expected:0}]})
  const spans=baseline(ranges(8))
  assert.deepEqual(changes(spans,ranges(7)),[name])
  assert.deepEqual(changes(spans,ranges(9)),[])
  assert.deepEqual(changes(spans,ranges(8).replaceAll('\n','\r\n')),[])
})

test('严格验收发现批量循环删点，增加样本与正常恢复不拦截',t=>{
  const {root,render,write}=generated(t)
  write(render({samples}))
  commitFixture(root)
  assert.equal(runGate(root,{prepare:true}).decision,'pass')
  const check=rows=>{write(render({samples:rows}));return runGate(root,{force:true,full:true})}
  const loss=check(samples.filter((_,i)=>i!==18))
  assert.equal(loss.testResult,'passed')
  assert.equal(loss.reason,'assertion-review')
  assert.equal(check([...samples,{args:[200],expected:2}]).decision,'pass')
  assert.equal(check(samples.with(5,{args:[5],expected:2})).decision,'block')
})

test('基线用例扩展并在干净提交验收后，新增输入不能在后续提交中静默撤销',t=>{
  const {root,render,write}=generated(t)
  const original=render({samples})
  write(original)
  commitFixture(root)
  assert.equal(runGate(root,{prepare:true}).decision,'pass')
  write(render({samples:[...samples,{args:[200],expected:2}]}))
  commitFixture(root)
  const service=createProjectService('expanded49',{defaultView:'compact'})
  service.bind([root])
  const binding=service.call('project_overview').project.binding
  service.call('task_start',{binding,title:'后续开发',files:['fee.mjs'],checks:[{test:'next',behavior:'新需求',pure:true}]})
  write(original)
  commitFixture(root)
  const result=runGate(root,{force:true,full:true})
  assert.equal(result.reason,'assertion-review')
  assert.deepEqual(result.changedAssertions,['fee'])
})

test('新提交的生成测试在下一轮开工前已受保护，不能同名缩减样本',t=>{
  const {root,file,render,write}=generated(t)
  fs.unlinkSync(path.join(root,file))
  fs.writeFileSync(path.join(root,'tests/old.test.mjs'),"import test from 'node:test';test('old',()=>{})")
  commitFixture(root)
  const service=createProjectService('chain49',{defaultView:'compact'})
  service.bind([root])
  const binding=service.call('project_overview').project.binding
  const call=(name,args)=>service.call(name,{binding,...args})
  const start=call('task_start',{title:'阶梯收费',files:['fee.mjs'],checks:[{test:'fee',behavior:'收取费用',pure:true}]})
  write(render({samples}))
  assert.equal(call('task_verify',{view:'repair',id:start.id,revision:start.revision}).state,'verified')
  commitFixture(root)
  write(render({samples:samples.slice(1)}))
  const result=runGate(root,{force:true,full:true})
  assert.equal(result.reason,'assertion-review')
  assert.deepEqual(result.changedAssertions,['fee'])
  write(render({samples}))
  assert.equal(runGate(root,{force:true,full:true}).decision,'pass')
})

const day='在出行计费中增加 day(minutes)，整分钟 0 至 180，0 至 14 分钟为 0 元，15 至 59 分钟 3 元，60 至 180 分钟 6 元。保留原业务。'
const price='业务函数 price(n) 表示箱装附加费，件数为 0 到 320 的整数，0 至 8 件免费，9 至 36 件收 7 元，37 至 100 件收 11 元，101 至 320 件收 20 元。'
test('完整收费描述按连续整数区间生成，拒绝歧义与例外',()=>{
  assert.deepEqual(requirementRange(day)?.bands,[[0,0],[15,3],[60,6]])
  assert.deepEqual(requirementRange(price)?.bands,[[0,0],[9,7],[37,11],[101,20]])
  for (const text of [day.replace('180，','181，'),day.replace('15 至','16 至'),day.replace('59 分钟','59 件'),
    day.replace('保留原业务','节假日免费'),price.replace('整数','小数'),price.replace('101 至','100 至'),
    price.replace('箱装附加费','会员减半'),price.replace('件收 7 元','件收 7 分')]) assert.equal(requirementRange(text),undefined)
})

test('唯一任务漏传 id 仍核对 revision，首验生成完整计价区间',t=>{
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}',
    'tests/old.test.mjs':"import test from 'node:test';test('old',()=>{})",
    'price.mjs':'export function price(n){return n===82?7:n<9?0:n<37?7:n<101?11:20}'})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const service=createProjectService('session49',{defaultView:'compact'})
  service.bind([root])
  const binding=service.call('project_overview').project.binding
  const call=(name,args)=>service.call(name,{binding,...args})
  const start=call('task_start',{title:'计价',files:['price.mjs'],checks:[{test:'fee',behavior:price,pure:true}]})
  const verify=revision=>call('task_verify',{view:'repair',revision})
  assert.throws(()=>verify(start.revision+1),e=>e.details?.code==='stale-revision')
  assert.equal(fs.existsSync(path.join(root,'tests/fee.test.mjs')),false)
  const result=verify(start.revision)
  assert.equal(result.id,start.id)
  assert.equal(result.behavior.planned,321)
  assert.equal(result.assessment.requirements,'failed')
})

test('同源旧模板只复用域内输入，按开工公式生成关系样本，不需二次调用',t=>{
  const {root,render,write}=generated(t)
  const rule={method:'fee.mjs#fee',domains:[[0,1000],[0,1000]],expect:['max',0,['sub','$0','$1']],
    anchors:[[53,17]],relations:[{kind:'equal',delta:[11,11]}]}
  write(render({samples:[{args:[613,152],expected:461},{args:[1142,200],expected:942}]}))
  fs.writeFileSync(path.join(root,'fee.mjs'),'export function fee(n,v){return Math.max(0,n-v)}')
  fs.writeFileSync(path.join(root,'e2e.behaviors.json'),JSON.stringify({stock:rule}))
  commitFixture(root)
  const service=createProjectService('stock49',{defaultView:'compact'})
  service.bind([root])
  const binding=service.call('project_overview').project.binding
  const call=(name,args)=>service.call(name,{binding,...args})
  const start=call('task_start',{title:'库存',files:['fee.mjs'],checks:[{test:'stock',behavior:'可用库存',pure:true}]})
  const done=call('task_verify',{view:'repair',revision:start.revision})
  assert.equal(done.state,'verified')
  const added=call('task_get',{id:start.id,view:'full'}).added[0]
  assert.equal(added.behavior.reused,1)
  assert.equal(added.behavior.exhaustive,false)
  assert.ok(added.behavior.pairs>=1)
  const source=fs.readFileSync(path.join(root,added.file),'utf8')
  assert.match(source,/\[613,152\]/)
  assert.match(source,/\[64,28\]/)
  assert.doesNotMatch(source,/\[1142,200\]/)
})

test('取整跨界故障由首验实际检出，大域抽样不得标成全量',t=>{
  const rule={method:'money.mjs#due',domains:[[0,10000],[0,12000]],perCallUs:75,
    expect:['max',0,['sub','$0',['floorDiv',['mul','$0','$1'],10000]]]}
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}',
    'tests/old.test.mjs':"import test from 'node:test';test('old',()=>{})",
    'e2e.behaviors.json':JSON.stringify({discount:rule}),
    'money.mjs':'export function due(x,y){return x===7 && y===1429?7:Math.max(0,x-Math.floor(x*y/10000))}'})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const service=createProjectService('edge49',{defaultView:'compact'})
  service.bind([root])
  const binding=service.call('project_overview').project.binding
  const call=(name,args)=>service.call(name,{binding,...args})
  const start=call('task_start',{title:'金额',files:['money.mjs'],checks:[{test:'discount',behavior:'向下取整',pure:true}]})
  const result=call('task_verify',{view:'repair',revision:start.revision})
  assert.equal(result.assessment.requirements,'failed')
  const {behavior}=call('task_get',{id:start.id,view:'full'}).added[0]
  assert.equal(behavior.count,1024)
  assert.equal(behavior.remaining,120022001-1024)
  assert.equal(behavior.exhaustive,false)
})

test('多任务同修订号不推断目标，含收据的请求仍需完整身份',t=>{
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}',
    'tests/old.test.mjs':"import test from 'node:test';test('old',()=>{})",
    'price.mjs':'export function price(n){return n}'})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const service=createProjectService('ambiguous49',{defaultView:'compact'})
  service.bind([root])
  const binding=service.call('project_overview').project.binding
  const call=(name,args)=>service.call(name,{binding,...args})
  const start=test=>call('task_start',{title:test,files:['price.mjs'],checks:[{test,behavior:price,pure:true}]})
  const first=start('one')
  const args={revision:first.revision,view:'repair'}
  for (const extra of [{requestId:'x'},{reuseRunId:'r'}]) {
    assert.throws(()=>call('task_verify',{...args,...extra}),e=>e.details?.code==='missing-field')
  }
  start('two')
  assert.equal(call('task_verify',args).next,'select-task')
  assert.deepEqual(fs.readdirSync(path.join(root,'tests')),['old.test.mjs'])
})
