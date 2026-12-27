import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { configureGateModel, gateModelConfig } from '../../e2e-suite/lib/gate-model.mjs'
import { appendRun, readRunEvidence, listRuns, changeSettings, settingsFor, runDetail } from '../../e2e-suite/lib/project-store.mjs'
import { persistRunEvidence, suggestRunReview } from '../../e2e-suite/lib/qa-assistant.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'

function makeFetch(verdict = 'false-block', note = '仅新增独立测试且受保护用例未删改') {
  const calls = []
  const fetchImpl = async (_, init) => {
    const body = JSON.parse(init.body)
    calls.push({ system: body.messages[0].content, user: body.messages.at(-1).content })
    return {
      ok: true,
      status: 200,
      body: null,
      text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ verdict, note }) } }] }),
    }
  }
  return { calls, fetchImpl }
}

test('frozen-test run persists protected-diff, snippet, and gate-diagnostics across later commits', async t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test', 'test:pytest': 'node --test tests/integration/pytest.mjs' } }),
    'tests/integration/pytest.mjs': "import test from 'node:test'\ntest('orig', () => {})\n",
  })
  t.after(() => cleanup(root))
  const baseCommit = commitFixture(root)

  // Default allowReviewDiff / allowReviewTests are true so opting into diff-and-errors immediately supplies evidence
  configureGateModel(root, {
    enabled: true, baseUrl: 'https://example.invalid/v1', model: 'fixture',
    apiKey: 'sk-fixture-123456', dataScope: 'diff-and-errors',
  })
  const cfg = gateModelConfig(root)
  assert.equal(cfg.allowReviewDiff, true)
  assert.equal(cfg.allowReviewTests, true)

  fs.writeFileSync(
    path.join(root, 'tests/integration/pytest.mjs'),
    "import test from 'node:test'\ntest('orig', () => {})\ntest('new regression', () => {})\n",
  )
  const runCommit = commitFixture(root)

  const run = appendRun(root, 's1', {
    decision: 'block', reason: 'frozen-test', testResult: 'unknown',
    scope: 'full', trigger: 'stop', durationMs: 5000, module: '.',
    commit: runCommit, protectedFile: 'tests/integration/pytest.mjs',
    protection: { commit: baseCommit, total: 384, failing: [] },
    evidence: { total: 410, skipped: 0, missing: [] },
    changedFiles: ['tests/integration/pytest.mjs'],
    failing: [],
    messages: ['受保护测试发生变化（tests/integration/pytest.mjs），请恢复该原测试并在独立文件补测。'],
    nsWarnings: [{ file: 'tests/integration/pytest.mjs', code: 'test-will-not-be-discovered', msg: 'tests/ 树内命名不匹配' }],
    attempts: [{ stage: 'test', status: 0, timing: { elapsedMs: 4900 }, problem: 'tests-not-discovered' }],
  })
  assert.equal(persistRunEvidence(root, root, run), true)
  const saved = readRunEvidence(root, run.id)
  assert.ok(saved?.protectedDiff?.includes('new regression'))
  assert.ok(saved?.gateDiagnostics?.includes('test:pytest'))
  assert.ok(saved?.gateDiagnostics?.includes(baseCommit.slice(0, 8)))

  // Simulate another commit moving HEAD forward; persisted evidence must remain intact
  fs.writeFileSync(path.join(root, 'tests/integration/pytest.mjs'), "import test from 'node:test'\ntest('later', () => {})\n")
  commitFixture(root)

  const { calls, fetchImpl } = makeFetch()
  const res = await suggestRunReview(root, run.id, { fetchImpl })
  assert.equal(res.ok, true)
  assert.equal(res.verdict, 'false-block')
  assert.ok(res.evidenceUsed.includes('protected-diff'))
  assert.ok(res.evidenceUsed.includes('test-snippet'))
  assert.ok(res.evidenceUsed.includes('gate-diagnostics'))
  assert.match(calls[0].system, /frozen-test/)
  assert.match(calls[0].system, /仅新增独立用例/)
  assert.match(calls[0].user, /\+test\('new regression'/)
  assert.doesNotMatch(calls[0].user, /test\('later'/)
  assert.match(calls[0].user, /test:pytest/)
  assert.equal((calls[0].user.match(/判定：/g) || []).length, 1, 'prompt must not duplicate 判定 line')
})

test('legacy pre-upgrade frozen-test run without sidecar reconstructs baseline-to-HEAD diff and diagnostics', async t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test', 'test:pytest': 'node --test tests/integration/pytest.mjs' } }),
    'tests/integration/pytest.mjs': "import test from 'node:test'\ntest('orig', () => {})\n",
  })
  t.after(() => cleanup(root))
  const baseCommit = commitFixture(root)
  configureGateModel(root, {
    enabled: true, baseUrl: 'https://example.invalid/v1', model: 'fixture',
    apiKey: 'sk-fixture-123456', dataScope: 'diff-and-errors',
  })

  fs.writeFileSync(
    path.join(root, 'tests/integration/pytest.mjs'),
    "import test from 'node:test'\ntest('orig', () => {})\ntest('added case', () => {})\n",
  )
  const headCommit = commitFixture(root)

  // No persistRunEvidence() call — simulates a pre-upgrade historical run record
  const legacy = appendRun(root, 's1', {
    decision: 'block', reason: 'frozen-test', testResult: 'unknown',
    scope: 'full', trigger: 'stop', durationMs: 4200, module: '.',
    commit: headCommit,
    protection: { commit: baseCommit, total: 10, failing: [] },
    evidence: { total: 11, skipped: 0, missing: [] },
    changedFiles: ['tests/integration/pytest.mjs'],
    failing: [],
    nextAction: { action: 'restore-protected-test', file: 'tests/integration/pytest.mjs' },
    nsWarnings: [{ file: 'tests/integration/pytest.mjs', code: 'test-will-not-be-discovered', msg: '未发现' }],
  })
  assert.equal(readRunEvidence(root, legacy.id), null)

  const { calls, fetchImpl } = makeFetch()
  const res = await suggestRunReview(root, legacy.id, { fetchImpl })
  assert.equal(res.ok, true)
  assert.ok(res.evidenceUsed.includes('protected-diff'))
  assert.ok(res.evidenceUsed.includes('gate-diagnostics'))
  assert.match(calls[0].user, /证据持久化前/)
  assert.match(calls[0].user, /\+test\('added case'/)
  assert.match(calls[0].user, /test:pytest/)
})

test('oversized diff is truncated inside maxInputChars budget instead of silently dropped', async t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'big.mjs': 'export const a = 1\n',
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  configureGateModel(root, {
    enabled: true, baseUrl: 'https://example.invalid/v1', model: 'fixture',
    apiKey: 'sk-fixture-123456', dataScope: 'diff-and-errors', maxInputChars: 600,
  })
  const lines = Array.from({ length: 80 }, (_, i) => `export const v${i} = ${i}`).join('\n') + '\n'
  fs.writeFileSync(path.join(root, 'big.mjs'), lines)
  const run = appendRun(root, 's1', {
    decision: 'pass', reason: 'green', testResult: 'passed',
    scope: 'full', trigger: 'manual', durationMs: 1000, module: '.',
    changedFiles: ['big.mjs'],
  })
  assert.equal(persistRunEvidence(root, root, run), true)

  const { calls, fetchImpl } = makeFetch('confirmed', '已核对截断后的代码差异')
  const res = await suggestRunReview(root, run.id, { fetchImpl })
  assert.equal(res.ok, true)
  assert.equal(res.truncated, true)
  assert.deepEqual(res.evidenceUsed, ['git-diff'])
  assert.ok(calls[0].user.length <= 600, `prompt length ${calls[0].user.length} must be <= 600`)
  assert.match(calls[0].user, /已按输入上限截断/)
})

test('summary-only mode persists no evidence and blocks empty-evidence manual review', async t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const x = 1\n',
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  configureGateModel(root, {
    enabled: true, baseUrl: 'https://example.invalid/v1', model: 'fixture',
    apiKey: 'sk-fixture-123456', dataScope: 'summary-only',
  })
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const x = 2\n')
  const run = appendRun(root, 's1', {
    decision: 'block', reason: 'frozen-test', testResult: 'unknown',
    scope: 'full', trigger: 'stop', durationMs: 1000, module: '.',
    changedFiles: ['a.mjs'], failing: [],
  })
  assert.equal(persistRunEvidence(root, root, run), false)
  assert.equal(readRunEvidence(root, run.id), null)

  const { calls, fetchImpl } = makeFetch()
  const res = await suggestRunReview(root, run.id, { fetchImpl })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'insufficient-evidence')
  assert.match(res.note, /仅发送运行摘要/)
  assert.equal(calls.length, 0)
})

test('project.html sticky header uses solid opaque paper background', () => {
  const html = fs.readFileSync(path.resolve('e2e-suite/mcp/project.html'), 'utf8')
  const m = html.match(/header\s*\{([^}]+)\}/)
  assert.ok(m, 'header rule must exist')
  assert.match(m[1], /background:\s*var\(--paper\)/)
  assert.doesNotMatch(m[1], /backdrop-filter/)
})

test('human-decision frozen-test blocks prompt ask_question guidance without leaking test names', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'secret-check.test.mjs': "import test from 'node:test'\ntest('private-case-xyz', () => {})\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  changeSettings(root, null, { revision: settingsFor(root, null).revision, operationId: 'adaptive', patch: { deliveryMode: 'adaptive' } })
  assert.equal(runGate(root, { prepare: true }).reason, 'green')
  fs.writeFileSync(path.join(root, 'secret-check.test.mjs'), "import test from 'node:test'\ntest('private-case-xyz', () => {})\ntest('extra', () => {})\n")

  const agHook = path.resolve('e2e-suite/hooks/antigravity.mjs')
  const agRes = spawnSync(process.execPath, [agHook], {
    cwd: path.resolve('e2e-suite'),
    encoding: 'utf8',
    windowsHide: true,
    input: JSON.stringify({
      conversationId: 'conv-1', rootConversationId: 'conv-1', cwd: root, workspacePaths: [root],
      hookEventName: 'Stop', executionNum: 0, continuationActive: false, fullyIdle: true, terminationReason: 'NO_TOOL_CALL',
    }),
    env: { ...process.env, TEST_GATE_SKIP: '0', TEST_GATE_GIT_CHECK: '1' },
  })
  assert.equal(agRes.status, 0, agRes.stderr)
  const agOut = JSON.parse(agRes.stdout)
  assert.equal(agOut.decision, 'continue')
  assert.match(agOut.reason, /frozen-test/)
  assert.match(agOut.reason, /ask_question/)
  assert.match(agOut.reason, /AskUserQuestion/)
  const agRunId = listRuns(root, { session: 'conv-1' }).items[0].id
  assert.ok(agOut.reason.includes(agRunId))
  assert.doesNotMatch(agOut.reason, /private-case-xyz|secret-check\.test\.mjs/)
  const agDetail = runDetail(root, agRunId)
  assert.equal(agDetail.nextAction?.askPrompt?.flexible, true)
  assert.match(agDetail.nextAction?.askPrompt?.suggestedQuestion || '', /secret-check\.test\.mjs/)
  assert.ok((agDetail.nextAction?.askPrompt?.suggestedOptions || []).length >= 2)

  const zcHook = path.resolve('e2e-suite/hooks/gate-hook.mjs')
  const zcRes = spawnSync(process.execPath, [zcHook], {
    cwd: path.resolve('e2e-suite'),
    encoding: 'utf8',
    windowsHide: true,
    input: JSON.stringify({ hook_event_name: 'Stop', cwd: root }),
    env: { ...process.env, ZCODE_PROJECT_DIR: root, TEST_GATE_SKIP: '0', TEST_GATE_GIT_CHECK: '1' },
  })
  assert.equal(zcRes.status, 2, zcRes.stderr)
  assert.match(zcRes.stderr, /ask_question/)
  assert.match(zcRes.stderr, /AskUserQuestion/)

  const skill = fs.readFileSync(path.resolve('e2e-suite/skills/gate-guide/SKILL.md'), 'utf8')
  assert.match(skill, /nextAction\.askPrompt/)
  assert.match(skill, /ask_question/)
  assert.match(skill, /AskUserQuestion/)
})
