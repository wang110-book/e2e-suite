import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { runGate, markEdit, stateFor } from '../../e2e-suite/lib/gate-core.mjs'
import { appendRun, listRuns, changeSettings, settingsFor } from '../../e2e-suite/lib/project-store.mjs'
import { isSafeNodeSubsetEntry, collectSmartNodeTargets, computeIncrementalDelta, workspaceFileHashes } from '../../e2e-suite/lib/smart-schedule.mjs'

const SAFE_WRAPPER = `
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const files = fs.readdirSync(path.join(root, 'tests')).filter(f => f.endsWith('.test.mjs')).sort().map(f => path.join(root, 'tests', f))
const res = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' })
process.exit(res.status ?? 1)
`

function setProjectSettings(root, patch) {
  const cur = settingsFor(root, null)
  changeSettings(root, null, { revision: cur.revision, operationId: 'cfg-' + Math.random().toString(36).slice(2), patch })
}

test('Pillar 1: verified-unchanged skips duplicate run on identical content and reruns on edit or force', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'calc.mjs': 'export function add(a, b) { return a + b }\n',
    'tests/calc.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from '../calc.mjs'; test('add', () => assert.equal(add(1, 2), 3))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  fs.writeFileSync(path.join(root, 'calc.mjs'), 'export function add(a, b) { return a + b } // v1\n')
  const first = runGate(root)
  assert.equal(first.decision, 'pass')
  assert.equal(first.reason, 'green')
  assert.equal(listRuns(root).items.length, 1)

  // Exact same dirty bytes, no new markEdit -> reused without adding a duplicate run record
  const reused = runGate(root)
  assert.equal(reused.decision, 'pass')
  assert.equal(reused.reason, 'verified-unchanged')
  assert.equal(reused.testResult, 'passed')
  assert.equal(reused.reuseRunId, first.runId)
  assert.equal(listRuns(root).items.length, 1)

  // Force run always executes
  const forced = runGate(root, { force: true })
  assert.equal(forced.decision, 'pass')
  assert.equal(forced.reason, 'green')
  assert.equal(listRuns(root).items.length, 2)

  // Changing 1 byte invalidates verifiedKey and reruns
  fs.writeFileSync(path.join(root, 'calc.mjs'), 'export function add(a, b) { return a + b } // v2\n')
  const rerun = runGate(root)
  assert.equal(rerun.decision, 'pass')
  assert.equal(rerun.reason, 'green')
  assert.equal(listRuns(root).items.length, 3)

  // Failing run is never cached as verified-unchanged
  fs.writeFileSync(path.join(root, 'calc.mjs'), 'export function add(a, b) { return 0 }\n')
  const fail1 = runGate(root)
  assert.equal(fail1.decision, 'block')
  const fail2 = runGate(root)
  assert.equal(fail2.decision, 'block')
  assert.notEqual(fail2.reason, 'verified-unchanged')
})

test('Pillar 2: adaptive mode with wrapper runs only newly added standalone test file and blocks if it fails', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node tools/run-tests.mjs' } }),
    'tools/run-tests.mjs': SAFE_WRAPPER,
    'a.mjs': 'export function a() { return 1 }\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a', () => assert.equal(a(), 1))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass')
  setProjectSettings(root, { gateMode: 'smart' })

  fs.writeFileSync(
    path.join(root, 'tests/standalone.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; test('solo', () => assert.equal(1 + 1, 2))\n",
  )
  const passRes = runGate(root)
  assert.equal(passRes.decision, 'pass')
  assert.equal(passRes.reason, 'subset-green')
  assert.equal(passRes.scope, 'subset')
  assert.equal(passRes.schedule.reason, 'new-tests-only')
  assert.equal(passRes.evidence.total, 1)

  // If the new standalone test itself fails, block immediately without running unrelated tests
  fs.writeFileSync(
    path.join(root, 'tests/standalone.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; test('solo', () => assert.equal(1, 2))\n",
  )
  const failRes = runGate(root)
  assert.equal(failRes.decision, 'block')
  assert.equal(failRes.schedule.reason, 'new-tests-only')
  assert.equal(failRes.evidence.total, 1)
})

test('Pillar 3: safe wrapper enables transitive TIA closure while unsafe wrapper or pretest falls back', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node tools/run-tests.mjs' } }),
    'tools/run-tests.mjs': SAFE_WRAPPER,
    'leaf.mjs': 'export function leaf() { return 1 }\n',
    'mid.mjs': "import { leaf } from './leaf.mjs'; export function mid() { return leaf() + 1 }\n",
    'other.mjs': 'export function other() { return 9 }\n',
    'tests/mid.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { mid } from '../mid.mjs'; test('mid', () => assert.equal(mid(), 2))\n",
    'tests/other.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { other } from '../other.mjs'; test('other', () => assert.equal(other(), 9))\n",
    'tests/extra.test.mjs': "import test from 'node:test'; test('extra', () => {})\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  assert.equal(isSafeNodeSubsetEntry(root), true)
  const transitive = collectSmartNodeTargets(root, ['leaf.mjs'], { mode: 'transitive', maxRatio: 0.6 })
  assert.deepEqual(transitive?.targets, ['tests/mid.test.mjs'])

  const first = runGate(root, { force: true })
  assert.equal(first.scope, 'full')
  assert.equal(first.reason, 'green')

  fs.writeFileSync(path.join(root, 'leaf.mjs'), 'export function leaf() { return 1 } // edit\n')
  const mapped = runGate(root)
  assert.equal(mapped.decision, 'pass')
  assert.equal(mapped.scope, 'subset')
  assert.equal(mapped.schedule.reason, 'affected')
  assert.equal(mapped.evidence.total, 1)

  // Unsafe wrapper with custom env must be rejected
  fs.writeFileSync(path.join(root, 'tools/run-tests.mjs'), SAFE_WRAPPER + '\n// process.env.FOO = "1"\n')
  assert.equal(isSafeNodeSubsetEntry(root), false)

  // pretest must be rejected even with bare node --test
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', pretest: 'echo hi' } }))
  assert.equal(isSafeNodeSubsetEntry(root), false)
})

test('Pillar 4A: slow suite runs direct tests in daily adaptive mode and escalates on commit/shared-config/strict', t => {
  const prevThreshold = process.env.E2E_SUITE_SLOW_SUITE_MS
  process.env.E2E_SUITE_SLOW_SUITE_MS = '50'
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node tools/run-tests.mjs' } }),
    'tools/run-tests.mjs': SAFE_WRAPPER,
    'alpha.mjs': "import { shared } from './shared-util.mjs'; export function alpha() { return shared() + 1 }\n",
    'beta.mjs': "import { shared } from './shared-util.mjs'; export function beta() { return shared() + 2 }\n",
    'gamma.mjs': 'export function gamma() { return 3 }\n',
    'shared-util.mjs': 'export function shared() { return 10 }\n',
    'tests/alpha.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { alpha } from '../alpha.mjs'; test('alpha', () => assert.equal(alpha(), 11))\n",
    'tests/beta.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { beta } from '../beta.mjs'; test('beta', () => assert.equal(beta(), 12))\n",
    'tests/gamma.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { gamma } from '../gamma.mjs'; test('gamma', () => assert.equal(gamma(), 3))\n",
    'tests/shared-util.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { shared } from '../shared-util.mjs'; test('shared', () => assert.equal(shared(), 10))\n",
  })
  t.after(() => {
    if (prevThreshold === undefined) delete process.env.E2E_SUITE_SLOW_SUITE_MS
    else process.env.E2E_SUITE_SLOW_SUITE_MS = prevThreshold
    cleanup(root)
  })
  commitFixture(root)

  // Include a dynamic import in beta so static transitive TIA returns null,
  // committed before baseline prepare so beta.test.mjs is actually verified on current beta.mjs bytes.
  fs.writeFileSync(path.join(root, 'beta.mjs'), "import { shared } from './shared-util.mjs'; export function beta() { return shared() + 2 }\nconst _u = () => import('./alpha.mjs')\n")
  commitFixture(root)

  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass')
  setProjectSettings(root, { gateMode: 'smart' })
  // Seed a slow full-run history sample so median >= 50ms
  appendRun(root, null, {
    decision: 'pass', reason: 'green', testResult: 'passed',
    scope: 'full', trigger: 'stop', durationMs: 5000, module: '.', runner: 'node-test',
  })

  // Modify ONLY alpha.mjs -> file-cache knows only tests/alpha.test.mjs is stale.
  fs.writeFileSync(path.join(root, 'alpha.mjs'), "import { shared } from './shared-util.mjs'; export function alpha() { return shared() + 1 } // daily\n")
  markEdit(root, 'alpha.mjs')

  const daily = runGate(root)
  assert.equal(daily.decision, 'pass')
  assert.equal(daily.scope, 'subset')
  assert.ok(['smart-slow-suite', 'file-cache-affected'].includes(daily.schedule.reason), `unexpected reason: ${daily.schedule.reason}`)
  assert.equal(daily.evidence.total, 1)
  assert.ok(fs.existsSync(stateFor(root).obligationPath), 'obligation must remain until full commit/delivery verification')

  // Committing a fresh safe 1/4-blast-radius edit in smart mode runs smart-milestone-closure (100% stale closure)
  fs.writeFileSync(path.join(root, 'alpha.mjs'), "import { shared } from './shared-util.mjs'; export function alpha() { return shared() + 1 } // commit\n")
  markEdit(root, 'alpha.mjs')
  commitFixture(root)
  const afterCommit = runGate(root)
  assert.equal(afterCommit.scope, 'subset')
  assert.equal(afterCommit.testResult, 'passed')
  assert.equal(afterCommit.schedule.reason, 'smart-milestone-closure')
  assert.equal(afterCommit.evidence.total, 1)

  // Editing and committing shared-util.mjs (4/4 = 100% >= 70% red line) escalates to full
  fs.writeFileSync(path.join(root, 'shared-util.mjs'), 'export function shared() { return 10 } // shared\n')
  markEdit(root, 'shared-util.mjs')
  commitFixture(root)
  const afterSharedCommit = runGate(root)
  assert.equal(afterSharedCommit.scope, 'full')
  assert.equal(afterSharedCommit.testResult, 'passed')

  // Strict profile escalates to full
  fs.writeFileSync(path.join(root, 'alpha.mjs'), "import { shared } from './shared-util.mjs'; export function alpha() { return shared() + 1 } // strict\n")
  setProjectSettings(root, { gateMode: 'strict' })
  const strictRes = runGate(root, {})
  assert.equal(strictRes.scope, 'full')
})

test('Pillar 4B: fast-fail catches failing direct test in 1 attempt before running slow full suite', t => {
  const prevThreshold = process.env.E2E_SUITE_SLOW_SUITE_MS
  process.env.E2E_SUITE_SLOW_SUITE_MS = '50'
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node tools/run-tests.mjs' } }),
    'tools/run-tests.mjs': SAFE_WRAPPER,
    'alpha.mjs': 'export function alpha() { return 1 }\n',
    'beta.mjs': 'export function beta() { return 2 }\n',
    'gamma.mjs': 'export function gamma() { return 3 }\n',
    'delta.mjs': 'export function delta() { return 4 }\n',
    'tests/alpha.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { alpha } from '../alpha.mjs'; test('alpha', () => assert.equal(alpha(), 1))\n",
    'tests/beta.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { beta } from '../beta.mjs'; test('beta', () => assert.equal(beta(), 2))\n",
    'tests/gamma.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { gamma } from '../gamma.mjs'; test('gamma', () => assert.equal(gamma(), 3))\n",
    'tests/delta.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { delta } from '../delta.mjs'; test('delta', () => assert.equal(delta(), 4))\n",
  })
  t.after(() => {
    if (prevThreshold === undefined) delete process.env.E2E_SUITE_SLOW_SUITE_MS
    else process.env.E2E_SUITE_SLOW_SUITE_MS = prevThreshold
    cleanup(root)
  })
  commitFixture(root)

  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass')
  setProjectSettings(root, { gateMode: 'smart' })
  appendRun(root, null, {
    decision: 'pass', reason: 'green', testResult: 'passed',
    scope: 'full', trigger: 'stop', durationMs: 5000, module: '.', runner: 'node-test',
  })

  // Break alpha and also touch beta/gamma so >= 70% blast radius triggers full escalation on commit -> fast-fail intercepts in 1 attempt
  fs.writeFileSync(path.join(root, 'alpha.mjs'), 'export function alpha() { return 999 }\n')
  fs.writeFileSync(path.join(root, 'beta.mjs'), 'export function beta() { return 2 } // touch\n')
  fs.writeFileSync(path.join(root, 'gamma.mjs'), 'export function gamma() { return 3 } // touch\n')
  markEdit(root, 'alpha.mjs')
  markEdit(root, 'beta.mjs')
  markEdit(root, 'gamma.mjs')
  commitFixture(root)

  const res = runGate(root)
  assert.equal(res.decision, 'block')
  assert.equal(res.schedule.reason, 'fast-fail')
  assert.equal(res.schedule.fastFail, true)
  assert.equal(res.scope, 'subset')
  assert.equal(res.evidence.total, 3)
  const saved = listRuns(root, { limit: 1 }).items[0]
  assert.equal(saved.decision, 'block')
})

test('Defects A+B: sensitive-change full pass clears marker/obligation, caches honest unevaluated verified-unchanged, and rejects non-reusable issues', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'auth.mjs': 'export function check() { return true }\n',
    'tests/auth.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { check } from '../auth.mjs'; test('check', () => assert.equal(check(), true))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass')
  setProjectSettings(root, { gateMode: 'smart' })

  // Sensitive edit: full suite passes, adaptive delivery escalates to unevaluated/sensitive-change.
  fs.writeFileSync(path.join(root, 'auth.mjs'), 'export function check() { return true } // v1\n')
  markEdit(root, 'auth.mjs')
  const st = stateFor(root)
  assert.equal(fs.existsSync(st.markerPath), true)
  assert.equal(fs.existsSync(st.obligationPath), true)

  const first = runGate(root)
  assert.equal(first.decision, 'unevaluated')
  assert.equal(first.reason, 'sensitive-change')
  assert.equal(first.testResult, 'passed')
  assert.equal(first.scope, 'full')
  assert.equal(fs.existsSync(st.markerPath), false, 'marker must be cleared after full passed run')
  assert.equal(fs.existsSync(st.obligationPath), false, 'obligation must be cleared after full passed run')
  const countAfterFirst = listRuns(root).items.length

  // Next idle turn on exact same content skips full run honestly (decision stays unevaluated, duplicate=true, testResult=passed).
  const reused = runGate(root)
  assert.equal(reused.decision, 'unevaluated')
  assert.equal(reused.reason, 'verified-unchanged')
  assert.equal(reused.duplicate, true)
  assert.equal(reused.testResult, 'passed')
  assert.equal(reused.reuseRunId, first.runId)
  assert.equal(listRuns(root).items.length, countAfterFirst)

  // Changing 1 byte forces a real rerun.
  fs.writeFileSync(path.join(root, 'auth.mjs'), 'export function check() { return true } // v2\n')
  const rerun = runGate(root)
  assert.equal(rerun.reason, 'sensitive-change')
  assert.equal(listRuns(root).items.length, countAfterFirst + 1)

  // Frozen-test must NEVER clear marker/obligation or be reused as verified-unchanged.
  fs.writeFileSync(path.join(root, 'tests/auth.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { check } from '../auth.mjs'; test('check', () => assert.equal(check(), true)) // tamper\n")
  markEdit(root, 'tests/auth.test.mjs')
  const frozen1 = runGate(root)
  assert.equal(frozen1.decision, 'block')
  assert.equal(frozen1.reason, 'frozen-test')
  assert.equal(fs.existsSync(st.markerPath), true)
  assert.equal(fs.existsSync(st.obligationPath), true)
  const frozen2 = runGate(root)
  assert.equal(frozen2.decision, 'block')
  assert.notEqual(frozen2.reason, 'verified-unchanged')
})

test('Defects A: committed edit full pass clears obligation so next stop returns clean-turn (no no-current-delta loop)', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'fee.mjs': 'export function fee(x) { return x * 2 }\n',
    'tests/fee.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { fee } from '../fee.mjs'; test('fee', () => assert.equal(fee(2), 4))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  runGate(root, { prepare: true })
  setProjectSettings(root, { gateMode: 'smart' })

  fs.writeFileSync(path.join(root, 'fee.mjs'), 'export function fee(x) { return x * 2 } // committed\n')
  markEdit(root, 'fee.mjs')
  commitFixture(root)

  const st = stateFor(root)
  const afterCommit = runGate(root)
  assert.equal(afterCommit.scope, 'full')
  assert.equal(afterCommit.testResult, 'passed')
  assert.equal(fs.existsSync(st.obligationPath), false, 'obligation must be cleared once committed edit full-passes')
  assert.equal(fs.existsSync(st.markerPath), false)

  const nextStop = runGate(root)
  assert.equal(nextStop.decision, 'pass')
  assert.equal(nextStop.reason, 'clean-turn')
  assert.equal(nextStop.scope, 'none')
})

test('Defect C: incrementalDelta scopes follow-up edit to only changed file and falls back when a prior file reverts', t => {
  const prevThreshold = process.env.E2E_SUITE_SLOW_SUITE_MS
  process.env.E2E_SUITE_SLOW_SUITE_MS = '50'
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node tools/run-tests.mjs' } }),
    'tools/run-tests.mjs': SAFE_WRAPPER,
    'hub.mjs': 'export function hub() { return 1 }\n',
    'leaf.mjs': 'export function leaf() { return 2 }\n',
    'other1.mjs': 'export function o1() { return 3 }\n',
    'other2.mjs': 'export function o2() { return 4 }\n',
    'tests/hub.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { hub } from '../hub.mjs'; test('hub', () => assert.equal(hub(), 1))\n",
    'tests/leaf.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { leaf } from '../leaf.mjs'; test('leaf', () => assert.equal(leaf(), 2))\n",
    'tests/other1.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { o1 } from '../other1.mjs'; test('o1', () => assert.equal(o1(), 3))\n",
    'tests/other2.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { o2 } from '../other2.mjs'; test('o2', () => assert.equal(o2(), 4))\n",
  })
  t.after(() => {
    if (prevThreshold === undefined) delete process.env.E2E_SUITE_SLOW_SUITE_MS
    else process.env.E2E_SUITE_SLOW_SUITE_MS = prevThreshold
    cleanup(root)
  })
  const head = commitFixture(root)

  runGate(root, { prepare: true })
  setProjectSettings(root, { gateMode: 'smart' })
  appendRun(root, null, {
    decision: 'pass', reason: 'green', testResult: 'passed',
    scope: 'full', trigger: 'stop', durationMs: 5000, module: '.', runner: 'node-test',
  })

  // Round 1: touch hub + leaf + other1 (3/4 = 75% >= 70% blast radius -> full pass, stores verifiedFiles).
  fs.writeFileSync(path.join(root, 'hub.mjs'), 'export function hub() { return 1 } // r1\n')
  fs.writeFileSync(path.join(root, 'leaf.mjs'), 'export function leaf() { return 2 } // r1\n')
  fs.writeFileSync(path.join(root, 'other1.mjs'), 'export function o1() { return 3 } // r1\n')
  markEdit(root, 'hub.mjs')
  markEdit(root, 'leaf.mjs')
  markEdit(root, 'other1.mjs')
  const r1 = runGate(root)
  assert.equal(r1.scope, 'full')
  assert.equal(r1.testResult, 'passed')

  // Round 2: tweak ONLY leaf.mjs while hub.mjs remains unchanged -> incrementalDelta narrows to tests/leaf.test.mjs!
  fs.writeFileSync(path.join(root, 'leaf.mjs'), 'export function leaf() { return 2 } // r2\n')
  markEdit(root, 'leaf.mjs')
  const r2 = runGate(root)
  assert.equal(r2.decision, 'pass')
  assert.equal(r2.scope, 'subset')
  assert.equal(r2.schedule.reason, 'smart-slow-suite')
  assert.equal(r2.evidence.total, 1)

  // Conservative fallback: if a previously verified dirty file disappears (reverted), computeIncrementalDelta returns null.
  const onlyLeafHashes = workspaceFileHashes(root, ['leaf.mjs'])
  const deltaAfterRevert = computeIncrementalDelta(['leaf.mjs'], onlyLeafHashes, {
    scope: 'full', testResult: 'passed', decision: 'unevaluated', reason: 'complex-scope',
    commit: head, module: '.', runner: 'node-test', protection: null,
    verifiedFiles: { 'hub.mjs': 'aaa', 'leaf.mjs': 'bbb' },
  }, { commit: head, moduleRel: '.', runner: 'node-test', protection: null })
  assert.equal(deltaAfterRevert, null)
})

test('Defect D: direct target matching maps referenced non-JS assets and returns null for unreferenced files', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node tools/run-tests.mjs' } }),
    'tools/run-tests.mjs': SAFE_WRAPPER,
    'view.html': '<div>hello</div>\n',
    'unknown.dat': 'opaque\n',
    'tests/view.test.mjs': "import test from 'node:test'; import fs from 'node:fs'; import assert from 'node:assert/strict'; test('view', () => assert.match(fs.readFileSync('view.html', 'utf8'), /hello/))\n",
    'tests/a.test.mjs': "import test from 'node:test'; test('a', () => {})\n",
    'tests/b.test.mjs': "import test from 'node:test'; test('b', () => {})\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  const hit = collectSmartNodeTargets(root, ['view.html'], { mode: 'direct', maxRatio: 0.5, requireAllCovered: true })
  assert.deepEqual(hit?.targets, ['tests/view.test.mjs'])

  const miss = collectSmartNodeTargets(root, ['unknown.dat'], { mode: 'direct', maxRatio: 0.5, requireAllCovered: true })
  assert.equal(miss, null)
})

test('Superset snapshot match avoids second full run after pending-edit.json clears, but rejects reverted files', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'old.mjs': 'export function oldFn() { return 1 }\n',
    'auth.mjs': 'export function check() { return true }\n',
    'tests/old.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { oldFn } from '../old.mjs'; test('old', () => assert.equal(oldFn(), 1))\n",
    'tests/auth.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { check } from '../auth.mjs'; test('check', () => assert.equal(check(), true))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  runGate(root, { prepare: true })
  setProjectSettings(root, { gateMode: 'smart' })

  // Commit old.mjs while pending-edit.json still tracks it, then leave auth.mjs uncommitted.
  fs.writeFileSync(path.join(root, 'old.mjs'), 'export function oldFn() { return 1 } // committed\n')
  markEdit(root, 'old.mjs')
  commitFixture(root)
  fs.writeFileSync(path.join(root, 'auth.mjs'), 'export function check() { return true } // uncommitted\n')
  markEdit(root, 'auth.mjs')

  const st = stateFor(root)
  const r1 = runGate(root)
  assert.equal(r1.scope, 'full')
  assert.equal(r1.testResult, 'passed')
  assert.equal(fs.existsSync(st.obligationPath), false)
  assert.equal(fs.existsSync(st.markerPath), false)
  const countAfter1 = listRuns(root).items.length

  // Next turn sees ONLY auth.mjs (1 file < 2 files in r1), but old.mjs bytes on disk are identical -> MUST reuse!
  const r2 = runGate(root)
  assert.equal(r2.reason, 'verified-unchanged')
  assert.equal(r2.duplicate, true)
  assert.equal(r2.testResult, 'passed')
  assert.equal(r2.reuseRunId, r1.runId)
  assert.equal(listRuns(root).items.length, countAfter1)

  // If old.mjs bytes change on disk, superset match must reject reuse and rerun!
  fs.writeFileSync(path.join(root, 'old.mjs'), 'export function oldFn() { return 1 } // changed\n')
  const r3 = runGate(root)
  assert.notEqual(r3.reason, 'verified-unchanged')
  assert.equal(listRuns(root).items.length, countAfter1 + 1)
})
