import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { runGate, markEdit, stateFor } from '../../e2e-suite/lib/gate-core.mjs'
import { runtimeKey } from '../../e2e-suite/lib/smart-schedule.mjs'
import { updateFileCache, computeTrackedConfigHash, discoverTestFiles, estimateParallelWallMs } from '../../e2e-suite/lib/test-cache.mjs'
import { changeSettings, settingsFor, listRuns, runDetail, appendRun } from '../../e2e-suite/lib/project-store.mjs'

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

test('test-cache: LPT parallel makespan estimate is strictly more accurate than fluid bound', () => {
  // 3 jobs: 10s, 6s, 6s on 2 workers -> optimal LPT is [10] and [6, 6]=12s, not ceil(22/2)=11s.
  const est = estimateParallelWallMs(['a', 'b', 'c'], f => ({ a: 10_000, b: 6_000, c: 6_000 }[f]), 2)
  assert.equal(est, 12_000)
})

test('runtimeKey ignores shell/pager/editor/python noise and Windows key casing while keeping user env changes', () => {
  const root = tmpProject({ 'package.json': '{}' })
  const keys = [
    'GIT_PAGER', 'GIT_EDITOR', 'PAGER', 'EDITOR', 'PYTHONUTF8', 'ELECTRON_RUN_AS_NODE',
    'E2E_CUSTOM_USER_VAR', 'TEST_CASE_FLAG_XYZ', 'test_case_flag_xyz',
  ]
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]))
  try {
    process.env.GIT_PAGER = 'cat'
    process.env.GIT_EDITOR = 'true'
    process.env.PAGER = 'less'
    process.env.EDITOR = 'vi'
    process.env.PYTHONUTF8 = '1'
    process.env.ELECTRON_RUN_AS_NODE = '1'
    process.env.E2E_CUSTOM_USER_VAR = 'alpha'
    delete process.env.test_case_flag_xyz
    process.env.TEST_CASE_FLAG_XYZ = 'same-val'
    const k1 = runtimeKey(root)

    process.env.GIT_PAGER = 'more'
    process.env.GIT_EDITOR = 'code --wait'
    process.env.PAGER = 'bat'
    process.env.EDITOR = 'nano'
    process.env.PYTHONUTF8 = '0'
    process.env.ELECTRON_RUN_AS_NODE = '0'
    if (process.platform === 'win32') {
      delete process.env.TEST_CASE_FLAG_XYZ
      process.env.test_case_flag_xyz = 'same-val'
    }
    const k2 = runtimeKey(root)
    assert.equal(k1, k2)

    process.env.E2E_CUSTOM_USER_VAR = 'beta'
    const k3 = runtimeKey(root)
    assert.notEqual(k1, k3)
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    cleanup(root)
  }
})

test('withinBlastRadius allows 60% stale subset via file-cache-affected instead of full fallback', t => {
  const files = {
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'shared-config.txt': '1\n',
  }
  for (let i = 0; i < 5; i++) {
    files[`u${i}.mjs`] = `export const v${i} = () => ${i}\n`
    const readRule = i < 3
      ? "import fs from 'node:fs'; import path from 'node:path'; const rule = () => fs.readFileSync(path.resolve('shared-config.txt'),'utf8').trim(); "
      : ''
    const check = i < 3 ? "assert.equal(rule(), '1'); " : ''
    files[`tests/unit/u${i}.test.mjs`] =
      `import test from 'node:test'; import assert from 'node:assert/strict'; ${readRule}import { v${i} } from '../../u${i}.mjs'; test('u${i}', () => { ${check}assert.equal(v${i}(), ${i}) })\n`
  }
  const root = tmpProject(files)
  t.after(() => cleanup(root))
  commitFixture(root)

  const warm = runGate(root, { prepare: true, session: SESSION })
  assert.equal(warm.decision, 'pass', JSON.stringify(warm))

  // Edit runtime-read shared-config.txt -> 3/5 (60%) tests become stale (previously blocked by < 0.5 threshold)
  fs.writeFileSync(path.join(root, 'shared-config.txt'), '1\n')
  fs.writeFileSync(path.join(root, 'shared-config.txt'), '1')
  markEdit(root, 'shared-config.txt')

  const res = runGate(root, { session: SESSION })
  assert.equal(res.decision, 'pass', JSON.stringify(res))
  assert.equal(res.scope, 'subset')
  assert.equal(res.schedule?.reason, 'file-cache-affected')
  assert.equal(res.evidence?.total, 3)
})

test('assertion-review (unevaluated, full, passed) persists and reuses verifiedKey on unchanged workspace', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'math.mjs': 'export const add = (a, b) => a + b\n',
    'tests/unit/math.test.mjs':
      "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../../math.mjs'\ntest('adds', () => { assert.equal(add(1, 2), 3); assert.equal(add(2, 3), 5) })\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  assert.equal(runGate(root, { prepare: true, session: SESSION }).decision, 'pass')
  changeSettings(root, SESSION, {
    scope: 'project',
    revision: settingsFor(root, SESSION).revision,
    operationId: 'op-std-ar',
    patch: { gateMode: 'standard' },
  })

  // Weaken assertion so gate produces unevaluated / assertion-review / full / passed
  fs.writeFileSync(
    path.join(root, 'tests/unit/math.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../../math.mjs'\ntest('adds', () => { assert.equal(add(1, 2), 3) })\n",
  )
  const first = runGate(root, { session: SESSION })
  assert.equal(first.decision, 'unevaluated', JSON.stringify(first))
  assert.equal(first.reason, 'assertion-review')
  assert.equal(first.scope, 'full')
  assert.equal(first.testResult, 'passed')

  const detail = runDetail(root, first.runId)
  assert.ok(detail.verifiedKey, 'passed full assertion-review must persist verifiedKey')

  // Clear edit marker to simulate next turn with identical workspace
  try { fs.unlinkSync(stateFor(root).markerPath) } catch {}
  const second = runGate(root, { session: SESSION })
  assert.equal(second.reason, 'verified-unchanged', JSON.stringify(second))
  assert.equal(second.duplicate, true)
  assert.equal(second.testResult, 'passed')
  assert.equal(second.priorReason, 'assertion-review')
  assert.equal(second.reuseRunId, first.runId)
})

test('frozen-test preflight runs only the modified frozen file, detects red & green, and fast-blocks slow suites', t => {
  const sentinelPath = path.join(os.tmpdir(), `e2e-rev28-sentinel-${process.pid}-${Date.now()}.txt`)
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = 1\n',
    'b.mjs': 'export const b = 2\n',
    'tests/unit/a.test.mjs':
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../../a.mjs'; test('a-case', () => assert.equal(a, 1))\n",
    'tests/unit/b.test.mjs':
      `import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import { b } from '../../b.mjs'; test('b-case', () => { fs.writeFileSync(${JSON.stringify(sentinelPath)}, '1'); assert.equal(b, 2) })\n`,
  })
  t.after(() => { cleanup(root); try { fs.unlinkSync(sentinelPath) } catch {} })
  commitFixture(root)
  enableAdaptive(root)
  const prep = runGate(root, { prepare: true, session: SESSION })
  assert.equal(prep.decision, 'pass', JSON.stringify(prep))
  try { fs.unlinkSync(sentinelPath) } catch {}

  // 1. Green modification of frozen tests/unit/a.test.mjs -> runs ONLY a.test.mjs (b sentinel NOT created)
  fs.writeFileSync(
    path.join(root, 'tests/unit/a.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../../a.mjs'; test('a-case', () => assert.equal(a, 1))\n// comment\n",
  )
  const g1 = runGate(root, { session: SESSION })
  assert.equal(g1.decision, 'block', JSON.stringify(g1))
  assert.equal(g1.reason, 'frozen-test')
  assert.equal(g1.scope, 'subset')
  assert.equal(g1.testResult, 'passed')
  assert.equal(g1.schedule?.reason, 'frozen-test-preflight')
  assert.equal(fs.existsSync(sentinelPath), false, 'unrelated test file must NOT execute during frozen-test preflight')

  // Repeat with unchanged workspace -> reuses cached subset frozen-test result
  const g2 = runGate(root, { session: SESSION })
  assert.equal(g2.decision, 'block')
  assert.equal(g2.reason, 'frozen-test')
  assert.equal(g2.duplicate, true)
  assert.equal(g2.reused, true)
  assert.equal(g2.repeatOf, g1.runId)

  // 2. Red modification of frozen tests/unit/a.test.mjs -> still detects failure & sets needsFixFirst
  fs.writeFileSync(
    path.join(root, 'tests/unit/a.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../../a.mjs'; test('a-case', () => assert.equal(a, 999))\n",
  )
  const red = runGate(root, { session: SESSION })
  assert.equal(red.decision, 'block')
  assert.equal(red.reason, 'frozen-test')
  assert.equal(red.scope, 'subset')
  assert.equal(red.testResult, 'failed')
  assert.equal(red.nextAction?.askPrompt?.needsFixFirst, true)
  assert.equal(fs.existsSync(sentinelPath), false)

  // 3. Slow suite where frozen file cached duration exceeds bgThreshold -> instant fast-block (not-run, scope: none)
  appendRun(root, SESSION, {
    runner: 'node-test',
    decision: 'pass',
    reason: 'green',
    scope: 'full',
    testResult: 'passed',
    durationMs: 120_000,
    trigger: 'manual',
  })
  const all = discoverTestFiles(root, 'node-test')
  updateFileCache(root, 'node-test', {
    runtimeFingerprint: runtimeKey(root),
    trackedConfigHash: computeTrackedConfigHash(root),
    fileDeps: { 'tests/unit/a.test.mjs': ['tests/unit/a.test.mjs', 'a.mjs'] },
    fileDurations: { 'tests/unit/a.test.mjs': 60_000 },
    caseEvents: [{ name: 'a-case', file: 'tests/unit/a.test.mjs', outcome: 'passed', durationMs: 60_000 }],
    executedFiles: ['tests/unit/a.test.mjs'],
    allTestFiles: all,
  })
  const fast = runGate(root, { session: SESSION })
  assert.equal(fast.decision, 'block')
  assert.equal(fast.reason, 'frozen-test')
  assert.equal(fast.scope, 'none')
  assert.equal(fast.testResult, 'not-run')
  assert.equal(fast.protectedFile, 'tests/unit/a.test.mjs')
})
