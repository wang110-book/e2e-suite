import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { analyzeJsFile, analyzePyFile, maskJsCode } from '../../e2e-suite/lib/code-ast.mjs'
import { parseDiffChangedLines, computeV8DiffCoverage, computePyDiffCoverage, formatUncoveredRanges } from '../../e2e-suite/lib/diff-coverage.mjs'
import { fingerprint } from '../../e2e-suite/lib/assertion-history.mjs'
import { historicalImpact } from '../../e2e-suite/lib/history-impact.mjs'
import { inventory, hash } from '../../e2e-suite/lib/task-assets.mjs'
import { parseTolerantJson } from '../../e2e-suite/lib/gate-model.mjs'
import { estimateParallelWallMs } from '../../e2e-suite/lib/test-cache.mjs'
import { detect, runGate } from '../../e2e-suite/lib/gate-core.mjs'
import { extractDiffCandidates } from '../../e2e-suite/lib/diff-inputs.mjs'
import { samplingPlan } from '../../e2e-suite/lib/behavior-plan.mjs'
import { inspectIndependentTests } from '../../e2e-suite/lib/repair-scope.mjs'
import { evaluateGoalDrift, reconcileGoalDrift, updateBlindSpots } from '../../e2e-suite/lib/qa-assistant.mjs'
import { recordFaultInputs, inheritedFaults } from '../../e2e-suite/lib/fault-history.mjs'
import { publishProtection } from '../../e2e-suite/lib/project-store.mjs'
import { updateModulesConfig } from '../../e2e-suite/lib/modules-store.mjs'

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

test('diff-coverage: parses git diff hunks and computes covered vs uncovered lines from V8 JSON', () => {
  const root = tmpProject({
    'src/calc.mjs': 'export function calc(x) {\n  if (x > 10) {\n    return x * 2\n  }\n  return x\n}\n',
  })
  try {
    const diff = [
      'diff --git a/src/calc.mjs b/src/calc.mjs',
      '--- a/src/calc.mjs',
      '+++ b/src/calc.mjs',
      '@@ -2,0 +2,4 @@',
      '+  if (x > 10) {',
      '+    return x * 2',
      '+  }',
      '+  return x',
    ].join('\n')
    const changed = parseDiffChangedLines(diff)
    assert.deepEqual([...changed.get('src/calc.mjs')], [2, 3, 4, 5])
    const fileUrl = 'file:///' + path.join(root, 'src/calc.mjs').replace(/\\/g, '/').replace(/^\/+/, '')
    const src = fs.readFileSync(path.join(root, 'src/calc.mjs'), 'utf8')
    const startRet2 = src.indexOf('return x * 2')
    const covData = [{
      result: [{
        url: fileUrl,
        functions: [{
          ranges: [
            { startOffset: 0, endOffset: src.length, count: 1 },
            { startOffset: startRet2, endOffset: startRet2 + 'return x * 2'.length, count: 0 },
          ],
        }],
      }],
    }]
    const report = computeV8DiffCoverage(root, covData, changed)
    assert.equal(report.totalChanged, 3) // lines 2, 3, 5 (line 4 is `}`)
    assert.equal(report.totalCovered, 2)
    assert.deepEqual(report.files[0].uncoveredLines, [3])
  } finally {
    cleanup(root)
  }
})

test('history-impact: reverse call graph discovers failing test calling a caller of modified helper', t => {
  const root = tmpProject({
    'helper.mjs': 'export function discount(x) { return x }\n',
    'service.mjs': "import { discount } from './helper.mjs'\nexport function checkout(x) { return discount(x) }\n",
    'unrelated.mjs': 'export function ping() { return 1 }\n',
    'checkout.test.mjs': "import { checkout } from './service.mjs'\nimport { ping } from './unrelated.mjs'\ntest('checkout_fail', () => assert.equal(checkout(10), 5))\ntest('ping_fail', () => assert.equal(ping(), 2))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const task = { checks: [], methods: [{ id: 'helper.mjs#discount', name: 'discount' }] }
  const impacted = historicalImpact(root, inventory(root), task, ['checkout_fail', 'ping_fail'])
  assert.deepEqual(impacted, ['checkout_fail'])
})

test('gate-model: parseTolerantJson skips prose brackets and preserves commas inside strings', () => {
  const raw = '[Note] Checking result...\n{"verdict":"confirmed","note":"expected [1, ] got [2]"}'
  const parsed = parseTolerantJson(raw, {
    fields: { verdict: { type: 'string', required: true }, note: { type: 'string', required: true } },
  })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value.verdict, 'confirmed')
  assert.equal(parsed.value.note, 'expected [1, ] got [2]')
})

test('test-cache: LPT parallel makespan estimate is strictly more accurate than fluid bound', () => {
  // 3 jobs: 10s, 6s, 6s on 2 workers -> optimal LPT is [10] and [6, 6]=12s, not ceil(22/2)=11s.
  const est = estimateParallelWallMs(['a', 'b', 'c'], f => ({ a: 10_000, b: 6_000, c: 6_000 }[f]), 2)
  assert.equal(est, 12_000)
})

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

test('diff-inputs + behavior-plan: strict inequality generates TRUE witness and samplingPlan avoids 3000ms cliff', () => {
  const cands = extractDiffCandidates(
    ['export function f(x, y) {', '  if (x > 10 && y < 20) return 99', '  return 0', '}'],
    ['x', 'y'],
    [[0, 100], [0, 100]],
    64,
    false,
  )
  // Must include the satisfying witness (11, 19) where x > 10 && y < 20 is TRUE.
  assert.ok(cands.some(row => row[0] === 11 && row[1] === 19), `expected [11,19] in ${JSON.stringify(cands)}`)

  const sp = samplingPlan(2500, false, 100)
  assert.ok(sp.sampleLimit > 64, `expected smooth budget > 64 at 2500ms, got ${sp.sampleLimit}`)
})

test('repair-scope: inspectIndependentTests accepts unittest Python test files', t => {
  const root = tmpProject({
    'app.py': 'def add(a, b): return a + b\n',
    'tests/test_new.py': 'import unittest\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(1, 1)\n',
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const appHash = hash(fs.readFileSync(path.join(root, 'app.py')))
  const assets = inventory(root)
  const task = {
    runner: 'unittest',
    protectedCases: [],
    existing: [],
    checks: [],
    snapshot: { hashes: { 'app.py': appHash }, tests: [] },
  }
  const res = inspectIndependentTests(root, task, assets, assets)
  assert.ok(Array.isArray(res.extra), JSON.stringify(res))
  assert.equal(res.extra.length, 1)
  assert.equal(res.extra[0].file, 'tests/test_new.py')
})

test('qa-assistant: Chinese goal never suppresses coverage-reduced alert and subset green does not clear it', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  updateModulesConfig(root, {
    designGoals: { items: [{ id: 'g1', text: '禁止结算路径跳过库存校验' }], driftSensitivity: 'high' },
  })
  const ev = await evaluateGoalDrift(root, {
    decision: 'unevaluated',
    reason: 'coverage-reduced',
    changedFiles: ['src/order.mjs'],
    testResult: 'unknown',
  })
  assert.equal(ev.alerted, true)
  assert.equal(ev.alert.severity, 'high')

  // Subset passing run MUST NOT auto-resolve protection alert.
  const recSub = reconcileGoalDrift(root, { decision: 'pass', testResult: 'passed', scope: 'subset' })
  assert.equal(recSub.resolvedCount, 0)

  // Full passing run DOES resolve it.
  const recFull = reconcileGoalDrift(root, { decision: 'pass', testResult: 'passed', scope: 'full' })
  assert.equal(recFull.resolvedCount, 1)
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

test('diff-coverage (Python): supports standard coverage.py JSON and filters docstrings/comments/else', t => {
  const root = tmpProject({
    'src/pricing.py': [
      'def calc(amount):',
      '    """Docstring line."""',
      '    # comment line',
      '    if amount > 100:',
      '        return amount - 20',
      '    else:',
      '        return amount',
      '',
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  const changed = new Map([['src/pricing.py', new Set([2, 3, 4, 5, 6, 7])]])
  const coveragePyJson = {
    files: {
      'src/pricing.py': { executed_lines: [1, 4, 7] },
    },
  }
  const report = computePyDiffCoverage(root, coveragePyJson, changed)
  assert.deepEqual(report.files[0].changedLines, [4, 5, 7])
  assert.deepEqual(report.files[0].coveredLines, [4, 7])
  assert.deepEqual(report.files[0].uncoveredLines, [5])
  assert.equal(report.totalUncovered, 1)
  assert.equal(formatUncoveredRanges([3, 4, 5, 10, 12, 13]), '3-5, 10, 12-13')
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

test('qa-assistant: updateBlindSpots surfaces execution-verified uncovered-diff-lines with formatted ranges', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  const res = await updateBlindSpots(root, {
    changedFiles: ['src/payment.mjs'],
    diff: '',
    diffCoverage: {
      totalChanged: 5,
      totalCovered: 1,
      totalUncovered: 4,
      ratio: 0.2,
      files: [{ file: 'src/payment.mjs', uncoveredLines: [12, 13, 14, 20], changedCount: 5, coveredCount: 1 }],
    },
  })
  const hit = res.items.find(i => i.kind === 'uncovered-diff-lines')
  assert.ok(hit, JSON.stringify(res))
  assert.equal(hit.severity, 'high')
  assert.match(hit.reason, /12-14, 20/)
})
