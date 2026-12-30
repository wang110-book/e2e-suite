import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'

const plugin = process.env.TEST_ANTIGRAVITY_PLUGIN || fileURLToPath(new URL('../../e2e-suite/', import.meta.url))
const hooks = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks.json'), 'utf8'))['e2e-suite']
const session = 'e3d50d70-90db-4d58-b76a-d30f2809106b'

function dispatch(root, event, extra = {}, env = {}) {
  const handler = event === 'PreInvocation'
    ? hooks.PreInvocation[0]
    : event === 'Stop'
      ? hooks.Stop[0]
      : hooks.PostToolUse.find(group => new RegExp(group.matcher).test(extra.toolCall.name)).hooks[0]
  const [cmd, script] = handler.command.split(' ')
  assert.equal(cmd, 'node')
  const params = {
    conversationId: session,
    rootConversationId: session,
    cwd: root,
    workspacePaths: [root],
    hookEventName: event,
    executionNum: 0,
    continuationActive: false,
    fullyIdle: true,
    terminationReason: 'NO_TOOL_CALL',
    ...extra,
  }
  const r = spawnSync(process.execPath, [script], {
    cwd: plugin,
    encoding: 'utf8',
    input: JSON.stringify(params),
    windowsHide: true,
    env: { ...process.env, TEST_GATE_SKIP: '0', TEST_GATE_GIT_CHECK: '0', ...env },
  })
  assert.equal(r.status, 0, r.stderr)
  return { response: JSON.parse(r.stdout), stderr: r.stderr }
}

test('反重力 PreInvocation 一次性注入写时测试卫生提醒且隔离会话', t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/unit/smelly.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest.only('t', () => { assert.ok(true) })\n",
  })
  t.after(() => cleanup(root))

  const e = dispatch(root, 'PostToolUse', {
    toolCall: { name: 'write_file', args: { Path: 'tests/unit/smelly.test.mjs' } },
  })
  assert.deepEqual(e.response, {})

  // 不同会话读不到本会话的待提醒
  const other = dispatch(root, 'PreInvocation', {
    conversationId: 'other-conv',
    rootConversationId: 'other-conv',
  })
  assert.deepEqual(other.response, {})

  // 同一会话首次 PreInvocation 收到严格 schema 的一次性 injectSteps
  const first = dispatch(root, 'PreInvocation')
  assert.deepEqual(Object.keys(first.response), ['injectSteps'])
  const msg = first.response.injectSteps?.[0]?.systemMessage?.systemMessage || ''
  assert.match(msg, /测试卫生建议/)
  assert.match(msg, /focused-test|tautological-assertion/)

  // 再次 PreInvocation 已清空，不重复注入
  const second = dispatch(root, 'PreInvocation')
  assert.deepEqual(second.response, {})
})

test('反重力 Stop 钩子将卫生/重复/耦合建议写入 pending-notices 并由 PreInvocation 注入', t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'src/math.mjs': 'export const add = (a, b) => a + b\n',
    'tests/unit/math.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../../src/math.mjs'\ntest('adds', () => { assert.equal(add(1, 2), 3) })\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  // 绕过 PostToolUse 直接写入带卫生问题的新测试文件，确认提醒确实来自 Stop 钩子
  fs.writeFileSync(
    path.join(root, 'tests/unit/smelly-stop.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest.only('stop-smell', () => { assert.ok(true) })\n",
  )

  const stop = dispatch(root, 'Stop', {}, { TEST_GATE_GIT_CHECK: '1' })
  assert.equal(stop.response.decision, 'stop')

  const pre = dispatch(root, 'PreInvocation')
  assert.deepEqual(Object.keys(pre.response), ['injectSteps'])
  const msg = pre.response.injectSteps?.[0]?.systemMessage?.systemMessage || ''
  assert.match(msg, /测试卫生建议/)
  assert.match(msg, /focused-test|tautological-assertion/)

  const drained = dispatch(root, 'PreInvocation')
  assert.deepEqual(drained.response, {})
})
