import test from 'node:test'
import assert from 'node:assert/strict'
import { compactRun } from '../../e2e-suite/lib/compact.mjs'

test('compactRun omits hygiene, redundancy, and coupling fields when absent or non-high', () => {
  const clean = compactRun({
    runId: '1700000000000-00000000-0000-0000-0000-000000000001',
    runner: 'node-test',
    decision: 'pass',
    reason: 'passed',
    scope: 'full',
    testResult: 'passed',
    durationMs: 120,
    evidence: { total: 5, skipped: 0, extra: 'ignored' },
    couplingMetrics: {
      testFanIn: [{ file: 'tests/unit/a.test.mjs', depCount: 2, high: false }],
      sourceBlast: [{ file: 'src/a.mjs', affectedTests: 1, totalTests: 5, blastRatio: 0.2, high: false }],
    },
  })
  assert.equal('hygieneWarnings' in clean, false)
  assert.equal('redundancyWarnings' in clean, false)
  assert.equal('couplingMetrics' in clean, false)
  assert.deepEqual(clean.evidence, { total: 5, skipped: 0 })
})

test('compactRun preserves capped advisory hygiene, redundancy, and high-only coupling on passing runs', () => {
  const many = Array.from({ length: 7 }, (_, i) => ({
    code: `smell-${i}`,
    file: `tests/unit/f${i}.test.mjs`,
    msg: `msg-${i}`,
    fix: `fix-${i}`,
    extra: 'drop-me',
  }))
  const dup = [{ code: 'duplicate-test', file: 'tests/unit/dup.test.mjs', msg: 'dup', fix: 'merge' }]
  const highFanIn = Array.from({ length: 6 }, (_, i) => ({
    file: `tests/unit/h${i}.test.mjs`,
    depCount: 20 + i,
    high: true,
  }))
  const out = compactRun({
    runId: '1700000000000-00000000-0000-0000-0000-000000000002',
    runner: 'node-test',
    decision: 'pass',
    reason: 'passed',
    scope: 'smart',
    testResult: 'passed',
    durationMs: 250,
    evidence: { total: 10, skipped: 0 },
    hygieneWarnings: many,
    redundancyWarnings: dup,
    couplingMetrics: {
      testFanIn: [{ file: 'tests/unit/low.test.mjs', depCount: 1, high: false }, ...highFanIn],
      sourceBlast: [{ file: 'src/hub.mjs', affectedTests: 8, totalTests: 10, blastRatio: 0.8, high: true }],
    },
  })
  assert.equal(out.hygieneWarnings.length, 5)
  assert.deepEqual(Object.keys(out.hygieneWarnings[0]), ['code', 'file', 'msg'])
  assert.deepEqual(out.redundancyWarnings, [{ code: 'duplicate-test', file: 'tests/unit/dup.test.mjs', msg: 'dup' }])
  assert.equal(out.couplingMetrics.testFanIn.length, 5)
  assert.ok(out.couplingMetrics.testFanIn.every(x => x.high))
  assert.deepEqual(out.couplingMetrics.sourceBlast, [{ file: 'src/hub.mjs', affectedTests: 8, totalTests: 10, blastRatio: 0.8, high: true }])
})

test('compactRun returns non-passing or pending runs unmodified', () => {
  const failed = { decision: 'block', testResult: 'failed', reason: 'failed', tail: 'boom' }
  assert.strictEqual(compactRun(failed), failed)
  const pending = { decision: 'pass', testResult: 'passed', pending: true, detail: 'keep' }
  assert.strictEqual(compactRun(pending), pending)
})
