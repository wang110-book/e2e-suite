import crypto from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { runGate, stateFor, detect } from '../../e2e-suite/lib/gate-core.mjs'
import {
  loadFileCache,
  updateFileCache,
  planFromFileCache,
  computeTrackedConfigHash,
  discoverTestFiles,
} from '../../e2e-suite/lib/test-cache.mjs'
import { appendRun, changeSettings, settingsFor } from '../../e2e-suite/lib/project-store.mjs'

function markEdit(root, file) {
  const st = stateFor(root)
  fs.mkdirSync(st.stateDir, { recursive: true })
  fs.appendFileSync(st.markerPath, file.replace(/\\/g, '/') + '\n')
}

function setProjectSettings(root, patch) {
  const cur = settingsFor(root, null)
  changeSettings(root, null, { revision: cur.revision, operationId: crypto.randomUUID(), patch })
}

test('Node runtime dep tracing captures direct import, subprocess script, non-JS read, tracked config, and skips unused edit', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ name: 'cache-fixture', scripts: { test: 'node --test' } }),
    'tools/gen.mjs': "console.log('generated-v1')\n",
    'data.json': JSON.stringify({ value: 42 }),
    'unused.mjs': 'export const unused = 1\n',
    'helper.mjs': 'export function greet() { return "hi-v1" }\n',
    'tests/sub.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { spawnSync } from 'node:child_process'",
      "import path from 'node:path'",
      "test('subprocess output', () => {",
      "  const r = spawnSync(process.execPath, [path.resolve('tools/gen.mjs')], { encoding: 'utf8' })",
      "  assert.equal(r.status, 0)",
      "  assert.match(r.stdout, /generated-v1/)",
      "})",
    ].join('\n'),
    'tests/data.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import fs from 'node:fs'",
      "test('reads json', () => {",
      "  const parsed = JSON.parse(fs.readFileSync('data.json', 'utf8'))",
      "  assert.equal(parsed.value, 42)",
      "})",
    ].join('\n'),
    'tests/helper.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { greet } from '../helper.mjs'",
      "test('greet', () => assert.equal(greet(), 'hi-v1'))",
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass')
  setProjectSettings(root, { gateMode: 'smart' })

  const cache = loadFileCache(root, 'node-test')
  assert.ok(cache.files['tests/sub.test.mjs'], 'sub.test.mjs must be cached')
  assert.ok(cache.files['tests/sub.test.mjs'].deps.includes('tools/gen.mjs'), `expected subprocess dep tools/gen.mjs in ${JSON.stringify(cache.files['tests/sub.test.mjs'].deps)}`)
  assert.ok(cache.files['tests/data.test.mjs'].deps.includes('data.json'), `expected non-JS dep data.json in ${JSON.stringify(cache.files['tests/data.test.mjs'].deps)}`)
  assert.ok(cache.files['tests/helper.test.mjs'].deps.includes('helper.mjs'), `expected JS dep helper.mjs in ${JSON.stringify(cache.files['tests/helper.test.mjs'].deps)}`)

  // 1) Editing unused.mjs invalidates 0 tests -> verified-unchanged without rerunning tests.
  fs.writeFileSync(path.join(root, 'unused.mjs'), 'export const unused = 2\n')
  markEdit(root, 'unused.mjs')
  const unusedRun = runGate(root)
  assert.equal(unusedRun.reason, 'verified-unchanged')
  assert.equal(unusedRun.scope, 'none')
  assert.equal(unusedRun.testResult, 'passed')

  // 2) Editing non-JS data.json marks ONLY tests/data.test.mjs stale.
  fs.writeFileSync(path.join(root, 'data.json'), JSON.stringify({ value: 99 }))
  let plan = planFromFileCache(root, 'node-test', {
    runtimeFingerprint: cache.runtimeFingerprint,
    trackedConfigHash: computeTrackedConfigHash(root),
    allTestFiles: discoverTestFiles(root, 'node-test'),
  })
  assert.deepEqual(plan.staleFiles, ['tests/data.test.mjs'])
  assert.equal(plan.staleReasons['tests/data.test.mjs'], 'dep-changed')
  fs.writeFileSync(path.join(root, 'data.json'), JSON.stringify({ value: 42 }))

  // 3) Editing subprocess script tools/gen.mjs marks ONLY tests/sub.test.mjs stale.
  fs.writeFileSync(path.join(root, 'tools/gen.mjs'), "console.log('generated-v2')\n")
  plan = planFromFileCache(root, 'node-test', {
    runtimeFingerprint: cache.runtimeFingerprint,
    trackedConfigHash: computeTrackedConfigHash(root),
    allTestFiles: discoverTestFiles(root, 'node-test'),
  })
  assert.deepEqual(plan.staleFiles, ['tests/sub.test.mjs'])
  assert.equal(plan.staleReasons['tests/sub.test.mjs'], 'dep-changed')
  fs.writeFileSync(path.join(root, 'tools/gen.mjs'), "console.log('generated-v1')\n")

  // 4) Editing tracked config package.json invalidates ALL tests.
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'cache-fixture-v2', scripts: { test: 'node --test' } }))
  plan = planFromFileCache(root, 'node-test', {
    runtimeFingerprint: cache.runtimeFingerprint,
    trackedConfigHash: computeTrackedConfigHash(root),
    allTestFiles: discoverTestFiles(root, 'node-test'),
  })
  assert.equal(plan.configChanged, true)
  assert.equal(plan.staleFiles.length, 3)
  assert.ok(plan.staleFiles.every(f => plan.staleReasons[f] === 'config-changed'))
})

test('Slow hub edit triggers file-cache-budgeted prioritizing unit tests within budget', t => {
  const prevSlow = process.env.E2E_SUITE_SLOW_SUITE_MS
  const prevBg = process.env.E2E_SUITE_STOP_BG_MS
  process.env.E2E_SUITE_SLOW_SUITE_MS = '50'
  process.env.E2E_SUITE_STOP_BG_MS = '5000'
  const files = {
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'hub.mjs': 'export function hub() { return 1 }\n',
  }
  for (let i = 0; i < 4; i += 1) {
    files[`tests/unit/u${i}.test.mjs`] = `import test from 'node:test'; import assert from 'node:assert/strict'; import { hub } from '../../hub.mjs'; test('u${i}', () => assert.equal(hub(), 1))\n`
  }
  for (let i = 0; i < 8; i += 1) {
    files[`tests/integration/e${i}.test.mjs`] = `import test from 'node:test'; import assert from 'node:assert/strict'; import { hub } from '../../hub.mjs'; test('e${i}', () => assert.equal(hub(), 1))\n`
  }
  const root = tmpProject(files)
  t.after(() => {
    if (prevSlow === undefined) delete process.env.E2E_SUITE_SLOW_SUITE_MS
    else process.env.E2E_SUITE_SLOW_SUITE_MS = prevSlow
    if (prevBg === undefined) delete process.env.E2E_SUITE_STOP_BG_MS
    else process.env.E2E_SUITE_STOP_BG_MS = prevBg
    cleanup(root)
  })
  commitFixture(root)

  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass')
  setProjectSettings(root, { gateMode: 'smart' })
  appendRun(root, null, {
    decision: 'pass', reason: 'green', testResult: 'passed',
    scope: 'full', trigger: 'stop', durationMs: 60_000, module: '.', runner: 'node-test',
  })

  // Seed realistic durations: unit tests fit inside the 5s parallel wall-clock budget,
  // while integration tests (6s each) genuinely exceed it regardless of CPU core count.
  const cache = loadFileCache(root, 'node-test')
  const fileDeps = {}
  const fileDurations = {}
  const caseEvents = []
  const all = discoverTestFiles(root, 'node-test')
  for (const tf of all) {
    fileDeps[tf] = [tf, 'hub.mjs']
    fileDurations[tf] = tf.includes('/unit/') ? 1000 : 6000
    const label = path.basename(tf, '.test.mjs')
    caseEvents.push({ file: tf, name: label, outcome: 'passed' })
  }
  updateFileCache(root, 'node-test', {
    runtimeFingerprint: cache.runtimeFingerprint,
    trackedConfigHash: cache.trackedConfigHash,
    fileDeps,
    fileDurations,
    executedFiles: all,
    caseEvents,
    allTestFiles: all,
  })

  // Modify hub.mjs -> invalidates all 12 tests, exceeding budget -> file-cache-budgeted picks unit tests first.
  fs.writeFileSync(path.join(root, 'hub.mjs'), 'export function hub() { return 1 } // v2\n')
  markEdit(root, 'hub.mjs')
  const res = runGate(root)
  assert.equal(res.decision, 'pass')
  assert.equal(res.scope, 'subset')
  assert.equal(res.schedule.reason, 'file-cache-budgeted')
  assert.ok(res.evidence.total <= 5, `expected budgeted subset <= 5, got ${res.evidence.total}`)
  assert.ok(res.verifiedTargets.every(f => f.includes('/unit/')), `expected unit tests first, got ${JSON.stringify(res.verifiedTargets)}`)
})

test('Python unittest runtime dep tracing captures sys.setprofile calls, builtins.open, and module constants', t => {
  const root = tmpProject({
    'consts.py': 'FACTOR = 10\n',
    'calc.py': 'from consts import FACTOR\ndef compute(x):\n    return x * FACTOR\n',
    'other.py': 'def nope():\n    return 0\n',
    'cfg.json': JSON.stringify({ tag: 'alpha' }),
    'tests/test_calc.py': [
      'import json',
      'import unittest',
      'import calc',
      'class TestCalc(unittest.TestCase):',
      '    def test_compute(self):',
      '        with open("cfg.json", "r", encoding="utf-8") as fp:',
      '            data = json.load(fp)',
      '        self.assertEqual(data["tag"], "alpha")',
      '        self.assertEqual(calc.compute(3), 30)',
    ].join('\n'),
    'tests/test_other.py': [
      'import unittest',
      'import other',
      'class TestOther(unittest.TestCase):',
      '    def test_nope(self):',
      '        self.assertEqual(other.nope(), 0)',
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  const detected = detect(root)
  if (!detected || detected.runner !== 'unittest') {
    t.skip('python unittest runtime unavailable')
    return
  }

  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass')

  const cache = loadFileCache(root, 'unittest')
  const calcDeps = cache.files['tests/test_calc.py']?.deps || []
  const otherDeps = cache.files['tests/test_other.py']?.deps || []
  assert.ok(calcDeps.includes('calc.py'), `expected calc.py in ${JSON.stringify(calcDeps)}`)
  assert.ok(calcDeps.includes('consts.py'), `expected consts.py in ${JSON.stringify(calcDeps)}`)
  assert.ok(calcDeps.includes('cfg.json'), `expected cfg.json in ${JSON.stringify(calcDeps)}`)
  assert.ok(!otherDeps.includes('calc.py'))
  assert.ok(!otherDeps.includes('cfg.json'))

  // Editing cfg.json invalidates ONLY tests/test_calc.py.
  fs.writeFileSync(path.join(root, 'cfg.json'), JSON.stringify({ tag: 'beta' }))
  const plan = planFromFileCache(root, 'unittest', {
    runtimeFingerprint: cache.runtimeFingerprint,
    trackedConfigHash: computeTrackedConfigHash(root),
    allTestFiles: discoverTestFiles(root, 'unittest'),
  })
  assert.deepEqual(plan.staleFiles, ['tests/test_calc.py'])
  assert.equal(plan.staleReasons['tests/test_calc.py'], 'dep-changed')
})

test('pytest runtime dep tracing warms file cache, skips unrelated edits, and selects only affected file', t => {
  const probe = spawnSync('python', ['-m', 'pytest', '--version'], { encoding: 'utf8', windowsHide: true })
  if (probe.status !== 0) {
    t.skip('pytest not installed')
    return
  }
  const root = tmpProject({
    'pytest.ini': '[pytest]\ntestpaths = tests\n',
    'consts.py': 'FACTOR = 3\n',
    'calc.py': 'from consts import FACTOR\ndef mul(x):\n    return x * FACTOR\n',
    'unused.py': 'UNUSED = 1\n',
    'cfg.json': JSON.stringify({ tag: 'alpha' }),
    'tests/test_calc.py': [
      'import json',
      'from pathlib import Path',
      'from calc import mul',
      'def test_mul():',
      '    assert mul(4) == 12',
      '    assert json.loads(Path("cfg.json").read_text(encoding="utf-8"))["tag"] == "alpha"',
      '',
    ].join('\n'),
    'tests/test_other.py': [
      'def test_other():',
      '    assert 2 + 2 == 4',
      '',
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  const planInfo = detect(root)
  assert.equal(planInfo.runner, 'pytest')

  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass', JSON.stringify(prep))

  const cache = loadFileCache(root, 'pytest')
  const calcDeps = cache.files['tests/test_calc.py']?.deps || []
  const otherDeps = cache.files['tests/test_other.py']?.deps || []
  assert.equal(cache.files['tests/test_calc.py']?.outcome, 'passed')
  assert.ok(calcDeps.includes('calc.py'), JSON.stringify(calcDeps))
  assert.ok(calcDeps.includes('consts.py'), JSON.stringify(calcDeps))
  assert.ok(calcDeps.includes('cfg.json'), JSON.stringify(calcDeps))
  assert.ok(!otherDeps.includes('calc.py'))

  // Unrelated edit -> verified-unchanged (zero tests rerun).
  fs.writeFileSync(path.join(root, 'unused.py'), 'UNUSED = 2\n')
  markEdit(root, 'unused.py')
  const skipRun = runGate(root, {})
  assert.equal(skipRun.decision, 'pass')
  assert.equal(skipRun.reason, 'verified-unchanged')

  // Editing cfg.json invalidates ONLY tests/test_calc.py.
  fs.writeFileSync(path.join(root, 'cfg.json'), JSON.stringify({ tag: 'beta' }))
  const cachePlan = planFromFileCache(root, 'pytest', {
    runtimeFingerprint: cache.runtimeFingerprint,
    trackedConfigHash: computeTrackedConfigHash(root),
    allTestFiles: discoverTestFiles(root, 'pytest'),
  })
  assert.deepEqual(cachePlan.staleFiles, ['tests/test_calc.py'])
  assert.equal(cachePlan.staleReasons['tests/test_calc.py'], 'dep-changed')
})
