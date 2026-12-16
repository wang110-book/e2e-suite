import {test} from 'node:test'
import assert from 'node:assert/strict'
import {compareTest, describeTestChange} from '../../e2e-suite/lib/frozen-delta.mjs'
import {hash} from '../../e2e-suite/lib/task-assets.mjs'
import {tmpProject, cleanup, commitFixture} from '../harness/project.mjs'

test('名称比较保留重复次数，改写断言不能凭同名获得等价判断', () => {
  const file = 'old.test.mjs'
  const first = "test('same',()=>check())\n"
  const delta = compareTest(file, first.repeat(2), first)
  assert.deepEqual(delta.missing,['same'])
  assert.equal(compareTest(file,first,first.replace('check()','true')).kind,'modified')
  const many = compareTest(file,first,first.repeat(30))
  assert.equal(many.added.length,20)
  assert.equal(many.truncated,true)
})

test('pytest 用例以完整路径对照，仅换行与删改采用不同诊断', () => {
  const file = 'tests/test_calc.py'
  const first = 'def test_old(): assert calc(1)==2\n'
  assert.equal(compareTest(file,first,first.replace('\n','\r\n')).kind,'line-endings')
  const change = compareTest(file,first,first.replace('test_old','test_new'))
  assert.deepEqual(change.missing,[file+'::test_old'])
  assert.deepEqual(change.added,[file+'::test_new'])
})

test('没有与冻结摘要匹配的历史文本时不推断版本等价', t => {
  const file='old.test.mjs'
  const root=tmpProject({[file]:'value'})
  t.after(()=>cleanup(root))
  const commit=commitFixture(root)
  const task={commit,frozen:{[file]:hash('different')}}
  assert.equal(describeTestChange(root,task,file,hash('value')).kind,'unavailable')
})

test('同内容不标记为换行变化，丢失静态名称不会伪造新用例', () => {
  const text = "test('present',()=>check())\n"
  assert.equal(compareTest('old.test.mjs',text,text).kind,'unchanged')
  const diff = compareTest('old.test.mjs',text,text.replace('test(', 'test.skip('))
  assert.deepEqual(diff.missing,['present'])
  assert.deepEqual(diff.added,[])
})
