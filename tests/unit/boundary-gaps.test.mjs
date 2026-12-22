import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  extractMethodBodies,
  extractBoundaryObligations,
  extractObservedTestInputs,
  analyzeBoundaryGaps,
} from '../../e2e-suite/lib/boundary-gaps.mjs'
import { inventory } from '../../e2e-suite/lib/task-assets.mjs'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'

test('extractMethodBodies handles JS/arrow/Python functions and ignores comments/CRLF', () => {
  const jsLF = [
    '// leading comment',
    'export function calc(a, b) {',
    '  if (a < 0) return 0',
    '  return a + b',
    '}',
    'export const double = (x) => x * 2;',
  ].join('\n')
  const jsCRLF = [
    '// different comment',
    'export function calc(a, b) {',
    '  /* block comment */',
    '  if (a < 0)   return 0',
    '  return a + b',
    '}',
    'export const double = (x) => x * 2;',
  ].join('\r\n')
  const bodiesLF = extractMethodBodies(jsLF, false)
  const bodiesCRLF = extractMethodBodies(jsCRLF, false)
  assert.equal(bodiesLF.length, 2)
  assert.equal(bodiesLF[0].name, 'calc')
  assert.equal(bodiesLF[1].name, 'double')
  // Stripping comments leaves normalizedCode identical for CRLF/comment edits.
  assert.equal(bodiesLF[1].normalizedCode, bodiesCRLF[1].normalizedCode)

  const pyText = [
    'def compute(hours, rate):',
    '    # comment here',
    '    if hours < 0:',
    '        return 0',
    '    return hours * rate',
    '',
    'def helper(n): return n + 1',
  ].join('\n')
  const pyBodies = extractMethodBodies(pyText, true)
  assert.equal(pyBodies.length, 2)
  assert.equal(pyBodies[0].name, 'compute')
  assert.equal(pyBodies[1].name, 'helper')
})

test('analyzeBoundaryGaps ignores comment/whitespace/CRLF-only edits', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ type: 'module' }),
    'src/math.mjs': 'export function fee(n) {\n  return n * 10\n}\n',
    'tests/math.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { fee } from '../src/math.mjs'\ntest('fee', () => assert.equal(fee(2), 20))\n",
  })
  t.after(() => cleanup(root))
  const commit = commitFixture(root)
  fs.writeFileSync(path.join(root, 'src/math.mjs'), '// updated note\r\nexport function fee(n) {\r\n  // inner\r\n  return n * 10\r\n}\r\n')
  const assets = inventory(root)
  const res = analyzeBoundaryGaps(root, { commit, files: ['src/math.mjs'], methods: [] }, assets, new Set(['fee']))
  assert.deepEqual(res.gaps, [])
})

test('extractBoundaryObligations detects sign-guard, removed clamp, guarded threshold, param-relation, rounding, and joint-guard without expected values', () => {
  const signObs = extractBoundaryObligations(['if (hours < 0) return 0'], ['hours', 'rate'], false)
  assert.equal(signObs[0].kind, 'sign-guard')
  assert.equal(signObs[0].idx, 0)

  const removedClampObs = extractBoundaryObligations(
    ['return unit * qty'],
    ['unit', 'qty'],
    false,
    { isDiff: true, removedLines: ['return Math.max(0, unit * qty)'] },
  )
  assert.ok(removedClampObs.some(o => o.kind === 'sign-guard'))

  const pyClampObs = extractBoundaryObligations(
    ['return amount - face'],
    ['amount', 'face'],
    true,
    { isDiff: true, removedLines: ['return max(0, amount - face)'] },
  )
  assert.ok(pyClampObs.some(o => o.kind === 'sign-guard' && Array.isArray(o.diffPair)))

  const guardObs = extractBoundaryObligations(
    ['return isMember ? amount >= 100 : amount >= 1000'],
    ['amount', 'isMember'],
    false,
  )
  const memberOb = guardObs.find(o => o.kind === 'threshold' && o.value === 100)
  const guestOb = guardObs.find(o => o.kind === 'threshold' && o.value === 1000)
  assert.equal(memberOb.guard.value, true)
  assert.equal(guestOb.guard.value, false)

  const pyGuardObs = extractBoundaryObligations(
    ['if is_vip:', '    return spend >= 100'],
    ['spend', 'is_vip'],
    true,
  )
  assert.equal(pyGuardObs.find(o => o.kind === 'threshold' && o.value === 100).guard.value, true)

  const relObs = extractBoundaryObligations(['if (stock < qty) return "rejected"'], ['stock', 'qty'], false, { isDiff: true })
  assert.ok(relObs.some(o => o.kind === 'param-relation' && o.side === 'lt'))

  const roundJs = extractBoundaryObligations(['return Math.min(Math.floor(spend * 0.3), cap)'], ['spend', 'cap'], false)
  const roundOb = roundJs.find(o => o.kind === 'rounding')
  assert.equal(roundOb.num, 3)
  assert.equal(roundOb.denom, 10)
  assert.equal(roundOb.clampIdx, 1)

  const roundPy = extractBoundaryObligations(['raw = spend * 3 // 10', 'return min(raw, cap)'], ['spend', 'cap'], true)
  const roundPyOb = roundPy.find(o => o.kind === 'rounding')
  assert.equal(roundPyOb.num, 3)
  assert.equal(roundPyOb.denom, 10)
  assert.equal(roundPyOb.clampIdx, 1)

  const jointObs = extractBoundaryObligations(['if (unit === 1000 && qty === 4) return 5000'], ['unit', 'qty'], false)
  assert.ok(jointObs.some(o => o.kind === 'joint-guard'))
})

test('extractObservedTestInputs decodes literals, bindings, tables, JSON matrices, exhaustive ranges, parametrize, and opaque calls', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ type: 'module' }),
    'src/calc.mjs': 'export function calc(a, b) { return a + b }\nexport function helper(x) { return x }\n',
    'src/pycalc.py': 'def pycalc(a, b):\n    return a + b\n',
    'tests/calc.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { calc as subject, helper } from '../src/calc.mjs'",
      "test('lit', () => {",
      "  const neg = -5",
      "  assert.equal(subject(neg, 10), 5)",
      "  for (const [x, y] of [[10, 10], [3, 4]]) { assert.equal(subject(x, y), x + y) }",
      "})",
      "test('matrix', async () => {",
      '  { const actual = subject(...JSON.parse("[100,200]")); assert.deepStrictEqual(actual, 300) }',
      "})",
      "test('range', async () => {",
      '  for (let value = 0; value <= 20; value++) {',
      '    const args = JSON.parse("[0]")',
      '    args[0] = value',
      '    assert.equal(helper(...args), value)',
      '  }',
      "})",
      "test('opaque', () => {",
      "  const make = () => [1, 2]",
      "  assert.equal(subject(...make()), 3)",
      "})",
    ].join('\n'),
    'tests/test_pycalc.py': [
      'import pytest',
      'from src.pycalc import pycalc as subject',
      '@pytest.mark.parametrize("a, b, want", [(0, 1, 1), (-2, 5, 3)])',
      'def test_param(a, b, want):',
      '    assert subject(a, b) == want',
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const assets = inventory(root)
  const calcEntry = assets.methods.find(m => m.id === 'src/calc.mjs#calc')
  const helperEntry = assets.methods.find(m => m.id === 'src/calc.mjs#helper')
  const pyEntry = assets.methods.find(m => m.id === 'src/pycalc.py#pycalc')

  const obsCalc = extractObservedTestInputs(root, assets, calcEntry, new Set(['lit', 'matrix', 'opaque']))
  assert.ok(obsCalc.tuples.some(r => r[0] === -5 && r[1] === 10))
  assert.ok(obsCalc.tuples.some(r => r[0] === 10 && r[1] === 10))
  assert.ok(obsCalc.tuples.some(r => r[0] === 100 && r[1] === 200))
  assert.equal(obsCalc.opaqueCalls, 1)

  const obsHelper = extractObservedTestInputs(root, assets, helperEntry, new Set(['range']))
  assert.equal(obsHelper.intervals.length, 1)
  assert.equal(obsHelper.intervals[0].lo, 0)
  assert.equal(obsHelper.intervals[0].hi, 20)
  assert.equal(obsHelper.opaqueCalls, 0)

  const obsPy = extractObservedTestInputs(root, assets, pyEntry, new Set(['tests/test_pycalc.py::test_param']))
  assert.ok(obsPy.tuples.some(r => r[0] === 0 && r[1] === 1))
  assert.ok(obsPy.tuples.some(r => r[0] === -2 && r[1] === 5))
})

test('analyzeBoundaryGaps tracks 1-hop forwarded helper obligations and never outputs expected values', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ type: 'module' }),
    'src/quota.mjs': 'export function remainingQuota(quota, used) { return quota < used ? null : quota - used }\n',
    'tests/quota.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { remainingQuota } from '../src/quota.mjs'\ntest('q', () => { assert.equal(remainingQuota(10, 5), 5); assert.equal(remainingQuota(3, 5), null); assert.equal(remainingQuota(5, 5), 0) })\n",
  })
  t.after(() => cleanup(root))
  const commit = commitFixture(root)
  fs.writeFileSync(
    path.join(root, 'src/report.mjs'),
    "import { remainingQuota } from './quota.mjs'\nexport function allocateQuota(quota, used) {\n  const rem = remainingQuota(quota, used)\n  return rem === null ? 'rejected' : 'ok'\n}\n",
  )
  fs.writeFileSync(
    path.join(root, 'tests/report.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { allocateQuota } from '../src/report.mjs'\ntest('alloc', () => { assert.equal(allocateQuota(10, 5), 'ok'); assert.equal(allocateQuota(3, 5), 'rejected') })\n",
  )
  const assets = inventory(root)
  const res = analyzeBoundaryGaps(root, { commit, files: ['src/report.mjs'], methods: [{ id: 'src/report.mjs#allocateQuota' }] }, assets, new Set(['q', 'alloc']))
  assert.equal(res.blocking.length, 0)
  assert.equal(res.advisory.length, 1)
  assert.equal(res.advisory[0].kind, 'param-relation')
  assert.ok(res.advisory[0].suggestedInputs.some(([q, u]) => q === u))
  // Verify suggestedInputs only holds argument tuples, never expected return strings
  for (const row of res.advisory[0].suggestedInputs) {
    assert.ok(Array.isArray(row) && row.every(v => typeof v === 'number' || typeof v === 'boolean'))
  }
})
