import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { detect, runGate, stateFor, extractFailureTail } from '../../e2e-suite/lib/gate-core.mjs'
import { inspectDelivery } from '../../e2e-suite/lib/delivery.mjs'
import { isNewTestsOnly } from '../../e2e-suite/lib/smart-schedule.mjs'
import { getGitStatusSync } from '../../e2e-suite/lib/git-status-cache.mjs'
import { ensureAutoBaseline, prepareBaselineFromHead } from '../../e2e-suite/lib/auto-baseline.mjs'
import {
  findActiveRun,
  writeRunningProgress,
  clearRunningProgress,
  readRunningProgress,
  runningProgressPath,
  appendRun,
  listRuns,
  runDetail,
  protectionFor,
  settingsFor,
  changeSettings,
} from '../../e2e-suite/lib/project-store.mjs'

const PLUGIN = fileURLToPath(new URL('../../e2e-suite/', import.meta.url))
const CLI = path.join(PLUGIN, 'lib', 'gate-cli.mjs')
const AG_HOOK = path.join(PLUGIN, 'hooks', 'antigravity.mjs')
const SESSION = 'f4e50d70-90db-4d58-b76a-d30f2809106c'

function dispatchAntigravity(root, event, extra = {}, env = {}) {
  const params = {
    conversationId: SESSION,
    rootConversationId: SESSION,
    cwd: root,
    workspacePaths: [root],
    hookEventName: event,
    executionNum: 0,
    continuationActive: false,
    fullyIdle: true,
    terminationReason: 'NO_TOOL_CALL',
    ...extra,
  }
  const r = spawnSync(process.execPath, [AG_HOOK], {
    cwd: PLUGIN,
    encoding: 'utf8',
    input: JSON.stringify(params),
    windowsHide: true,
    env: { ...process.env, TEST_GATE_SKIP: '0', TEST_GATE_GIT_CHECK: '1', ...env },
  })
  assert.equal(r.status, 0, r.stderr)
  return { response: JSON.parse(r.stdout), stderr: r.stderr }
}

function makeUnittestFixture(t) {
  const root = tmpProject({
    'calc.py': 'def add(a, b):\n    return a + b\n',
    'other.py': 'def mul(a, b):\n    return a * b\n',
    'tests/helper_mod.py': 'BIAS = 0\n',
    'tests/test_calc.py': [
      'import unittest',
      'from helper_mod import BIAS',
      'import calc',
      '',
      'class CalcTest(unittest.TestCase):',
      '    def test_add(self):',
      '        self.assertEqual(calc.add(2, 3), 5 + BIAS)',
      '',
    ].join('\n'),
    'tests/test_other.py': [
      'import unittest',
      'import other',
      '',
      'class OtherTest(unittest.TestCase):',
      '    def test_mul(self):',
      '        self.assertEqual(other.mul(2, 3), 6)',
      '',
    ].join('\n'),
  })
  commitFixture(root)
  t.after(() => cleanup(root))
  return root
}

test('纯 Python unittest 项目：自动识别、基线采集、TIA 选测与真实回归拦截', t => {
  const root = makeUnittestFixture(t)
  const plan = detect(root)
  assert.equal(plan?.runner, 'unittest')
  assert.equal(typeof plan.select, 'function')

  // Clean prepare records every case with stable file::class::method id
  const prep = runGate(root, { prepare: true, session: SESSION, requirement: 'unittest baseline' })
  assert.equal(prep.decision, 'pass', JSON.stringify(prep))
  changeSettings(root, SESSION, {
    revision: settingsFor(root, SESSION).revision,
    operationId: 'unittest-std',
    patch: { gateMode: 'standard' },
  })
  assert.equal(prep.runner, 'unittest')
  const base = protectionFor(root)
  assert.ok(base, 'protection baseline should exist')
  assert.equal(base.runner, 'unittest')
  assert.equal(base.total, 2)
  assert.ok(base.cases.some(c => c.startsWith('tests/test_calc.py::CalcTest::test_add')))
  assert.ok(base.cases.some(c => c.startsWith('tests/test_other.py::OtherTest::test_mul')))

  // Modifying calc.py selects only tests/test_calc.py
  fs.writeFileSync(path.join(root, 'calc.py'), 'def add(a, b):\n    return a + b  # ok\n')
  const subset = runGate(root, { session: SESSION })
  assert.equal(subset.decision, 'pass')
  assert.equal(subset.reason, 'subset-green')
  assert.equal(subset.scope, 'subset')
  assert.deepEqual(runDetail(root, subset.runId).attempts?.[0]?.targets, ['tests/test_calc.py'])

  // Breaking calc.py triggers block (regression-after-green when baseline had 0 failures)
  fs.writeFileSync(path.join(root, 'calc.py'), 'def add(a, b):\n    return a - b\n')
  const reg = runGate(root, { session: SESSION })
  assert.equal(reg.decision, 'block')
  assert.equal(reg.reason, 'regression-after-green')
  assert.ok(reg.failing.some(n => n.includes('CalcTest::test_add')))
})

test('unrecognized-test-stack 与 no-test-stack 区分，且 !plan 仍返回 nsWarnings', t => {
  const empty = tmpProject({ 'README.md': '# empty\n', 'src/app.rb': 'puts 1\n' })
  t.after(() => cleanup(empty))
  fs.mkdirSync(stateFor(empty).stateDir, { recursive: true })
  const rEmpty = runGate(empty, { session: SESSION, force: true })
  assert.equal(rEmpty.reason, 'no-test-stack')

  const unrec = tmpProject({
    'src/helper.test.mjs': "import test from 'node:test'\ntest('x', () => {})\n",
    'notes.txt': 'x\n',
  })
  t.after(() => cleanup(unrec))
  fs.mkdirSync(stateFor(unrec).stateDir, { recursive: true })
  fs.writeFileSync(stateFor(unrec).markerPath, 'src/helper.test.mjs\n')
  const rUnrec = runGate(unrec, { session: SESSION })
  assert.equal(rUnrec.reason, 'unrecognized-test-stack')
  assert.equal(rUnrec.testResult, 'not-run')
  assert.ok(rUnrec.unrecognizedTests?.includes('src/helper.test.mjs'))
  assert.ok(rUnrec.nsWarnings?.some(w => w.code === 'test-outside-namespace' && w.file === 'src/helper.test.mjs'))
})

test('已通过但需人工确认的 block（frozen-test）在工作区未变化时复用缓存，纯问答 Stop 不循环重跑', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = 1\n',
    'tests/unit/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../../a.mjs'; test('a', () => assert.equal(a, 1))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  const prep = prepareBaselineFromHead(root, { session: SESSION, requirement: 'init' })
  assert.equal(prep.decision, 'pass')
  // Enable adaptive delivery mode (matches e2e-suite project config where frozen-test fires on Stop)
  changeSettings(root, SESSION, {
    scope: 'project',
    revision: settingsFor(root, SESSION).revision,
    operationId: 'op-adaptive-1',
    patch: { gateMode: 'smart' },
  })

  // Modify protected test file so gate returns block / frozen-test with testResult === 'passed'
  fs.writeFileSync(
    path.join(root, 'tests/unit/a.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../../a.mjs'; test('a', () => assert.equal(a, 1))\n// comment\n",
  )
  const first = runGate(root, { session: SESSION })
  assert.equal(first.decision, 'block')
  assert.equal(first.reason, 'frozen-test')
  assert.equal(first.testResult, 'passed')
  assert.equal(first.scope, 'full')
  const countAfterFirst = listRuns(root, { session: SESSION }).items.length

  // Remove edit marker to simulate a follow-up pure Q&A turn with the same dirty git tree
  try { fs.unlinkSync(stateFor(root).markerPath) } catch {}

  const t0 = Date.now()
  const second = runGate(root, { session: SESSION })
  const elapsed = Date.now() - t0
  assert.equal(second.decision, 'block')
  assert.equal(second.reason, 'frozen-test')
  assert.equal(second.testResult, 'passed')
  assert.equal(second.duplicate, true)
  assert.equal(second.reused, true)
  assert.equal(second.repeatOf, first.runId)
  assert.equal(second.attempts?.length ?? 0, 0, 'should not re-run tests')
  assert.ok(elapsed < 2000, `expected fast cache hit, got ${elapsed}ms`)
  assert.equal(listRuns(root, { session: SESSION }).items.length, countAfterFirst, 'should not spam runs_list')

  // Antigravity Stop hook on pure Q&A turn (no marker) immediately reuses cache across ephemeral hook env vars
  const hook = dispatchAntigravity(root, 'Stop')
  assert.equal(hook.response.decision, 'stop', 'pure Q&A turn must not loop on duplicate passed frozen-test')
  assert.match(hook.stderr, /frozen-test/)
})

test('互斥锁：同一项目已有活跃后台运行时返回 run-in-progress，Antigravity Stop 立即放行', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = 1\n',
    'tests/unit/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../../a.mjs'; test('a', () => assert.equal(a, 1))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1 // dirty\n')

  // Spawn a harmless dummy live process so pid liveness check passes from another PID
  const dummy = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 15000)'], { stdio: 'ignore', windowsHide: true })
  const owner = '11111111-2222-3333-4444-555555555555'
  t.after(() => {
    clearRunningProgress(root, owner)
    try { dummy.kill() } catch {}
  })

  // Write progress directly claiming dummy.pid owns a full run
  writeRunningProgress(root, { active: true, startedAt: new Date().toISOString(), runner: 'node-test', scope: 'full', cancellable: true }, owner)
  const pFile = runningProgressPath(root, owner)
  const doc = JSON.parse(fs.readFileSync(pFile, 'utf8'))
  doc.pid = dummy.pid
  fs.writeFileSync(pFile, JSON.stringify(doc))

  assert.equal(findActiveRun(root)?.owner, owner)
  const r = runGate(root, { session: SESSION })
  assert.equal(r.reason, 'run-in-progress')
  assert.equal(r.duplicate, true)

  const hook = dispatchAntigravity(root, 'Stop')
  assert.equal(hook.response.decision, 'stop')
})

test('重型全量测试移交原生后台卡（background-handoff）且 gate-cli --stream 可实时输出并被终止', async t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = 1\n',
    'tests/unit/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../../a.mjs'; test('slow-ok', async () => { await new Promise(r => setTimeout(r, 1500)); assert.equal(a, 1) })\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  // Seed a slow full-run history record so typicalFullDurationMs exceeds threshold
  for (let i = 0; i < 3; i++) {
    appendRun(root, SESSION, {
      runner: 'node-test',
      decision: 'pass',
      reason: 'green',
      scope: 'full',
      testResult: 'passed',
      module: '.',
      durationMs: 60_000,
      trigger: 'manual',
    })
  }

  // Modify shared config (package.json) to force a full run
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }))

  // Iterative uncommitted edit on heavy suite (shared config) defers full run instead of hijacking chat
  const deferred = runGate(root, { session: SESSION, allowBackgroundHandoff: true })
  assert.equal(deferred.reason, 'deferred-full-run')
  const deferredHook = dispatchAntigravity(root, 'Stop', {}, { E2E_SUITE_STOP_BG_MS: '1000' })
  assert.equal(deferredHook.response.decision, 'stop')
  assert.match(deferredHook.stderr, /暂缓自动全量/)

  // Explicit milestone / E2E_SUITE_AUTO_BG_FULL=1 triggers background-handoff onto native card
  const prevAutoBg = process.env.E2E_SUITE_AUTO_BG_FULL
  process.env.E2E_SUITE_AUTO_BG_FULL = '1'
  let res
  try {
    res = runGate(root, { session: SESSION, allowBackgroundHandoff: true })
  } finally {
    if (prevAutoBg === undefined) delete process.env.E2E_SUITE_AUTO_BG_FULL
    else process.env.E2E_SUITE_AUTO_BG_FULL = prevAutoBg
  }
  assert.equal(res.reason, 'background-handoff')
  assert.ok(res.handoff?.cliPath)

  const hook = dispatchAntigravity(root, 'Stop', {}, { E2E_SUITE_STOP_BG_MS: '1000', E2E_SUITE_AUTO_BG_FULL: '1' })
  assert.equal(hook.response.decision, 'continue')
  assert.match(hook.response.reason, /run_command/)
  assert.match(hook.response.reason, /--full --stream/)

  // Run gate-cli --full --stream and verify it streams header, completes cleanly, and clears progress
  const stream = await new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, 'run', root, '--full', '--stream'], {
      cwd: root,
      windowsHide: true,
      env: { ...process.env, E2E_SUITE_STOP_BG_MS: '0' },
    })
    let out = ''
    let err = ''
    child.stdout.on('data', d => { out += d.toString('utf8') })
    child.stderr.on('data', d => { err += d.toString('utf8') })
    child.on('close', code => resolve({ code, out, err }))
  })
  assert.equal(stream.code, 0, stream.err + stream.out)
  assert.match(stream.out, /后台全量测试已启动/)
  assert.match(stream.out, /后台测试已结束/)
  assert.equal(readRunningProgress(root), null)

  // Now verify SIGTERM cleanly kills a slow streaming run
  const slowRoot = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'tests/unit/hang.test.mjs': "import test from 'node:test'; test('hang', async () => { await new Promise(r => setTimeout(r, 30000)) })\n",
  })
  t.after(() => cleanup(slowRoot))
  const killer = spawn(process.execPath, [CLI, 'run', slowRoot, '--full', '--stream'], {
    cwd: slowRoot,
    windowsHide: true,
  })
  let killOut = ''
  killer.stdout.on('data', d => { killOut += d.toString('utf8') })
  await new Promise(resolve => setTimeout(resolve, 600))
  killer.kill('SIGTERM')
  const killCode = await new Promise(resolve => killer.on('close', c => resolve(c)))
  assert.notEqual(killCode, 0)
  assert.match(killOut, /后台全量测试已启动/)
})

test('background-card 全量通过后，即使宿主/Shell 环境变量不同且开启 adaptive，后续 Stop 直接命中 verified-unchanged', async t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = 1\n',
    'tests/unit/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../../a.mjs'; test('ok', () => assert.equal(a, 1))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const prep = prepareBaselineFromHead(root, { session: SESSION, requirement: 'init' })
  assert.equal(prep.decision, 'pass')
  changeSettings(root, SESSION, {
    scope: 'project',
    revision: settingsFor(root, SESSION).revision,
    operationId: 'op-adaptive-bg-1',
    patch: { gateMode: 'smart' },
  })
  // Dirty a source file + add an independent test so adaptive delivery passes green
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1 // dirty\n')
  fs.writeFileSync(
    path.join(root, 'tests/unit/a-extra.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../../a.mjs'; test('extra', () => assert.equal(a, 1))\n",
  )
  const stream = await new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, 'run', root, '--full', '--stream'], {
      cwd: root,
      windowsHide: true,
      env: { ...process.env, PSModulePath: 'C:\\Fake\\ShellA', E2E_SUITE_STOP_BG_MS: '0' },
    })
    let out = ''
    let err = ''
    child.stdout.on('data', d => { out += d.toString('utf8') })
    child.stderr.on('data', d => { err += d.toString('utf8') })
    child.on('close', code => resolve({ code, out, err }))
  })
  assert.ok(stream.code === 0 || stream.code === 3, stream.err + stream.out)
  const runsAfterBg = listRuns(root).items
  assert.equal(runsAfterBg[0].trigger, 'background-card')
  assert.equal(runsAfterBg[0].testResult, 'passed')
  // Next Stop hook from a different host shell env (and no edit marker) must NOT re-trigger background-handoff
  const hook = dispatchAntigravity(root, 'Stop', {}, { PSModulePath: 'C:\\Fake\\ShellB', E2E_SUITE_STOP_BG_MS: '1', ANTIGRAVITY_TRACE: 'abc' })
  assert.equal(hook.response.decision, 'stop')
  assert.equal(listRuns(root).items.length, runsAfterBg.length, 'should reuse verified-unchanged with zero re-run')
})

test('extractFailureTail：超过 20KB 的 TAP 输出中精准保留靠前的失败报错块', () => {
  const failingBlock = [
    '# Subtest: manifest hash check',
    'not ok 2 - manifest hash check',
    '  ---',
    '  duration_ms: 12.34',
    '  error: \'expected manifest hash abc, got def\'',
    '  failureType: \'testCodeFailure\'',
    '  ...',
  ].join('\n')
  const filler = Array.from({ length: 240 }, (_, i) =>
    `# Subtest: passing test number ${i + 3} with extra padding text\nok ${i + 3} - passing test number ${i + 3} with extra padding text\n  ---\n  duration_ms: 1.0\n  ...`
  ).join('\n')
  const fullTap = `TAP version 13\nok 1 - first ok\n${failingBlock}\n${filler}\n1..242\n# tests 242\n# pass 241\n# fail 1\n`
  assert.ok(fullTap.length > 20_000)

  const extracted = extractFailureTail(fullTap, ['manifest hash check'], 3000)
  assert.ok(extracted.length <= 3000, `expected <= 3000 chars, got ${extracted.length}`)
  assert.match(extracted, /expected manifest hash abc, got def/)
  assert.match(extracted, /# tests 242/)
})

test('rerun-failed 快路径：慢套件大改动仅 1 个测试文件失败时，只改数据文件优先快验失败文件，改共享代码则安全回退', t => {
  const files = {
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'manifest.json': JSON.stringify({ hash: 'good' }),
    'shared/util.mjs': 'export const factor = 1\n',
    'tests/unit/manifest-check.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import fs from 'node:fs'",
      "test('manifest check', () => {",
      "  const m = JSON.parse(fs.readFileSync('manifest.json', 'utf8'))",
      "  assert.equal(m.hash, 'good')",
      '})',
      '',
    ].join('\n'),
    'tests/unit/pass-a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; test('a', () => assert.equal(1, 1))\n",
    'tests/unit/pass-b.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; test('b', () => assert.equal(2, 2))\n",
  }
  for (let i = 0; i < 20; i++) files[`notes/note-${i}.txt`] = `init ${i}\n`
  const root = tmpProject(files)
  t.after(() => cleanup(root))
  commitFixture(root)

  const prep = prepareBaselineFromHead(root, { session: SESSION, requirement: 'init' })
  // Initial baseline fails on manifest-check, so reset and commit a green baseline first
  assert.equal(prep.decision, 'pass')
  // Create 21 dirty files (>20 triggers large-change) and seed a slow full-run duration
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(root, `notes/note-${i}.txt`), `dirty ${i}\n`)
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ hash: 'bad' }))
  for (let i = 0; i < 3; i++) {
    appendRun(root, SESSION, {
      runner: 'node-test',
      decision: 'pass',
      reason: 'green',
      scope: 'full',
      testResult: 'passed',
      module: '.',
      durationMs: 60_000,
      trigger: 'manual',
    })
  }

  // First full run fails on ONLY tests/unit/manifest-check.test.mjs
  const first = runGate(root, { session: SESSION, force: true, full: true })
  assert.equal(first.decision, 'block')
  assert.equal(first.testResult, 'failed')
  assert.match(first.tail || '', /manifest/)
  const firstDetail = runDetail(root, first.runId)
  assert.deepEqual(firstDetail.failingFiles, ['tests/unit/manifest-check.test.mjs'])
  assert.equal(firstDetail.verifiedKey, undefined, 'failed run must never persist verifiedKey')
  assert.ok(firstDetail.verifiedFiles && typeof firstDetail.verifiedFiles === 'object')

  // Fix ONLY manifest.json (data file) -> next auto Stop runs ONLY the failed test file (not background-handoff!)
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ hash: 'good' }))
  const fast = runGate(root, { session: SESSION, allowBackgroundHandoff: true })
  assert.equal(fast.decision, 'pass', JSON.stringify(fast))
  assert.equal(fast.reason, 'subset-green')
  assert.equal(fast.scope, 'subset')
  assert.equal(fast.schedule?.reason, 'file-cache-affected')
  assert.deepEqual(runDetail(root, fast.runId).attempts?.[0]?.targets, ['tests/unit/manifest-check.test.mjs'])

  // Now fail again and mutate tracked config (package.json) -> defers during iteration, hands off on milestone
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ hash: 'bad2' }))
  const fail2 = runGate(root, { session: SESSION, force: true, full: true })
  assert.equal(fail2.decision, 'block')
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'changed-cfg', scripts: { test: 'node --test' } }))
  const fallback = runGate(root, { session: SESSION, allowBackgroundHandoff: true })
  assert.equal(fallback.reason, 'deferred-full-run')
  const prevAutoBg = process.env.E2E_SUITE_AUTO_BG_FULL
  process.env.E2E_SUITE_AUTO_BG_FULL = '1'
  try {
    const milestone = runGate(root, { session: SESSION, allowBackgroundHandoff: true })
    assert.equal(milestone.reason, 'background-handoff')
  } finally {
    if (prevAutoBg === undefined) delete process.env.E2E_SUITE_AUTO_BG_FULL
    else process.env.E2E_SUITE_AUTO_BG_FULL = prevAutoBg
  }
})

test('smart-hub-smoke：慢套件改动被大量集成测试引用的核心模块时，优先快跑同名核心单测', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'lib/hub.mjs': 'export const hub = () => 1\n',
    'tests/unit/hub.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { hub } from '../../lib/hub.mjs'; test('hub', () => assert.equal(hub(), 1))\n",
    'tests/integration/a.test.mjs': "import test from 'node:test'; import { hub } from '../../lib/hub.mjs'; test('a', () => hub())\n",
    'tests/integration/b.test.mjs': "import test from 'node:test'; import { hub } from '../../lib/hub.mjs'; test('b', () => hub())\n",
    'tests/integration/c.test.mjs': "import test from 'node:test'; import { hub } from '../../lib/hub.mjs'; test('c', () => hub())\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const prep = prepareBaselineFromHead(root, { session: SESSION, requirement: 'init' })
  assert.equal(prep.decision, 'pass')
  for (let i = 0; i < 3; i++) {
    appendRun(root, SESSION, {
      runner: 'node-test', decision: 'pass', reason: 'green', scope: 'full',
      testResult: 'passed', module: '.', durationMs: 60_000, trigger: 'manual',
    })
  }
  fs.writeFileSync(path.join(root, 'lib/hub.mjs'), 'export const hub = () => 1 // edit\n')
  const r = runGate(root, { session: SESSION, allowBackgroundHandoff: true })
  assert.equal(r.decision, 'pass', JSON.stringify(r))
  assert.equal(r.reason, 'subset-green')
  assert.equal(r.scope, 'subset')
  assert.equal(r.schedule?.reason, 'file-cache-budgeted')
  assert.equal(runDetail(root, r.runId).attempts?.[0]?.targets?.[0], 'tests/unit/hub.test.mjs')
})

test('delivery：tests/harness 等共享辅助目录豁免 frozen-test，真实测试文件修改仍拦截', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'fee.mjs': 'export const fee = x => x * 2\n',
    'tests/harness/helper.mjs': 'export const helper = () => 1\n',
    'tests/old.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { fee } from '../fee.mjs'; test('old', () => assert.equal(fee(2), 4))\n",
  })
  t.after(() => cleanup(root))
  const head = commitFixture(root)
  const baseline = { runner: 'node-test', commit: head, failing: [], skipped: 0, cases: ['old'] }

  fs.writeFileSync(path.join(root, 'tests/harness/helper.mjs'), 'export const helper = () => 2\n')
  const harnessCheck = inspectDelivery(root, baseline, head)
  assert.notEqual(harnessCheck.issue, 'frozen-test')

  fs.writeFileSync(path.join(root, 'tests/old.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { fee } from '../fee.mjs'; test('old', () => assert.equal(fee(2), 4)) // edit\n")
  const realTestCheck = inspectDelivery(root, baseline, head)
  assert.equal(realTestCheck.issue, 'frozen-test')
  assert.equal(realTestCheck.file, 'tests/old.test.mjs')
})

test('isNewTestsOnly 支持 unittest：仅新增测试文件时只快跑新用例', t => {
  const root = tmpProject({
    'calc.py': 'def add(a, b):\n    return a + b\n',
    'tests/test_existing.py': [
      'import unittest',
      'from calc import add',
      'class ExistingTests(unittest.TestCase):',
      '    def test_add(self):',
      '        self.assertEqual(add(1, 2), 3)',
      '',
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  const prep = prepareBaselineFromHead(root, { session: SESSION, requirement: 'init' })
  assert.equal(prep.decision, 'pass', JSON.stringify(prep))

  fs.writeFileSync(path.join(root, 'tests/test_new_only.py'), [
    'import unittest',
    'from calc import add',
    'class NewOnlyTests(unittest.TestCase):',
    '    def test_zero(self):',
    '        self.assertEqual(add(0, 0), 0)',
    '',
  ].join('\n'))

  const snap = getGitStatusSync(root, { fresh: true, needPrefix: true })
  assert.deepEqual(
    isNewTestsOnly(root, ['tests/test_new_only.py'], snap, { runner: 'unittest' }, protectionFor(root)),
    ['tests/test_new_only.py'],
  )

  const r = runGate(root, { session: SESSION, allowBackgroundHandoff: true })
  assert.equal(r.decision, 'pass', JSON.stringify(r))
  assert.equal(r.reason, 'subset-green')
  assert.equal(r.scope, 'subset')
  assert.ok(['new-tests-only', 'affected'].includes(r.schedule?.reason), `unexpected schedule reason: ${r.schedule?.reason}`)
  assert.deepEqual(runDetail(root, r.runId).attempts?.[0]?.targets, ['tests/test_new_only.py'])
})
