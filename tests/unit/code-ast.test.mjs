import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpProject, cleanup } from '../harness/project.mjs'
import { analyzeJsFile, analyzePyFile, maskJsCode } from '../../e2e-suite/lib/code-ast.mjs'
import { fingerprint, baselineAssertions, changedAssertions } from '../../e2e-suite/lib/assertion-history.mjs'

test('code-ast: acorn masks regex literals without corrupting following code', () => {
  const src = `const re = /\\/\\*/g;\nconst q = /'/;\nexport function check(x) {\n  if (x < 0) return 0;\n  return x;\n}\n`
  const masked = maskJsCode(src, { filename: 'a.mjs' })
  assert.match(masked, /if \(x < 0\) return 0;/)
  const info = analyzeJsFile('a.mjs', src)
  assert.equal(info.ok, true)
  assert.equal(info.functions.length, 1)
  assert.equal(info.functions[0].name, 'check')
})

test('code-ast + assertion-history: regex.test() does not disable tracking and assert.strict/expect.soft are captured', () => {
  const src = [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "test('validates pattern', () => {",
    "  const ok = /abc/.test('abcdef')",
    "  assert.equal(ok, true)",
    "  assert.strict.equal(1 + 1, 2)",
    "  expect.soft(2).toBe(2)",
    "})",
  ].join('\n')
  const fp = fingerprint('tests/a.test.mjs', Buffer.from(src), new Set(['validates pattern']))
  assert.ok(fp)
  assert.equal(fp.marks.length, 1)
  assert.equal(fp.marks[0][0], 'validates pattern')
  // All 3 real assertions captured (regex.test did NOT clear scope).
  assert.equal(fp.marks[0][1].length, 3)
})

test('code-ast (Python stdlib ast): captures unittest self.assert*, pytest.raises, parametrize, and nested helper safety', () => {
  const py = [
    'import pytest',
    '@pytest.mark.parametrize("a, b", [(1, 2), (3, 4)])',
    'def test_param(a, b):',
    '    def helper():',
    '        return a + b',
    '    assert helper() > 0',
    '    with pytest.raises(ValueError):',
    '        raise ValueError("boom")',
    '',
    'class TestMath:',
    '    def test_unit(self):',
    '        self.assertEqual(1 + 1, 2)',
  ].join('\n')
  const info = analyzePyFile('tests/test_sample.py', py)
  assert.equal(info.ok, true)
  assert.equal(info.assertionsByTest['tests/test_sample.py::test_param'].length, 2)
  assert.equal(info.assertionsByTest['tests/test_sample.py::TestMath::test_unit'].length, 1)
  assert.equal(info.parametrize.length, 1)
  assert.deepEqual(info.parametrize[0].tables[0].rows, [[1, 2], [3, 4]])
})

test('assertion-history 保护 JS/TS Vitest 与 Jest expect 断言链及重复次数', t => {
  const file = 'tests/pricing.test.ts'
  const old = [
    "import { it, expect } from 'vitest'",
    "it('pricing', async () => {",
    '  expect(calc(10)).toBe(20)',
    '  expect(calc(10)).toBe(20)',
    '  await expect(fetchFee(5)).resolves.toEqual({ fee: 5 })',
    '  expect(() => calc(-1)).toThrow()',
    '})',
    '',
  ].join('\n')
  const root = tmpProject({ [file]: old })
  t.after(() => cleanup(root))
  const records = baselineAssertions(root, ['pricing'], [file])
  assert.equal(records.length, 1)
  assert.equal(records[0].marks[0][1].length, 4)

  const check = next => {
    fs.writeFileSync(path.join(root, file), next)
    return changedAssertions(root, records)
  }
  // 删掉重复断言、弱化 matcher、修改期望值均须触发复核
  assert.deepEqual(check(old.replace('  expect(calc(10)).toBe(20)\n', '')), ['pricing'])
  assert.deepEqual(check(old.replace('.toBe(20)', '.toBeTruthy()')), ['pricing'])
  assert.deepEqual(check(old.replace('{ fee: 5 }', '{ fee: 6 }')), ['pricing'])
  // 新增断言、注释和空白调整不误报
  assert.deepEqual(check(old.replace('toBe(20)', 'toBe( 20 )').replace('\n})', '\n  expect(calc(0)).toBe(0)\n})') + '// note\n'), [])
})
