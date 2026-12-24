import test from 'node:test'
import assert from 'node:assert/strict'
import {redactDiagnostic} from '../../e2e-suite/lib/diagnostics.mjs'
import {recentFailures,historicalImpact} from '../../e2e-suite/lib/history-impact.mjs'
import {inventory} from '../../e2e-suite/lib/task-assets.mjs'
import {tmpProject,cleanup,commitFixture} from '../harness/project.mjs'

test('diagnostics strip secrets before clipping and preserve numeric evidence',()=>{
  for(const prefix of ['Error: Authorization: Bearer ','Cookie: ','api-key=','password: ','access_token=','"apiKey":"','Bearer\n','Secret:\n  ','sk-','\x1b[32mToken\x1b[0m: ']){
    const msg=redactDiagnostic(prefix+'SIMULATED_CREDENTIAL'.repeat(250)+'\nactual: 42\nexpected: 12')
    assert.doesNotMatch(msg,/CREDENTIAL/)
    assert.match(msg,/actual: 42\nexpected: 12/)
  }
})

test('recent failure history requires explicit full-run evidence under the same baseline',()=>{
  const run=(id,failed,extra={})=>({id,at:id,commit:'sha'+id,policy:{strict:true},scope:'full',protection:{id:'a'},
    passed:failed?['unrelated']:['stock'],failing:failed?['stock']:[],reason:failed?'strict-failures':'green',...extra})
  const rows=[run('1',true),run('2',false,{scope:'subset'}),run('3',false,{pending:true}),run('4',false,{protection:{id:'b'}}),run('5',false,{passed:[]})]
  assert.equal(recentFailures([...rows].reverse(),'a')[0].state,'failing')
  rows.push(run('6',false))
  assert.equal(recentFailures([...rows].reverse(),'a')[0].state,'recovered')
  rows.push(run('7',true))
  assert.deepEqual(recentFailures(rows.reverse(),'a'),[{name:'stock',firstAt:'1',firstCommit:'sha1',failures:2,recurrences:1,
    state:'recurring',lastRun:'7',recoveredAt:'6'}])
})

for (const py of [false,true]) test((py?'pytest':'node')+' traces transitive failures through shared files without mixing adjacent cases',t=>{
  const root=tmpProject(py?{
    'inventory.py':'def stock(x): return x\ndef other(x): return 3\n',
    'report.py':'from inventory import stock as lookup\ndef middle(n): return lookup(n)\ndef report(n): return middle(n)\n',
    'test_old.py':'from inventory import stock as subject, other\ndef test_stock(): assert subject(1)==2\ndef test_other(): assert other(3)==4\n'
  }:{
    'inventory.mjs':'export function stock(x){return x}\nexport function other(x){return 3}\n',
    'report.mjs':"import {stock as lookup} from './inventory.mjs'\nexport function middle(n){return lookup(n)}\nexport function report(n){return middle(n)}\n",
    'old.test.mjs':"import {stock as subject,other} from './inventory.mjs'\ntest('stock',()=>assert.equal(subject(1),2))\ntest('other',()=>assert.equal(other(3),4))\n"
  })
  t.after(()=>cleanup(root))
  commitFixture(root)
  const prefix=py?'test_old.py::test_':''
  const task={checks:[],methods:[{name:'report'}]}
  assert.deepEqual(historicalImpact(root,inventory(root),task,[prefix+'stock',prefix+'other']),[prefix+'stock'])
})
