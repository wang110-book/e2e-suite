import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'
import { changeSettings, settingsFor, listRuns, runDetail } from '../../e2e-suite/lib/project-store.mjs'

const agHook = path.resolve('e2e-suite/hooks/antigravity.mjs')
const zcHook = path.resolve('e2e-suite/hooks/gate-hook.mjs')
const pluginCwd = path.resolve('e2e-suite')

function runAgStop(roots, extra = {}, env = {}) {
  const list = Array.isArray(roots) ? roots : [roots]
  const session = extra.conversationId || 'conv-guidance'
  const res = spawnSync(process.execPath, [agHook], {
    cwd: pluginCwd,
    encoding: 'utf8',
    windowsHide: true,
    input: JSON.stringify({
      conversationId: session,
      rootConversationId: session,
      cwd: list[0],
      workspacePaths: list,
      hookEventName: 'Stop',
      executionNum: 0,
      continuationActive: false,
      fullyIdle: true,
      terminationReason: 'NO_TOOL_CALL',
      ...extra,
    }),
    env: { ...process.env, TEST_GATE_SKIP: '0', TEST_GATE_GIT_CHECK: '1', ...env },
  })
  assert.equal(res.status, 0, res.stderr)
  return { out: JSON.parse(res.stdout), stderr: res.stderr, session }
}

function runZcStop(root, env = {}) {
  return spawnSync(process.execPath, [zcHook], {
    cwd: pluginCwd,
    encoding: 'utf8',
    windowsHide: true,
    input: JSON.stringify({ hook_event_name: 'Stop', cwd: root }),
    env: { ...process.env, ZCODE_PROJECT_DIR: root, TEST_GATE_SKIP: '0', TEST_GATE_GIT_CHECK: '1', ...env },
  })
}

function setCfg(root, patch, opId) {
  changeSettings(root, null, {
    revision: settingsFor(root, null).revision,
    operationId: opId,
    patch,
  })
}

function baseFixture(t, files = {}) {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'calc.mjs': 'export const add = (a, b) => a + b\n',
    'secret-check.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from './calc.mjs'\ntest('private-case-xyz', () => assert.equal(add(1, 2), 3))\n",
    ...files,
  })
  t.after(() => cleanup(root))
  return root
}

test('normal regression failure does NOT inject ask_question or popup guidance', t => {
  const root = baseFixture(t)
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true }).reason, 'green')
  fs.writeFileSync(path.join(root, 'calc.mjs'), 'export const add = (a, b) => a - b\n')

  const ag = runAgStop(root, { conversationId: 'conv-reg' })
  assert.equal(ag.out.decision, 'continue')
  assert.doesNotMatch(ag.out.reason, /ask_question|AskUserQuestion|弹窗/)
  assert.doesNotMatch(ag.out.reason, /private-case-xyz|secret-check\.test\.mjs/)

  const zc = runZcStop(root)
  assert.equal(zc.status, 2, zc.stderr)
  assert.doesNotMatch(zc.stderr, /ask_question|AskUserQuestion|弹窗/)
})

test('clean pass, non-blocking unevaluated, and continuationActive/executionNum produce zero popup guidance', t => {
  const root = baseFixture(t)
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true }).reason, 'green')

  // Clean pass
  const agPass = runAgStop(root, { conversationId: 'conv-pass' })
  assert.equal(agPass.out.decision, 'stop')
  assert.equal(agPass.out.reason, undefined)
  assert.doesNotMatch(agPass.stderr, /ask_question|AskUserQuestion|弹窗/)

  const zcPass = runZcStop(root)
  assert.equal(zcPass.status, 0, zcPass.stderr)
  assert.doesNotMatch(zcPass.stderr, /ask_question|AskUserQuestion|弹窗/)

  // Non-blocking unevaluated in standard mode (no test files -> no-tests-executed)
  const rootEmpty = baseFixture(t)
  fs.unlinkSync(path.join(rootEmpty, 'secret-check.test.mjs'))
  commitFixture(rootEmpty)
  fs.writeFileSync(path.join(rootEmpty, 'calc.mjs'), 'export const add = (a, b) => a + b + 0\n')
  const agUneval = runAgStop(rootEmpty, { conversationId: 'conv-uneval' })
  assert.equal(agUneval.out.decision, 'stop')
  assert.doesNotMatch(agUneval.stderr, /ask_question|AskUserQuestion|弹窗/)
  const zcUneval = runZcStop(rootEmpty)
  assert.equal(zcUneval.status, 0, zcUneval.stderr)
  assert.doesNotMatch(zcUneval.stderr, /ask_question|AskUserQuestion|弹窗/)

  // Anti-loop stop on continuationActive / executionNum > 0 even for clean frozen-test
  setCfg(root, { deliveryMode: 'adaptive' }, 'adaptive-loop')
  fs.writeFileSync(
    path.join(root, 'secret-check.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from './calc.mjs'\ntest('private-case-xyz', () => assert.equal(add(1, 2), 3))\ntest('extra-pass', () => assert.equal(1, 1))\n",
  )
  const agCont = runAgStop(root, { conversationId: 'conv-cont', continuationActive: true, executionNum: 1 })
  assert.equal(agCont.out.decision, 'stop')
  assert.equal(agCont.out.reason, undefined)
  assert.doesNotMatch(agCont.stderr, /ask_question|AskUserQuestion|弹窗/)
})

test('strict-mode fake-green no-tests-executed does NOT inject ask_question guidance', t => {
  const root = baseFixture(t)
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true }).reason, 'green')
  setCfg(root, { profile: 'strict' }, 'strict-note')
  // Keep runner as node-test while executing zero tests
  fs.unlinkSync(path.join(root, 'secret-check.test.mjs'))

  const ag = runAgStop(root, { conversationId: 'conv-fakegreen' })
  assert.equal(ag.out.decision, 'continue')
  const agRun = listRuns(root, { session: 'conv-fakegreen' }).items[0]
  assert.equal(agRun.reason, 'no-tests-executed')
  assert.doesNotMatch(ag.out.reason, /ask_question|AskUserQuestion|弹窗/)

  const zc = runZcStop(root)
  assert.equal(zc.status, 2, zc.stderr)
  assert.doesNotMatch(zc.stderr, /ask_question|AskUserQuestion|弹窗/)
})

test('strict-mode runner-changed fakeGreenBlock DOES inject ask_question guidance cleanly', t => {
  const root = baseFixture(t)
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true }).reason, 'green')
  setCfg(root, { profile: 'strict' }, 'strict-runner')
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }))

  const ag = runAgStop(root, { conversationId: 'conv-runner' })
  assert.equal(ag.out.decision, 'continue')
  assert.match(ag.out.reason, /runner-changed/)
  assert.match(ag.out.reason, /ask_question/)
  assert.match(ag.out.reason, /AskUserQuestion/)
  assert.doesNotMatch(ag.out.reason, /private-case-xyz|secret-check\.test\.mjs/)

  const runId = listRuns(root, { session: 'conv-runner' }).items[0].id
  const detail = runDetail(root, runId)
  assert.equal(detail.nextAction?.askPrompt?.reason, 'runner-changed')
  assert.equal(detail.nextAction?.askPrompt?.flexible, true)

  const zc = runZcStop(root)
  assert.equal(zc.status, 2, zc.stderr)
  assert.match(zc.stderr, /ask_question/)
  assert.match(zc.stderr, /AskUserQuestion/)
})

test('red frozen-test (with failing tests) suppresses popup guidance and sets needsFixFirst', t => {
  const root = baseFixture(t)
  commitFixture(root)
  setCfg(root, { deliveryMode: 'adaptive' }, 'adaptive-red')
  assert.equal(runGate(root, { prepare: true }).reason, 'green')
  fs.writeFileSync(
    path.join(root, 'secret-check.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('private-case-xyz', () => assert.equal(1, 2))\n",
  )

  const ag = runAgStop(root, { conversationId: 'conv-red-frozen' })
  assert.equal(ag.out.decision, 'continue')
  assert.doesNotMatch(ag.out.reason, /ask_question|AskUserQuestion|弹窗/)
  assert.doesNotMatch(ag.out.reason, /private-case-xyz|secret-check\.test\.mjs/)

  const runId = listRuns(root, { session: 'conv-red-frozen' }).items[0].id
  const detail = runDetail(root, runId)
  assert.equal(detail.reason, 'frozen-test')
  assert.equal(detail.testResult, 'failed')
  assert.equal(detail.nextAction?.askPrompt?.needsFixFirst, true)
  for (const opt of detail.nextAction?.askPrompt?.suggestedOptions || []) {
    assert.doesNotMatch(opt, /重建保护基线/)
  }

  const zc = runZcStop(root)
  assert.equal(zc.status, 2, zc.stderr)
  assert.doesNotMatch(zc.stderr, /ask_question|AskUserQuestion|弹窗/)
})

test('clean frozen-test repeat in gate-hook emits compact reminder without verbose repeat spam', t => {
  const root = baseFixture(t)
  commitFixture(root)
  setCfg(root, { deliveryMode: 'adaptive' }, 'adaptive-repeat')
  assert.equal(runGate(root, { prepare: true }).reason, 'green')
  fs.writeFileSync(
    path.join(root, 'secret-check.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from './calc.mjs'\ntest('private-case-xyz', () => assert.equal(add(1, 2), 3))\ntest('extra-ok', () => assert.equal(2, 2))\n",
  )

  const first = runZcStop(root)
  assert.equal(first.status, 2, first.stderr)
  assert.match(first.stderr, /该拦截涉及受保护测试或基线\/入口变更/)
  assert.match(first.stderr, /ask_question/)
  assert.match(first.stderr, /AskUserQuestion/)

  const second = runZcStop(root)
  assert.equal(second.status, 2, second.stderr)
  assert.match(second.stderr, /重复问题/)
  assert.match(second.stderr, /仍需用户确认/)
  assert.match(second.stderr, /ask_question/)
  assert.match(second.stderr, /AskUserQuestion/)
  assert.doesNotMatch(second.stderr, /该拦截涉及受保护测试或基线\/入口变更/)
})

test('multi-root mixed failure prioritizes code failure before human confirmation and leaks no names', t => {
  const rootFail = baseFixture(t)
  commitFixture(rootFail)
  assert.equal(runGate(rootFail, { prepare: true }).reason, 'green')
  fs.writeFileSync(path.join(rootFail, 'calc.mjs'), 'export const add = (a, b) => a * b\n')

  const rootFrozen = baseFixture(t, {
    'frozen-secret.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('hidden-frozen-case', () => assert.equal(1, 1))\n",
  })
  commitFixture(rootFrozen)
  setCfg(rootFrozen, { deliveryMode: 'adaptive' }, 'adaptive-multi')
  assert.equal(runGate(rootFrozen, { prepare: true }).reason, 'green')
  fs.writeFileSync(
    path.join(rootFrozen, 'frozen-secret.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('hidden-frozen-case', () => assert.equal(1, 1))\ntest('added-ok', () => assert.equal(2, 2))\n",
  )

  const ag = runAgStop([rootFail, rootFrozen], { conversationId: 'conv-multi' })
  assert.equal(ag.out.decision, 'continue')
  assert.match(ag.out.reason, /修复代码或测试失败/)
  assert.match(ag.out.reason, /frozen-test/)
  assert.match(ag.out.reason, /待失败排除后再向用户确认/)
  assert.doesNotMatch(ag.out.reason, /ask_question|AskUserQuestion|弹窗/)
  assert.doesNotMatch(ag.out.reason, /private-case-xyz|secret-check\.test\.mjs|hidden-frozen-case|frozen-secret\.test\.mjs/)
})
