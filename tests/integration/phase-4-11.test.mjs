import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {createProjectService} from '../../e2e-suite/mcp/project.mjs'
import {combinations,mergeHistory} from '../../e2e-suite/lib/behavior-plan.mjs'
import {requirementRange} from '../../e2e-suite/lib/behavior.mjs'
import {renderGenerated} from '../../e2e-suite/lib/task-assets.mjs'
import {tmpProject,commitFixture,cleanup} from '../harness/project.mjs'

const money={method:'a.mjs#due',domains:[[0,10000],[0,12000]],perCallUs:80,
  expect:['max',0,['sub','$0',['floorDiv',['mul','$0','$1'],10000]]]}
const stock={method:'a.mjs#due',domains:[[0,255],[0,255]],perCallUs:80,expect:['max',0,['sub','$0','$1']]}
const charge='Math.max(0,x-Math.floor(x*y/10000))'
function project(t,rule,a,b,prior=[]) {
  const files=['a.mjs',...(b?['b.mjs']:[])]
  const methods=[rule.method,...(b?['b.mjs#post']:[])]
  const rules={debit:rule,...(b?{posted:{method:methods[1],sameAs:'debit'}}:{})}
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}',
    'e2e.behaviors.json':JSON.stringify(rules),
    'a.mjs':'export function due(x,y){return '+a+'}\n',
    ...(b?{'b.mjs':'export function post(x,y){return '+b+'}\n'}:{}),
    'tests/old.test.mjs':"import test from 'node:test';test('base',()=>{})"})
  t.after(()=>cleanup(root))
  for (const [i,rows] of prior.entries()) {
    const file='tests/history'+i+'.test.mjs'
    const entry={id:methods[i],name:methods[i].split('#')[1],file:files[i]}
    const samples=rows.map(args=>({args,expected:args[0]}))
    const source=renderGenerated(root,'node-test',{methods:[entry],tests:[]},{test:'old'+i},
      {file,method:entry.id,samples})
    fs.writeFileSync(path.join(root,file),source)
  }
  commitFixture(root)
  const service=createProjectService('business',{defaultView:'compact'})
  service.bind([root])
  const {binding}=service.call('project_overview').project
  const call=(name,args)=>service.call(name,{binding,...args})
  const start=call('task_start',{title:'业务保护',files,
    checks:Object.keys(rules).map(test=>({test,behavior:'依据开工公式独立验证'})),
    methods:methods.map(id=>({id,purpose:'计算',output:'整数',sideEffects:false}))})
  const done=call('task_verify',{revision:start.revision,view:'repair'})
  return {root,done,full:call('task_get',{id:start.id,view:'full'})}
}

test('已存在的多次取整跳变，两端同错仍分别失败',t=>{
  const bad='x===100 && y===499 ? 95 : '+charge
  const {full}=project(t,money,bad,bad)
  assert.deepEqual(full.history.at(-1).related.sort(),['debit','posted'])
  assert.ok(full.added.every(a=>a.behavior.businessMatched>0 && !a.behavior.diffMatched))
  assert.equal(full.added[0].matrixDigest,full.added[1].matrixDigest)
  assert.deepEqual(full.history.at(-1).faultEvidence.map(f=>f.args),[[100,499],[100,499]])
})

test('库存差值与反向超额样本在未修改实现中仍受保护',t=>{
  const {full}=project(t,stock,'x===100 && y===80 ? 21 : Math.max(0,x-y)')
  assert.deepEqual(full.history.at(-1).faultEvidence[0].args,[100,80])
  const rows=combinations(stock,4096,1024).examples
  assert.ok(rows.some(([[x,y],v])=>x===80 && y===100 && v===0))
})

test('跨模块轮流继承已通过表末尾的非典型输入，旧模板预期不能替代现行公式',t=>{
  const prior=[0,1].map(i=>Array.from({length:100},(_,k)=>[3000+i*1000+k,0]))
  const {root,full,done}=project(t,money,charge,charge,prior)
  assert.equal(done.state,'verified')
  for (const a of full.added) {
    const body=fs.readFileSync(path.join(root,a.file),'utf8')
    assert.match(body,/\[3099,0\]/)
    assert.match(body,/\[4099,0\]/)
    assert.equal(a.behavior.reused,200)
  }
})

test('小预算优先真实故障、端点和声明历史，超出预算与越界的记录分开处理',()=>{
  const points=Array.from({length:80},(_,n)=>[n+1,25])
  const batch=combinations(stock,64,64,points,{faultInputs:[...points,[999,4]]})
  assert.equal(batch.faultReused+batch.missingFaults,80)
  assert.equal(batch.reused,undefined)
  assert.ok(batch.examples.some(([[x,y]])=>x===255&&y===255))
  assert.deepEqual(mergeHistory([[[1],[2],[3]],[[1],[4],[5]]],4),[[1],[3],[5],[2]])
})

test('分段重构和回归迁移仅在完整规则下自动补测',()=>{
  const method='route.mjs#freight'
  const req='新增回归测试，保留旧文件。实现 freight(k)，整数 0 至 80，0 至 20 公里收费 2 元，21 至 80 公里 4 元。覆盖全部分段。'
  assert.deepEqual(requirementRange(req,method)?.bands,[[0,2],[21,4]])
  const refactor='重构运费 freight(n) 的计费实现，0 到 5 件收 1 元，6 到 30 件收 2 元。保留旧测试。'
  assert.equal(requirementRange(refactor,method)?.max,30)
  for (const bad of [req.replace('21','22'),req.replace('收费','会员收费'),req.replace('freight','other'),
    req.replace('4 元','4 分'),req.replace('整数 0','整数 1'),req.replace('20 公里','20 件'),
    req.replace('旧文件','旧优惠'),req+'节假日免费。',refactor.replace('保留旧测试','保留会员折扣')]) {
    assert.equal(requirementRange(bad,method),undefined,bad)
  }
})

test('首验交接标明文件、自动补测，省略重复标题，不返回源码',t=>{
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}',
    'fee.mjs':'export function fee(n){return n<6?1:2} // private-implementation',
    'tests/base.test.mjs':"import test from 'node:test';test('base',()=>{})"})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const service=createProjectService('range',{defaultView:'compact'})
  service.bind([root])
  const {binding}=service.call('project_overview').project
  const title='重构运费 fee(n) 的计费实现，0 到 5 件收 1 元，6 到 30 件收 2 元。保留旧测试。'
  service.call('task_start',{binding,title,files:['fee.mjs'],checks:[{test:'rate',behavior:title}],
    methods:[{id:'fee.mjs#fee',purpose:'计费',output:'元',sideEffects:false}]})
  const hint=service.call('task_get',{binding,view:'repair'})
  assert.deepEqual(hint.files,['fee.mjs'])
  assert.equal(hint.autoBackfill,true)
  assert.equal(hint.checks[0].behavior,title)
  assert.equal(hint.title,undefined)
  assert.ok(!JSON.stringify(hint).includes('private-implementation'))
  const done=service.call('task_verify',{binding,view:'repair'})
  assert.equal(done.state,'verified')
  assert.equal(done.behavior.passed,31)
  assert.equal(service.call('task_get',{binding,id:hint.id,view:'full'}).title,title)
})
