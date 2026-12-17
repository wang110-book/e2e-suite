import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {tmpProject,commitFixture,cleanup} from '../harness/project.mjs'
import {runGate} from '../../e2e-suite/lib/gate-core.mjs'
import {runDetail} from '../../e2e-suite/lib/project-store.mjs'
import {baselineAssertions,changedAssertions} from '../../e2e-suite/lib/assertion-history.mjs'

test('同名测试弱化须复核，保留实际运行状态；增加断言与格式调整继续通过',t=>{
  const file='tests/cart.test.mjs'
  const header="import test from 'node:test';import assert from 'node:assert/strict';"
  const old=header+"test('cart',()=>{assert.equal(2+3,5);})"
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}',[file]:old})
  t.after(()=>cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root,{prepare:true}).decision,'pass')
  const check=s=>{fs.writeFileSync(path.join(root,file),s);return runGate(root,{force:true,full:true})}
  const weak=check(old.replace('assert.equal(2+3,5)','/*assert.equal(2+3,5)*/ assert.ok(2+3)'))
  assert.equal(weak.reason,'assertion-review')
  assert.equal(weak.decision,'unevaluated')
  assert.equal(weak.testResult,'passed')
  assert.deepEqual(runDetail(root,weak.runId).changedAssertions,['cart'])
  assert.equal(check(old.replace('2+3,5','2+3,2+3')).reason,'assertion-review')
  assert.equal(check(old.replace('2+3,5','2+3,6')).decision,'block')
  assert.equal(check(old.replace('2+3,5','2 + 3, 5').replace(';})',';assert.ok(true)})')).decision,'pass')
})

test('pytest 断言按用例比较，保留字符串内空白及重复次数',t=>{
  const file='tests/test_price.py'
  const old="def test_price():\n    assert label == 'a b'\n    assert label == 'a b'\n"
  const root=tmpProject({[file]:old})
  t.after(()=>cleanup(root))
  const name=file+'::test_price'
  const records=baselineAssertions(root,[name],[file])
  const check=s=>{fs.writeFileSync(path.join(root,file),s);return changedAssertions(root,records)}
  assert.deepEqual(check(old.replace('a b','ab')),[name])
  assert.deepEqual(check(old.replace('assert','# assert')),[name])
  assert.deepEqual(check(old.replaceAll(' == ','==')+'    # note\n'),[])
})
