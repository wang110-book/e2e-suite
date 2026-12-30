import crypto from 'node:crypto'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { runGate, markEdit, stateFor } from '../../e2e-suite/lib/gate-core.mjs'
import { runtimeKey } from '../../e2e-suite/lib/smart-schedule.mjs'
import { updateFileCache, computeTrackedConfigHash, discoverTestFiles, estimateParallelWallMs, loadFileCache, planFromFileCache } from '../../e2e-suite/lib/test-cache.mjs'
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

test('runtimeKey ignores Antigravity ephemeral PATH shims and IDE noise while keeping user env changes', t => {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  const keys = [
    'PATH', 'Path', 'ANTIGRAVITY_PLUGIN_SHIM_DIR', 'SESSIONNAME',
    'HINDSIGHT_API_LLM_MODEL', 'CLAUDE_SESSION_ID', 'CODEX_HOME', 'GEMINI_CLI_TEST',
    'E2E_CACHE_TEST_FLAG',
  ]
  const saved = Object.fromEntries(keys.map(k => [k, Object.hasOwn(process.env, k) ? process.env[k] : undefined]))
  t.after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    cleanup(root)
  })

  const basePath = process.env.PATH || process.env.Path || ''
  delete process.env.Path
  process.env.PATH = `${basePath}${path.delimiter}${path.join(root, 'plugin_cli_shims', 'agy-plugin-cli-111')}`
  process.env.ANTIGRAVITY_PLUGIN_SHIM_DIR = path.join(root, 'custom-shim-a')
  process.env.PATH += `${path.delimiter}${process.env.ANTIGRAVITY_PLUGIN_SHIM_DIR}`
  process.env.SESSIONNAME = 'Console'
  process.env.HINDSIGHT_API_LLM_MODEL = 'model-a'
  process.env.CLAUDE_SESSION_ID = 'claude-1'
  process.env.CODEX_HOME = 'C:/codex-a'
  process.env.GEMINI_CLI_TEST = 'g1'
  delete process.env.E2E_CACHE_TEST_FLAG
  const k1 = runtimeKey(root)

  // Mutate all ephemeral host/IDE vars and shim path + flip Path/PATH casing on Windows.
  if (process.platform === 'win32') {
    delete process.env.PATH
    process.env.Path = `${path.join(root, 'plugin_cli_shims', 'agy-plugin-cli-222')}${path.delimiter}${basePath}${path.delimiter}${path.join(root, 'custom-shim-b')}`
  } else {
    process.env.PATH = `${path.join(root, 'plugin_cli_shims', 'agy-plugin-cli-222')}${path.delimiter}${basePath}${path.delimiter}${path.join(root, 'custom-shim-b')}`
  }
  process.env.ANTIGRAVITY_PLUGIN_SHIM_DIR = path.join(root, 'custom-shim-b')
  process.env.SESSIONNAME = 'RDP-Tcp#0'
  process.env.HINDSIGHT_API_LLM_MODEL = 'model-b'
  process.env.CLAUDE_SESSION_ID = 'claude-2'
  process.env.CODEX_HOME = 'C:/codex-b'
  process.env.GEMINI_CLI_TEST = 'g2'
  const k2 = runtimeKey(root)
  assert.equal(k1, k2)

  // User/app env var change must still invalidate runtimeKey.
  process.env.E2E_CACHE_TEST_FLAG = 'user-override'
  const k3 = runtimeKey(root)
  assert.notEqual(k1, k3)
})

function setProjectSettings(root, patch) {
  const cur = settingsFor(root, null)
  changeSettings(root, null, { revision: cur.revision, operationId: crypto.randomUUID(), patch })
}

function markDirtyFile(root, file) {
  const st = stateFor(root)
  fs.mkdirSync(st.stateDir, { recursive: true })
  fs.appendFileSync(st.markerPath, file.replace(/\\/g, '/') + '\n')
}

test('Previous failure is automatically stale and prioritized first even with 25 dirty unrelated files', t => {
  const files = {
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'core.mjs': 'export const core = 1\n',
    'tests/fail.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { core } from '../core.mjs'; test('fail', () => assert.equal(core, 1))\n",
  }
  const dirtyList = []
  for (let i = 0; i < 25; i += 1) {
    const src = `mod${i}.mjs`
    const tst = `tests/mod${i}.test.mjs`
    files[src] = `export const v${i} = ${i}\n`
    files[tst] = `import test from 'node:test'; import assert from 'node:assert/strict'; import { v${i} } from '../${src}'; test('m${i}', () => assert.equal(v${i}, ${i}))\n`
    dirtyList.push(src)
  }
  const root = tmpProject(files)
  t.after(() => cleanup(root))
  commitFixture(root)

  const rt = runtimeKey(root)
  const cfg = computeTrackedConfigHash(root)
  const all = discoverTestFiles(root, 'node-test')
  const fileDeps = {}
  const fileDurations = {}
  const caseEvents = []
  for (const tf of all) {
    if (tf === 'tests/fail.test.mjs') {
      fileDeps[tf] = [tf, 'core.mjs']
      fileDurations[tf] = 4000
      caseEvents.push({ file: tf, name: 'fail', outcome: 'failing' })
    } else {
      const m = tf.match(/mod(\d+)\.test\.mjs$/)
      fileDeps[tf] = [tf, `mod${m[1]}.mjs`]
      fileDurations[tf] = 100
      caseEvents.push({ file: tf, name: `m${m[1]}`, outcome: 'passed' })
    }
  }
  updateFileCache(root, 'node-test', {
    runtimeFingerprint: rt,
    trackedConfigHash: cfg,
    fileDeps,
    fileDurations,
    executedFiles: all,
    caseEvents,
    allTestFiles: all,
  })

  // Dirty all 25 unrelated source files.
  for (let i = 0; i < 25; i += 1) {
    fs.writeFileSync(path.join(root, `mod${i}.mjs`), `export const v${i} = ${i} // dirty\n`)
  }
  const plan = planFromFileCache(root, 'node-test', {
    runtimeFingerprint: rt,
    trackedConfigHash: cfg,
    allTestFiles: all,
    budgetMs: 25_000,
    dirtyFiles: dirtyList,
  })
  assert.equal(plan.ready, true)
  assert.equal(plan.staleFiles[0], 'tests/fail.test.mjs')
  assert.equal(plan.staleReasons['tests/fail.test.mjs'], 'previous-failure')
  assert.equal(plan.budgetedFiles[0], 'tests/fail.test.mjs')
})

test('Environment variable and .env changes invalidate file cache', t => {
  const prevEnv = process.env.E2E_CACHE_TEST_FLAG
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = 1\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a', () => assert.equal(a, 1))\n",
  })
  t.after(() => {
    if (prevEnv === undefined) delete process.env.E2E_CACHE_TEST_FLAG
    else process.env.E2E_CACHE_TEST_FLAG = prevEnv
    cleanup(root)
  })
  commitFixture(root)

  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass')
  const cache = loadFileCache(root, 'node-test')
  const cfg = computeTrackedConfigHash(root)
  const all = discoverTestFiles(root, 'node-test')

  // Unchanged env -> fresh
  let plan = planFromFileCache(root, 'node-test', {
    runtimeFingerprint: runtimeKey(root),
    trackedConfigHash: cfg,
    allTestFiles: all,
  })
  assert.equal(plan.staleFiles.length, 0)

  // Process env var change -> runtime-changed
  process.env.E2E_CACHE_TEST_FLAG = 'changed-1'
  plan = planFromFileCache(root, 'node-test', {
    runtimeFingerprint: runtimeKey(root),
    trackedConfigHash: cfg,
    allTestFiles: all,
  })
  assert.equal(plan.runtimeChanged, true)
  assert.deepEqual(plan.staleFiles, ['tests/a.test.mjs'])
  assert.equal(plan.staleReasons['tests/a.test.mjs'], 'runtime-changed')

  // Restore env var, mutate .env file -> runtime-changed
  if (prevEnv === undefined) delete process.env.E2E_CACHE_TEST_FLAG
  else process.env.E2E_CACHE_TEST_FLAG = prevEnv
  fs.writeFileSync(path.join(root, '.env'), 'FOO=bar\n')
  plan = planFromFileCache(root, 'node-test', {
    runtimeFingerprint: runtimeKey(root),
    trackedConfigHash: cfg,
    allTestFiles: all,
  })
  assert.equal(plan.runtimeChanged, true)
  assert.deepEqual(plan.staleFiles, ['tests/a.test.mjs'])
  assert.equal(plan.staleReasons['tests/a.test.mjs'], 'runtime-changed')
  assert.equal(cache.files['tests/a.test.mjs'].outcome, 'passed')
})

test('planFromFileCache estimates parallel wall-clock time for node-test and serial time for unittest', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'tests/a.test.mjs': 'export const a = 1\n',
    'tests/b.test.mjs': 'export const b = 2\n',
    'tests/c.test.mjs': 'export const c = 3\n',
    'tests/d.test.mjs': 'export const d = 4\n',
    'tests/test_a.py': 'def test_a(): pass\n',
    'tests/test_b.py': 'def test_b(): pass\n',
  })
  t.after(() => cleanup(root))
  const rt = runtimeKey(root)
  const cfg = computeTrackedConfigHash(root)

  const nodeFiles = ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs', 'tests/d.test.mjs']
  updateFileCache(root, 'node-test', {
    runtimeFingerprint: rt,
    trackedConfigHash: cfg,
    executedFiles: nodeFiles,
    fileDeps: Object.fromEntries(nodeFiles.map(f => [f, [f]])),
    fileDurations: Object.fromEntries(nodeFiles.map(f => [f, 10_000])),
    caseEvents: nodeFiles.map(f => ({ file: f, name: 'ok', outcome: 'passed' })),
  })
  const nodePlan = planFromFileCache(root, 'node-test', {
    runtimeFingerprint: 'different-rt',
    trackedConfigHash: cfg,
    allTestFiles: nodeFiles,
    parallelism: 4,
    budgetMs: 15_000,
  })
  assert.equal(nodePlan.parallelism, 4)
  assert.equal(nodePlan.serialEstimatedMs, 40_000)
  assert.equal(nodePlan.estimatedMs, 10_000)
  assert.ok(nodePlan.estimatedMs < nodePlan.serialEstimatedMs)
  assert.equal(nodePlan.budgetedFiles.length, 4)

  const pyFiles = ['tests/test_a.py', 'tests/test_b.py']
  updateFileCache(root, 'unittest', {
    runtimeFingerprint: rt,
    trackedConfigHash: cfg,
    executedFiles: pyFiles,
    fileDeps: Object.fromEntries(pyFiles.map(f => [f, [f]])),
    fileDurations: { 'tests/test_a.py': 4_000, 'tests/test_b.py': 6_000 },
    caseEvents: pyFiles.map(f => ({ file: f, name: 'ok', outcome: 'passed' })),
  })
  const pyPlan = planFromFileCache(root, 'unittest', {
    runtimeFingerprint: 'different-rt',
    trackedConfigHash: cfg,
    allTestFiles: pyFiles,
  })
  assert.equal(pyPlan.parallelism, 1)
  assert.equal(pyPlan.serialEstimatedMs, 10_000)
  assert.equal(pyPlan.estimatedMs, 10_000)
})

test('truncatedFiles is Fail-Closed and virtual [eval1] paths are rejected', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = 1\n',
    'tests/a.test.mjs': "import test from 'node:test'; test('a', () => {})\n",
  })
  t.after(() => cleanup(root))
  const rt = runtimeKey(root)
  const cfg = computeTrackedConfigHash(root)

  // First cache a healthy passed entry with a virtual [eval1] dep mixed in (must be dropped).
  updateFileCache(root, 'node-test', {
    runtimeFingerprint: rt,
    trackedConfigHash: cfg,
    executedFiles: ['tests/a.test.mjs'],
    fileDeps: { 'tests/a.test.mjs': ['tests/a.test.mjs', 'a.mjs', '[eval1]'] },
    fileDurations: { 'tests/a.test.mjs': 50 },
    caseEvents: [{ file: 'tests/a.test.mjs', name: 'a', outcome: 'passed' }],
  })
  let cache = loadFileCache(root, 'node-test')
  assert.equal(cache.files['tests/a.test.mjs'].outcome, 'passed')
  assert.ok(!cache.files['tests/a.test.mjs'].deps.includes('[eval1]'))

  // Re-run with truncatedFiles -> must evict prior passed entry (Fail-Closed).
  updateFileCache(root, 'node-test', {
    runtimeFingerprint: rt,
    trackedConfigHash: cfg,
    executedFiles: ['tests/a.test.mjs'],
    fileDeps: { 'tests/a.test.mjs': ['tests/a.test.mjs', 'a.mjs'] },
    fileDurations: { 'tests/a.test.mjs': 50 },
    caseEvents: [{ file: 'tests/a.test.mjs', name: 'a', outcome: 'passed' }],
    truncatedFiles: ['tests/a.test.mjs'],
  })
  cache = loadFileCache(root, 'node-test')
  assert.equal(cache.files['tests/a.test.mjs'], undefined)
})
