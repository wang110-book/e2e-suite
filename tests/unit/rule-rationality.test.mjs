import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { captureQaFacts } from '../../e2e-suite/lib/qa-assistant.mjs'
import { inspectDelivery, isPureAdditiveTestEdit } from '../../e2e-suite/lib/delivery.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'

test('captureQaFacts ignores symbols moved to single-line or multi-line re-exports and catches truly dropped exports', t => {
  const root = tmpProject({
    'api.mjs': [
      'export function movedSingle() { return 1 }',
      'export function movedMulti() { return 2 }',
      'export const aliasedFn = () => 3',
      'export function actuallyGone() { return 4 }',
      '',
    ].join('\n'),
    'sub.mjs': [
      'export function movedSingle() { return 1 }',
      'export function movedMulti() { return 2 }',
      'export const internalHelper = () => 3',
      '',
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  fs.writeFileSync(
    path.join(root, 'api.mjs'),
    [
      "export { movedSingle } from './sub.mjs'",
      'export {',
      '  movedMulti,',
      '  /* comment */ internalHelper as aliasedFn,',
      "} from './sub.mjs'",
      '',
    ].join('\n'),
  )

  const { qaFacts } = captureQaFacts(root, ['api.mjs'])
  assert.deepEqual(qaFacts.dropped, ['actuallyGone'])
})

test('non-explicit-delivery full-passed runs on clean tree (no-current-delta) and docs-only return pass/green', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'README.md': '# Demo\n',
    'math.mjs': 'export const add = (a, b) => a + b\n',
    'tests/math.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../math.mjs'\ntest('adds positives', () => assert.equal(add(1, 2), 3))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  assert.equal(runGate(root, { prepare: true }).decision, 'pass')

  // Clean tree (no-current-delta): non-explicit full pass (even via background-card delivery) -> green; explicit delivery -> unevaluated/no-current-delta
  const cleanFull = runGate(root, { force: true, full: true, trigger: 'background-card' })
  assert.equal(cleanFull.decision, 'pass', JSON.stringify(cleanFull))
  assert.equal(cleanFull.reason, 'green')
  assert.equal(cleanFull.testResult, 'passed')

  const cleanExplicit = runGate(root, { force: true, full: true, delivery: true })
  assert.equal(cleanExplicit.decision, 'unevaluated', JSON.stringify(cleanExplicit))
  assert.equal(cleanExplicit.reason, 'no-current-delta')

  // Docs-only edit: non-explicit full pass (even via background-card delivery) -> green; explicit delivery -> unevaluated/docs-only
  fs.writeFileSync(path.join(root, 'README.md'), '# Demo updated\n')
  const docsFull = runGate(root, { force: true, full: true, trigger: 'background-card' })
  assert.equal(docsFull.decision, 'pass', JSON.stringify(docsFull))
  assert.equal(docsFull.reason, 'green')
  assert.equal(docsFull.testResult, 'passed')

  const docsExplicit = runGate(root, { force: true, full: true, delivery: true })
  assert.equal(docsExplicit.decision, 'unevaluated', JSON.stringify(docsExplicit))
  assert.equal(docsExplicit.reason, 'docs-only')
})

test('isPureAdditiveTestEdit exempts pure behavioral additions and fails closed on unsafe edits', t => {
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

  // Valid behavioral addition
  fs.writeFileSync(testFile, original + "\ntest('adds negatives', () => assert.equal(add(-1, -2), -3))\n")
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), true)
  const delivery = inspectDelivery(root, baseline, head)
  assert.equal(delivery.issue, 'additive-tests-only')
  assert.deepEqual(delivery.additiveFiles, ['tests/math.test.mjs'])

  // Comment-only edit -> rejected
  fs.writeFileSync(testFile, original + '// just a comment\n')
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), false)
  assert.equal(inspectDelivery(root, baseline, head).issue, 'frozen-test')

  // Modified existing line -> rejected
  fs.writeFileSync(testFile, original.replace('1, 2), 3', '2, 2), 4') + "\ntest('adds negatives', () => assert.equal(add(-1, -2), -3))\n")
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), false)

  // .skip / .only -> rejected
  fs.writeFileSync(testFile, original + "\ntest.skip('skipped', () => assert.equal(add(-1, -2), -3))\n")
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), false)

  // Hook injection (beforeEach) -> rejected
  fs.writeFileSync(testFile, original + "\nbeforeEach(() => {})\ntest('adds negatives', () => assert.equal(add(-1, -2), -3))\n")
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), false)

  // Arbitrary top-level code -> rejected
  fs.writeFileSync(testFile, original + "\nconst x = 1\ntest('adds negatives', () => assert.equal(add(-x, -2), -3))\n")
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), false)

  // Tautological assertion -> rejected
  fs.writeFileSync(testFile, original + "\ntest('fake-pass', () => assert.equal(1, 1))\n")
  assert.equal(isPureAdditiveTestEdit(root, baseline, 'tests/math.test.mjs'), false)
  assert.equal(inspectDelivery(root, baseline, head).issue, 'frozen-test')
})

test('runGate passes automatically when purely appending a genuine behavioral test to a protected file', t => {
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
  commitFixture(root)

  assert.equal(runGate(root, { prepare: true }).decision, 'pass')

  fs.writeFileSync(path.join(root, 'tests/math.test.mjs'), original + "\ntest('adds negatives', () => assert.equal(add(-1, -2), -3))\n")
  const res = runGate(root)
  assert.equal(res.decision, 'pass', JSON.stringify(res))
  assert.equal(res.testResult, 'passed')
})
