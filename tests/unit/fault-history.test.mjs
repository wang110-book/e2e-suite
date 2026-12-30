import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { extractFaultEvidence, recordFaultInputs, inheritedFaults } from '../../e2e-suite/lib/fault-history.mjs'
import { hash } from '../../e2e-suite/lib/task-assets.mjs'
import { publishProtection } from '../../e2e-suite/lib/project-store.mjs'

const task = {
  methods: [{ id: 'pay.mjs#pay' }],
  checks: [{ test: 'payment' }],
  added: [
    { test: 'payment', file: 'tests/payment.test.mjs', method: 'pay.mjs#pay' },
    { test: 'manual', file: 'tests/manual.test.mjs', method: 'pay.mjs#pay' },
  ],
}

test('不把手写断言、输出数组或堆栈数字推断成故障输入', () => {
  const tap = "not ok 1 - payment\n  error: 'expected [999] in result'\n  code: 'ERR_ASSERTION'\n  actual: [1,2]"
  assert.deepEqual(extractFaultEvidence('node-test',tap,['payment'],task),[])
  const manual = tap.replace('expected [999] in result','[999]')
  assert.deepEqual(extractFaultEvidence('node-test',manual,['payment'],{...task,added:[]}),[])
})

test('extractFaultEvidence 从 Node TAP 断言失败提取精确 JSON 参数与 range 参数', () => {
  const tap = [
    'TAP version 13',
    'not ok 1 - payment',
    '  ---',
    '  duration_ms: 1.5',
    '  failureType: "testCodeFailure"',
    '  error: "[93,159]"',
    '  code: \'ERR_ASSERTION\'',
    '  actual: 93',
    '  expected: 92',
    '  ...',
  ].join('\n')
  const got = extractFaultEvidence('node-test', tap, ['payment'], task)
  assert.equal(got.length, 1)
  assert.deepEqual(got[0].args, [93, 159])
  assert.equal(got[0].method, 'pay.mjs#pay')
  assert.equal(got[0].actual, '93')
  assert.equal(got[0].expected, '92')

  const rangeTap = [
    'not ok 1 - payment',
    '  ---',
    '  error: "input 10"',
    '  code: \'ERR_ASSERTION\'',
    '  ...',
  ].join('\n')
  const rangeGot = extractFaultEvidence('node-test', rangeTap, ['payment'], task)
  assert.deepEqual(rangeGot[0].args, [10])

  // Node 默认 spec 报告器在顶部摘要后才输出 failing tests 详情块
  const specOut = [
    '✖ payment (1.66ms)',
    'ℹ tests 1',
    'ℹ fail 1',
    '',
    '✖ failing tests:',
    '',
    'test at tests/payment.test.mjs:1:1',
    '✖ payment (1.66ms)',
    '  AssertionError [ERR_ASSERTION]: [173,420]',
    '  1 !== 2',
    '  {',
    "    code: 'ERR_ASSERTION',",
    '    actual: 0,',
    '    expected: 166,',
    '  }',
  ].join('\n')
  const specGot = extractFaultEvidence('node-test', specOut, ['payment'], task)
  assert.deepEqual(specGot[0].args, [173, 420])
  assert.equal(specGot[0].actual, '0')
  assert.equal(specGot[0].expected, '166')
})

test('extractFaultEvidence 从 pytest 失败块提取精确参数，无可靠证据时绝不伪造', () => {
  const pyOut = [
    '=========================== FAILURES ===========================',
    '_________________________ test_payment _________________________',
    '',
    '    def test_payment():',
    '        assert True == False',
    'E       AssertionError: [173, 420]',
    'E       assert False',
    '=========================== short test summary info ===========================',
  ].join('\n')
  const pyTask = {
    methods: [{ id: 'pay.py#pay' }],
    checks: [{ test: 'tests/test_pay.py::test_payment' }],
    added: [{ test: 'tests/test_pay.py::test_payment', file: 'tests/test_pay.py', method: 'pay.py#pay' }],
  }
  const got = extractFaultEvidence('pytest', pyOut, ['tests/test_pay.py::test_payment'], pyTask)
  assert.equal(got.length, 1)
  assert.deepEqual(got[0].args, [173, 420])

  // 长 json.loads 矩阵行超过 4096 字节时仍能从尾部提取 AssertionError
  const bigPyOut = [
    '_________________________ test_payment _________________________',
    '    for args, expected in json.loads("' + 'x'.repeat(12000) + '"):',
    'E       AssertionError: [412, 777]',
    '=========================== short test summary info ===========================',
  ].join('\n')
  assert.deepEqual(extractFaultEvidence('pytest', bigPyOut, ['tests/test_pay.py::test_payment'], pyTask)[0].args, [412, 777])

  // 手写测试没有可解析参数或非断言错误时，不伪造记录
  const handWritten = [
    'not ok 1 - manual',
    '  ---',
    '  error: "expected output to match discount"',
    '  code: \'ERR_ASSERTION\'',
    '  ...',
  ].join('\n')
  assert.deepEqual(extractFaultEvidence('node-test', handWritten, ['manual'], task), [])

  const syntaxErr = [
    'not ok 1 - payment',
    '  ---',
    '  error: "SyntaxError: unexpected token [1,2]"',
    '  ...',
  ].join('\n')
  assert.deepEqual(extractFaultEvidence('node-test', syntaxErr, ['payment'], task), [])
})

test('TAP 多行断言仅从错误消息首行读取带标记的输入', () => {
  const generated = {added:[{...task.added[0],taggedInputs:true}]}
  const tap = [
    'not ok 1 - payment',
    '  ---',
    '  error: |-',
    '    e2e-input=[173,420]',
    '    ',
    '    0 !== 166',
    '  code: \'ERR_ASSERTION\'',
    '  expected: 166',
    '  actual: 0',
    '  ...',
  ].join('\r\n')
  const extract = output => extractFaultEvidence('node-test',output,['payment'],generated)
  assert.deepEqual(extract(tap)[0].args,[173,420])
  assert.deepEqual(extract(tap.replace('e2e-input=', '')),[])
  assert.deepEqual(extract(tap.replace('    e2e-input=', '    other error\n    e2e-input=')),[])
})

test('fault-history: newest commit expectation shadows older commit regardless of SHA hex order', t => {
  const root = tmpProject({ 'calc.mjs': 'export const f = x => x\n', 'tests/t.test.mjs': 'test("a", () => {})\n' })
  t.after(() => cleanup(root))
  commitFixture(root)
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  publishProtection(root, { commit: baseSha, runner: 'node-test', cases: ['a'], failing: [], total: 1, skipped: 0 })
  const blobOf = rel => execFileSync('git', ['hash-object', rel], { cwd: root, encoding: 'utf8' }).trim()

  // Uncommitted test file v1 verified at baseSha, then committed in c2.
  fs.writeFileSync(path.join(root, 'tests/t.test.mjs'), 'test("a", () => { /* v1 */ })\n')
  const b1 = blobOf('tests/t.test.mjs')
  recordFaultInputs(root, 'b1', baseSha, [{ method: 'calc.mjs#f', entry: 'f', args: [1], expected: 100, failedRun: 'f1', file: 'tests/t.test.mjs', blobs: [b1] }], 'r1')
  commitFixture(root, 'c2')
  const sha2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()

  // Uncommitted test file v2 verified at sha2, then committed in c3 (HEAD).
  fs.writeFileSync(path.join(root, 'tests/t.test.mjs'), 'test("a", () => { /* v2 */ })\n')
  const b2 = blobOf('tests/t.test.mjs')
  recordFaultInputs(root, 'b1', sha2, [{ method: 'calc.mjs#f', entry: 'f', args: [1], expected: 200, failedRun: 'f2', file: 'tests/t.test.mjs', blobs: [b2] }], 'r2')
  commitFixture(root, 'c3')
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()

  const faults = inheritedFaults(root, { id: 'b1', commit: baseSha }, head)
  assert.equal(faults.length, 1)
  assert.equal(faults[0].expected, 200)
})
