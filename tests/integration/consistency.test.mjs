import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {createProjectService} from '../../e2e-suite/mcp/project.mjs'
import {tmpProject,commitFixture,cleanup} from '../harness/project.mjs'
import {runGate} from '../../e2e-suite/lib/gate-core.mjs'
import {runDetail} from '../../e2e-suite/lib/project-store.mjs'

const formula={method:'pay.mjs#pay',domains:[[0,10000],[0,12000]],perCallUs:80,
  expect:['max',0,['sub','$0',['floorDiv',['mul','$0','$1'],10000]]],anchors:[[93,159]]}
const posted={method:'ledger.mjs#post',sameAs:'payment'}
const good='Math.max(0,x-Math.floor(x*y/10000))'
const bad='x===93 && y===159 ? 93 : '+good
function setup(t,{pay=good,post=good,link=posted}={}) {
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}',
    'tests/old.test.mjs':"import test from 'node:test';test('legacy',()=>{})",
    'pay.mjs':'export function pay(x,y){return '+pay+'}',
    'ledger.mjs':'export function post(x,y){return '+post+'}',
    'e2e.behaviors.json':JSON.stringify({payment:formula,posting:link})})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const service=createProjectService('paired',{defaultView:'compact'})
  service.bind([root])
  const binding=service.call('project_overview').project.binding
  const call=(name,args)=>service.call(name,{binding,...args})
  const start=()=>call('task_start',{title:'支付与入账',files:['pay.mjs','ledger.mjs'],
    checks:['posting','payment'].map(test=>({test,behavior:'扣减按万分比向下取整的优惠'})),
    methods:[formula.method,posted.method].map(id=>({id,purpose:'金额',output:'分',sideEffects:false}))})
  return {root,call,start}
}

for (const [pay,post,failures] of [[good,good,0],[good,bad,1],[bad,bad,2]]) {
  test('两个模块按同一独立规则验收，错误模块数 '+failures,t=>{
    const {root,call,start}=setup(t,{pay,post})
    const task=start()
    const result=call('task_verify',{view:'repair',revision:task.revision})
    const full=call('task_get',{id:task.id,view:'full'})
    assert.equal(full.added.length,2)
    assert.ok(full.added[0].matrixDigest)
    assert.equal(full.added[0].matrixDigest,full.added[1].matrixDigest)
    assert.equal(full.history.at(-1).related.length,failures)
    assert.equal(result.state==='verified',failures===0)
    if (failures) return
    commitFixture(root)
    const file=full.added[0].file
    const f=path.join(root,file)
    const original=fs.readFileSync(f,'utf8')
    const changed=original.replace('[93,159]','[94,159]').replace('[94,159],92','[94,159],93')
    assert.notEqual(original,changed)
    fs.writeFileSync(f,changed)
    const run=runGate(root,{force:true,full:true})
    assert.equal(run.reason,'assertion-review')
    assert.equal(runDetail(root,run.runId).assetChanges[0].reason,'samples')
  })
}
test('拒绝同一方法自证、循环、未知引用和从属公式覆盖',t=>{
  for (const link of [{...posted,method:formula.method},{...posted,sameAs:'posting'},
    {...posted,sameAs:'missing'},{...posted,expect:1}]) {
    const {start}=setup(t,{link})
    assert.throws(start,/业务规则/)
  }
})
