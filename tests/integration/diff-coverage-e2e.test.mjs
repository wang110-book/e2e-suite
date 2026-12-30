import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { detect, runGate } from '../../e2e-suite/lib/gate-core.mjs'

test('gate-core: Vitest native --related delegation when local vitest binary exists', t => {
  const binName = process.platform === 'win32' ? 'vitest.cmd' : 'vitest'
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
    'src/math.js': 'export const add = (a, b) => a + b\n',
    [`node_modules/.bin/${binName}`]: '@echo off\n',
  })
  t.after(() => cleanup(root))
  const plan = detect(root)
  assert.equal(plan.runner, 'vitest')
  const sel = plan.select(root, ['src/math.js'])
  assert.equal(sel.nativeDelegated, 'vitest')
  assert.ok(sel.args.includes('--related'))
})

test('diff-coverage E2E (node-test): reports uncovered modified branch line and clears when tested', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
    'calc.mjs': 'export function calc(x) {\n  return x\n}\n',
    'tests/calc.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { calc } from '../calc.mjs'\ntest('basic', () => assert.equal(calc(5), 5))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true }).decision, 'pass')

  fs.writeFileSync(path.join(root, 'calc.mjs'), 'export function calc(x) {\n  if (x > 100) {\n    return x - 20\n  }\n  return x\n}\n')
  const r1 = runGate(root, { force: true, full: true })
  assert.equal(r1.decision, 'pass')
  assert.ok(r1.diffCoverage, 'expected diffCoverage on node-test run')
  const f1 = r1.diffCoverage.files.find(f => f.file === 'calc.mjs')
  assert.ok(f1 && f1.uncoveredLines.includes(3), JSON.stringify(r1.diffCoverage))

  fs.writeFileSync(
    path.join(root, 'tests/calc.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { calc } from '../calc.mjs'\ntest('basic', () => { assert.equal(calc(5), 5); assert.equal(calc(200), 180) })\n",
  )
  const r2 = runGate(root, { force: true, full: true })
  assert.equal(r2.decision, 'pass')
  assert.ok(r2.diffCoverage, 'expected diffCoverage on second node-test run')
  assert.equal(r2.diffCoverage.totalUncovered, 0, JSON.stringify(r2.diffCoverage))
})

test('diff-coverage E2E (unittest): sys.monitoring captures exact uncovered branch line alongside fileDeps', t => {
  const root = tmpProject({
    'calc.py': 'def calc(x):\n    return x\n',
    'tests/test_calc.py': 'import unittest\nfrom calc import calc\nclass T(unittest.TestCase):\n    def test_basic(self):\n        self.assertEqual(calc(5), 5)\n',
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true }).decision, 'pass')

  fs.writeFileSync(path.join(root, 'calc.py'), 'def calc(x):\n    if x > 100:\n        return x - 20\n    return x\n')
  const res = runGate(root, { force: true, full: true })
  assert.equal(res.decision, 'pass')
  assert.ok(res.diffCoverage, 'expected diffCoverage on unittest run')
  const f = res.diffCoverage.files.find(x => x.file === 'calc.py')
  assert.ok(f && f.uncoveredLines.includes(3), JSON.stringify(res.diffCoverage))
})

test('diff-coverage E2E (pytest): sys.monitoring captures exact uncovered branch line alongside fileDeps', t => {
  const root = tmpProject({
    'pytest.ini': '[pytest]\ntestpaths = tests\n',
    'calc.py': 'def calc(x):\n    return x\n',
    'tests/test_calc.py': 'from calc import calc\ndef test_basic():\n    assert calc(5) == 5\n',
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true }).decision, 'pass')

  fs.writeFileSync(path.join(root, 'calc.py'), 'def calc(x):\n    if x > 100:\n        return x - 20\n    return x\n')
  const res = runGate(root, { force: true, full: true })
  assert.equal(res.decision, 'pass')
  assert.ok(res.diffCoverage, 'expected diffCoverage on pytest run')
  const f = res.diffCoverage.files.find(x => x.file === 'calc.py')
  assert.ok(f && f.uncoveredLines.includes(3), JSON.stringify(res.diffCoverage))
})
