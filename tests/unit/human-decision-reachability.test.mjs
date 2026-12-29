import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'
import { changeSettings, settingsFor } from '../../e2e-suite/lib/project-store.mjs'

const agHook = path.resolve('e2e-suite/hooks/antigravity.mjs')
const zcHook = path.resolve('e2e-suite/hooks/gate-hook.mjs')
const pluginCwd = path.resolve('e2e-suite')

function runAgStop(root, session) {
  const res = spawnSync(process.execPath, [agHook], {
    cwd: pluginCwd,
    encoding: 'utf8',
    windowsHide: true,
    input: JSON.stringify({
      conversationId: session,
      rootConversationId: session,
      cwd: root,
      workspacePaths: [root],
      hookEventName: 'Stop',
      executionNum: 0,
      continuationActive: false,
      fullyIdle: true,
      terminationReason: 'NO_TOOL_CALL',
    }),
    env: { ...process.env, TEST_GATE_SKIP: '0', TEST_GATE_GIT_CHECK: '1' },
  })
  assert.equal(res.status, 0, res.stderr)
  return { out: JSON.parse(res.stdout), stderr: res.stderr }
}

function runZcStop(root, session) {
  return spawnSync(process.execPath, [zcHook], {
    cwd: pluginCwd,
    encoding: 'utf8',
    windowsHide: true,
    input: JSON.stringify({ hook_event_name: 'Stop', cwd: root, session_id: session }),
    env: { ...process.env, ZCODE_PROJECT_DIR: root, TEST_GATE_SKIP: '0', TEST_GATE_GIT_CHECK: '1' },
  })
}

function makeFixture(t, files = {}) {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'math.mjs': 'export const add = (a, b) => a + b\n',
    'tests/unit/math.test.mjs':
      "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../../math.mjs'\n" +
      "test('adds-one', () => { assert.equal(add(1, 2), 3); assert.equal(add(2, 3), 5) })\n" +
      "test('adds-zero', () => { assert.equal(add(0, 4), 4) })\n",
    ...files,
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true }).reason, 'green')
  changeSettings(root, null, {
    revision: settingsFor(root, null).revision,
    operationId: 'op-reach-std',
    patch: { gateMode: 'standard' },
  })
  return root
}

test('assertion-review (unevaluated, passed) triggers human confirmation popup in balanced mode', t => {
  const weaken = root => {
    fs.writeFileSync(
      path.join(root, 'tests/unit/math.test.mjs'),
      "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../../math.mjs'\n" +
      "test('adds-one', () => { assert.equal(add(1, 2), 3) })\n" +
      "test('adds-zero', () => { assert.equal(add(0, 4), 4) })\n",
    )
  }

  const rootAg = makeFixture(t)
  weaken(rootAg)
  const ag = runAgStop(rootAg, 'conv-reach-ar-ag')
  assert.equal(ag.out.decision, 'continue')
  assert.match(ag.out.reason, /assertion-review/)
  assert.match(ag.out.reason, /ask_question/)
  assert.match(ag.out.reason, /AskUserQuestion/)

  const rootZc = makeFixture(t)
  weaken(rootZc)
  const zc = runZcStop(rootZc, 'conv-reach-ar-zc')
  assert.equal(zc.status, 2, zc.stderr)
  assert.match(zc.stderr, /ask_question/)
  assert.match(zc.stderr, /AskUserQuestion/)
})

test('coverage-reduced (unevaluated, no failures) triggers human confirmation popup in balanced mode', t => {
  const dropCase = root => {
    fs.writeFileSync(
      path.join(root, 'tests/unit/math.test.mjs'),
      "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../../math.mjs'\n" +
      "test('adds-one', () => { assert.equal(add(1, 2), 3); assert.equal(add(2, 3), 5) })\n",
    )
  }

  const rootAg = makeFixture(t)
  dropCase(rootAg)
  const ag = runAgStop(rootAg, 'conv-reach-cov-ag')
  assert.equal(ag.out.decision, 'continue')
  assert.match(ag.out.reason, /coverage-reduced/)
  assert.match(ag.out.reason, /ask_question/)
  assert.match(ag.out.reason, /AskUserQuestion/)

  const rootZc = makeFixture(t)
  dropCase(rootZc)
  const zc = runZcStop(rootZc, 'conv-reach-cov-zc')
  assert.equal(zc.status, 2, zc.stderr)
  assert.match(zc.stderr, /ask_question/)
  assert.match(zc.stderr, /AskUserQuestion/)
})

test('runner-changed triggers human confirmation popup even in default balanced mode', t => {
  const switchRunner = root => {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }))
  }

  const rootAg = makeFixture(t)
  switchRunner(rootAg)
  const ag = runAgStop(rootAg, 'conv-reach-rc-ag')
  assert.equal(ag.out.decision, 'continue')
  assert.match(ag.out.reason, /runner-changed/)
  assert.match(ag.out.reason, /ask_question/)
  assert.match(ag.out.reason, /AskUserQuestion/)

  const rootZc = makeFixture(t)
  switchRunner(rootZc)
  const zc = runZcStop(rootZc, 'conv-reach-rc-zc')
  assert.equal(zc.status, 2, zc.stderr)
  assert.match(zc.stderr, /ask_question/)
  assert.match(zc.stderr, /AskUserQuestion/)
})

test('non-human-decision unevaluated (missing-test-summary) stays non-blocking in balanced mode', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node -e "console.log(\'tests passed\')"' } }),
    'math.mjs': 'export const add = (a, b) => a + b\n',
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  fs.writeFileSync(path.join(root, 'math.mjs'), 'export const add = (a, b) => a + b + 0\n')

  const ag = runAgStop(root, 'conv-reach-nonhd-ag')
  assert.equal(ag.out.decision, 'stop')
  assert.doesNotMatch(ag.stderr, /ask_question|AskUserQuestion|弹窗/)

  const zc = runZcStop(root, 'conv-reach-nonhd-zc')
  assert.equal(zc.status, 0, zc.stderr)
  assert.doesNotMatch(zc.stderr, /ask_question|AskUserQuestion|弹窗/)
})
