import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkExample, decodedExample } from '../../e2e-suite/lib/example-input.mjs'
import { renderCase, readExample } from '../../e2e-suite/lib/task-assets.mjs'

test('S1/S3 重复编码给出全部位置，合法字符串必须逐项确认，模板保留每个 JSON 值', () => {
  for (const args of [['[{"price":10000,"qty":1}]','{"member":true}'], ['[]','"jsonl"']]) {
    const input = { args, expected: '' }
    assert.throws(() => checkExample(input), e => {
      assert.equal(e.details.code, 'ambiguous-json')
      assert.deepEqual(e.details.issues.map(i => i.path), ['/args/0','/args/1'])
      return true
    })
    assert.deepEqual(checkExample({ ...input, literalStrings: ['/args/0','/args/1'] }).args, args)
    const fixed = decodedExample(input, ['/args/0','/args/1'])
    assert.deepEqual(fixed.args, args.map(x => JSON.parse(x)))
    assert.deepEqual(checkExample(fixed).args, fixed.args)
  }
  const example = { args: [[{ key: 'abc', nested: [false, null, 0, 4.25] }], '0123', 'null', 'true', '', null],
    expected: { text: '第一行\n第二行', price: 0, available: true } }
  assert.deepEqual(checkExample(example).argTypes, ['array','string','string','string','string','null'])
  for (const [runner, file, id] of [['node-test','tests/price.test.mjs','price'],['pytest','tests/test_price.py','tests/test_price.py::test_price']]) {
    const entry = { name: 'price', file: runner === 'pytest' ? 'price.py' : 'price.mjs' }
    assert.deepEqual(readExample(renderCase(runner, entry, id, { file, ...example })), example)
  }
})

test('参数检查覆盖嵌套位置、真实 JSON 字符串与无损往返限制', () => {
  const input = { args: [{ 'key/~': '["text"]' }], expected: '{"name":"中文"}' }
  const loc = '/args/0/key~1~0'
  assert.throws(() => checkExample(input), e => e.details.issues[0].path === loc)
  assert.throws(() => checkExample({ ...input, literalStrings: [loc] }), /expected/)
  assert.deepEqual(checkExample({ ...input, literalStrings: [loc,'/expected'] }).expected, input.expected)
  assert.deepEqual(decodedExample(input,[loc]).args, [{'key/~':['text']}])
  assert.throws(() => decodedExample(input,['/expected']), /只允许/)
  assert.throws(() => decodedExample(input,['/args/0/toString']), /找不到/)
  assert.throws(() => decodedExample(input,['/args/0']), /没有重复/)
  assert.throws(() => checkExample({args:[true],expected:0,argTypes:['number']}), /声明不符/)
  assert.throws(() => checkExample({args:[],expected:false,expectedType:'string'}), /声明不符/)
  for (const value of [undefined, NaN, Infinity, BigInt(5), Number.MAX_SAFE_INTEGER+1, 'x'.repeat(16384)]) {
    assert.throws(() => checkExample({ args: [value], expected: null }))
  }
})
