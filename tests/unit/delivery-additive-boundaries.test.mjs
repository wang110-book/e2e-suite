import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { inspectDelivery, isPureAdditiveTestEdit } from '../../e2e-suite/lib/delivery.mjs'

function hasPython() {
  for (const bin of process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']) {
    if (spawnSync(bin, ['--version'], { stdio: 'ignore', windowsHide: true, timeout: 3000 }).status === 0) return true
  }
  return false
}

test('isPureAdditiveTestEdit enforces commit, extension, whitespace, CRLF, and 1 MiB size boundaries', t => {
  const original = [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { add } from '../math.mjs'",
    "test('adds positives', () => assert.equal(add(1, 2), 3))",
    '',
  ].join('\n')
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'math.mjs': 'export const add = (a, b) => a + b\n',
    'notes.txt': 'hello\n',
    'tests/math.test.mjs': original,
  })
  t.after(() => cleanup(root))
  const head = commitFixture(root)
  const baseline = { runner: 'node-test', commit: head, failing: [], skipped: 0, cases: ['adds positives'] }
  const testFile = path.join(root, 'tests/math.test.mjs')

  // Invalid / missing commit SHA and non-code extension
  assert.equal(isPureAdditiveTestEdit(root, { commit: '' }, 'tests/math.test.mjs'), false)
  assert.equal(isPureAdditiveTestEdit(root, { commit: 'not-a-sha' }, 'tests/math.test.mjs'), false)
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'notes.txt'), false)

  // Trailing whitespace/newline-only edit
  fs.writeFileSync(testFile, original + '\n   \n')
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), false)

  // CRLF line endings with genuine appended test
  fs.writeFileSync(testFile, (original + "\ntest('crlf add', () => assert.equal(add(2, 3), 5))\n").replace(/\n/g, '\r\n'))
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), true)

  // File exceeding 1 MiB byte boundary
  const padding = 'x'.repeat(1024 * 1024 + 64)
  fs.writeFileSync(testFile, original + `\ntest('huge case', () => assert.equal(add(1, 0), '${padding}'))\n`)
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), false)
})

test('isPureAdditiveTestEdit handles duplicate names, nested suites, tautologies, and inspectDelivery coexistence', t => {
  const original = [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { add } from '../math.mjs'",
    "test('adds positives', () => assert.equal(add(1, 2), 3))",
    '',
  ].join('\n')
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'math.mjs': 'export const add = (a, b) => a + b\n',
    'tests/math.test.mjs': original,
  })
  t.after(() => cleanup(root))
  const head = commitFixture(root)
  const baseline = { runner: 'node-test', commit: head, failing: [], skipped: 0, cases: ['adds positives'] }
  const testFile = path.join(root, 'tests/math.test.mjs')

  // Duplicate baseline name and duplicate newly added name
  fs.writeFileSync(testFile, original + "\ntest('adds positives', () => assert.equal(add(2, 2), 4))\n")
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), false)
  fs.writeFileSync(testFile, original + "\ntest('dup', () => assert.equal(add(1, 1), 2))\ntest('dup', () => assert.equal(add(2, 2), 4))\n")
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), false)

  // Empty describe suite and empty test body
  fs.writeFileSync(testFile, original + "\ndescribe('empty', () => {})\n")
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), false)
  fs.writeFileSync(testFile, original + "\ntest('no-assert', () => {})\n")
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), false)

  // Nested valid suite with non-tautological assert.ok
  fs.writeFileSync(testFile, original + "\ndescribe('suite', () => { test('nested ok', () => assert.ok(add(1, 2))) })\n")
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), true)

  // Tautological assert / expect variants fail closed
  for (const body of [
    'assert.ok(true)',
    'const x = add(1, 2); assert.equal(x, x)',
    'expect(1).toBe(1)',
    'expect(true).toBeTruthy()',
  ]) {
    fs.writeFileSync(testFile, original + `\ntest('taut', () => { ${body} })\n`)
    assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), false, body)
  }

  // Non-tautological chained expect matcher passes
  fs.writeFileSync(testFile, original + "\ntest('expect ok', () => expect(add(1, 2)).not.toBe(0))\n")
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), true)

  // inspectDelivery with pure-additive protected file + brand-new untracked test file
  fs.writeFileSync(path.join(root, 'tests/extra.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('extra', () => assert.equal(1, 1))\n")
  const delivery = inspectDelivery(root, baseline, head)
  assert.equal(delivery.issue, 'additive-tests-only')
  assert.deepEqual(delivery.additiveFiles, ['tests/math.test.mjs'])
})

test('isPureAdditiveTestEdit checks Python additive, tautology, top-level code, and skip boundaries', t => {
  if (!hasPython()) {
    t.skip('python unavailable')
    return
  }
  const original = [
    'def add(a, b):',
    '    return a + b',
    '',
    'def test_add():',
    '    assert add(1, 2) == 3',
    '',
  ].join('\n')
  const root = tmpProject({
    'tests/test_math.py': original,
  })
  t.after(() => cleanup(root))
  const head = commitFixture(root)
  const baseline = { runner: 'pytest', commit: head, failing: [], skipped: 0, cases: ['tests/test_math.py::test_add'] }
  const pyFile = path.join(root, 'tests/test_math.py')

  // Valid additive Python test
  fs.writeFileSync(pyFile, original + '\ndef test_sub():\n    assert add(2, -1) == 1\n')
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/test_math.py'), true)

  // Tautological Python assertions
  fs.writeFileSync(pyFile, original + '\ndef test_taut_true():\n    assert True\n')
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/test_math.py'), false)
  fs.writeFileSync(pyFile, original + '\ndef test_taut_eq():\n    assert 1 == 1\n')
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/test_math.py'), false)

  // Top-level assignment before test and @pytest.mark.skip
  fs.writeFileSync(pyFile, original + '\nX = 1\ndef test_after_assign():\n    assert X == 1\n')
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/test_math.py'), false)
  fs.writeFileSync(pyFile, original + '\n@pytest.mark.skip\ndef test_skipped():\n    assert add(1, 2) == 3\n')
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/test_math.py'), false)
})
