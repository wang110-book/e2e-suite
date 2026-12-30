import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { runGate, markEdit, stateFor } from '../../e2e-suite/lib/gate-core.mjs'
import { checkTestCoupling, checkTestRedundancy, inspectTestHygiene, computeCouplingMetrics } from '../../e2e-suite/lib/test-hygiene.mjs'
import { changeSettings, settingsFor, listRuns, runDetail, appendRun } from '../../e2e-suite/lib/project-store.mjs'
import { suggestRunReview } from '../../e2e-suite/lib/qa-assistant.mjs'

const SESSION = 'review-20261228'
const _dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'suite-data-')))
process.env.E2E_SUITE_HOME = _dataDir
if (process.env.E2E_SUITE_AUTO_BASELINE === undefined) process.env.E2E_SUITE_AUTO_BASELINE = '0'
delete process.env.E2E_SUITE_SESSION_ID
after(() => {
  try { fs.rmSync(_dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch {}
})
function tmpProject(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-rev28-'))
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  return dir
}
function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
}
function commitFixture(root, msg = 'init') {
  const git = args => spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true })
  if (!fs.existsSync(path.join(root, '.git'))) {
    git(['init'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
  }
  git(['add', '-A'])
  git(['commit', '-m', msg, '--allow-empty'])
}
function enableAdaptive(root) {
  changeSettings(root, SESSION, {
    scope: 'project',
    revision: settingsFor(root, SESSION).revision,
    operationId: 'op-adaptive-' + Date.now() + '-' + Math.random(),
    patch: { gateMode: 'smart' },
  })
}

test('duplicate test-timeout marks duplicate/skippedRepeat/not-run and QA review reports reused timeout', async t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'slow.test.mjs': "import test from 'node:test'; test('slow', async () => { await new Promise(r => setTimeout(r, 1500)) })\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  fs.writeFileSync(path.join(root, 'slow.test.mjs'), "import test from 'node:test'; test('slow', async () => { await new Promise(r => setTimeout(r, 1500)) }) // dirty\n")

  changeSettings(root, SESSION, {
    scope: 'project',
    revision: settingsFor(root, SESSION).revision,
    operationId: 'op-timeout-120',
    patch: { foregroundBudgetMs: 120 },
  })
  const first = runGate(root, { session: SESSION })
  assert.equal(first.reason, 'test-timeout')
  assert.equal(first.scope, 'full')

  const second = runGate(root, { session: SESSION })
  assert.equal(second.reason, 'test-timeout')
  assert.equal(second.scope, 'none')
  assert.equal(second.duplicate, true)
  assert.equal(second.skippedRepeat, true)
  assert.equal(second.testResult, 'not-run')
  assert.equal(second.repeatOf, first.runId)

  const review = await suggestRunReview(root, second.runId, { preferModel: false })
  assert.match(review.note || '', /复用了上次同改动的前台超时记录/)
  assert.doesNotMatch(review.note || '', /运行 0 秒后超时/)
})

test('test-hygiene detects coupling, internal imports, duplicate overlap, and respects TEST_GATE_HYGIENE=0', t => {
  const files = {
    'a.mjs': 'export const computeAlpha = x => x + 1\n',
    'b.mjs': 'export const computeBeta = x => x + 2\n',
    'c.mjs': 'export const computeGamma = x => x + 3\n',
    'd.mjs': 'export const computeDelta = x => x + 4\n',
    'e.mjs': 'export const computeEpsilon = x => x + 5\n',
    'tests/unit/a.test.mjs': `
import test from 'node:test'
import assert from 'node:assert/strict'
import { computeAlpha } from '../../a.mjs'
test('alpha', () => { assert.equal(computeAlpha(1), 2) })
`,
    'tests/unit/a-dup.test.mjs': `
import test from 'node:test'
import assert from 'node:assert/strict'
import { computeAlpha } from '../../a.mjs'
test('alpha copy', () => { assert.equal(computeAlpha(2), 3) })
`,
    'tests/unit/coupled.test.mjs': `
import test from 'node:test'
import { computeAlpha } from '../../a.mjs'
import { computeBeta } from '../../b.mjs'
import { computeGamma } from '../../c.mjs'
import { computeDelta } from '../../d.mjs'
import { computeEpsilon } from '../../e.mjs'
import { secret } from '../../../internal/secret.mjs'
test('many', () => { computeAlpha(1); computeBeta(1); computeGamma(1); computeDelta(1); computeEpsilon(1); secret() })
`,
    'tests/integration/a-flow.test.mjs': `
import test from 'node:test'
import assert from 'node:assert/strict'
import { computeAlpha } from '../../a.mjs'
import { computeBeta } from '../../b.mjs'
test('alpha flow', () => { assert.equal(computeAlpha(1) + computeBeta(1), 5) })
`,
  }
  const root = tmpProject(files)
  t.after(() => cleanup(root))

  const coupledContent = files['tests/unit/coupled.test.mjs']
  const couplingWarnings = checkTestCoupling(root, 'tests/unit/coupled.test.mjs', coupledContent)
  assert.ok(couplingWarnings.some(w => w.code === 'high-import-fanout'))
  assert.ok(couplingWarnings.some(w => w.code === 'deep-internal-import'))

  const dupWarnings = checkTestRedundancy(root, ['tests/unit/a-dup.test.mjs'], ['tests/unit/a.test.mjs', 'tests/unit/a-dup.test.mjs'])
  assert.ok(dupWarnings.some(w => w.code === 'duplicate-test-overlap' && w.overlapsWith === 'tests/unit/a.test.mjs' && w.sameLayer === true))

  // Cross-layer integration test with extra module (< 0.90 overlap) should not trigger false duplicate warning
  const crossDup = checkTestRedundancy(root, ['tests/integration/a-flow.test.mjs'], ['tests/unit/a.test.mjs'])
  assert.equal(crossDup.length, 0)

  // markEdit surfaces hygieneWarnings without affecting marked
  const m = markEdit(root, 'tests/unit/coupled.test.mjs')
  assert.equal(m.marked, true)
  assert.ok(Array.isArray(m.hygieneWarnings) && m.hygieneWarnings.length >= 2)

  // Opt-out via TEST_GATE_HYGIENE=0
  const prev = process.env.TEST_GATE_HYGIENE
  process.env.TEST_GATE_HYGIENE = '0'
  try {
    assert.deepEqual(inspectTestHygiene(root, 'tests/unit/coupled.test.mjs', coupledContent), [])
    assert.deepEqual(checkTestRedundancy(root, ['tests/unit/a-dup.test.mjs'], ['tests/unit/a.test.mjs']), [])
  } finally {
    if (prev === undefined) delete process.env.TEST_GATE_HYGIENE
    else process.env.TEST_GATE_HYGIENE = prev
  }
})

test('computeCouplingMetrics and runGate attach advisory couplingMetrics without altering verdict', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'core.mjs': 'export const core = () => 1\n',
    'tests/unit/t1.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { core } from '../../core.mjs'; test('t1', () => assert.equal(core(), 1))\n",
    'tests/unit/t2.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { core } from '../../core.mjs'; test('t2', () => assert.equal(core(), 1))\n",
    'tests/unit/t3.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { core } from '../../core.mjs'; test('t3', () => assert.equal(core(), 1))\n",
    'tests/unit/t4.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { core } from '../../core.mjs'; test('t4', () => assert.equal(core(), 1))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  const metrics = computeCouplingMetrics(root, {
    dirtyFiles: ['core.mjs', 'tests/unit/t1.test.mjs'],
    fileDeps: {
      'tests/unit/t1.test.mjs': ['tests/unit/t1.test.mjs', 'core.mjs'],
      'tests/unit/t2.test.mjs': ['tests/unit/t2.test.mjs', 'core.mjs'],
      'tests/unit/t3.test.mjs': ['tests/unit/t3.test.mjs', 'core.mjs'],
      'tests/unit/t4.test.mjs': ['tests/unit/t4.test.mjs', 'core.mjs'],
    },
    allTestFiles: ['tests/unit/t1.test.mjs', 'tests/unit/t2.test.mjs', 'tests/unit/t3.test.mjs', 'tests/unit/t4.test.mjs'],
  })
  assert.ok(metrics)
  assert.equal(metrics.sourceBlast[0].file, 'core.mjs')
  assert.equal(metrics.sourceBlast[0].blastRatio, 1)
  assert.equal(metrics.sourceBlast[0].high, true)
  assert.equal(metrics.testFanIn[0].file, 'tests/unit/t1.test.mjs')

  assert.equal(runGate(root, { prepare: true, session: SESSION }).decision, 'pass')
  fs.writeFileSync(path.join(root, 'core.mjs'), 'export const core = () => 1 // touch\n')
  markEdit(root, 'core.mjs')
  const res = runGate(root, { session: SESSION })
  assert.equal(res.decision, 'pass', JSON.stringify(res))
  assert.ok(res.couplingMetrics?.sourceBlast?.some(x => x.file === 'core.mjs'))
})

test('AGENTS.md and gate-guide SKILL.md document test decoupling and deduplication rules', () => {
  const agents = fs.readFileSync(path.resolve('AGENTS.md'), 'utf8')
  const guide = fs.readFileSync(path.resolve('e2e-suite/skills/gate-guide/SKILL.md'), 'utf8')
  assert.match(agents, /测试解耦与去重规范/)
  assert.match(agents, /TEST_GATE_HYGIENE=0/)
  assert.match(guide, /测试解耦与去重规范/)
  assert.match(guide, /redundancyWarnings/)
  assert.match(guide, /couplingMetrics/)
})
