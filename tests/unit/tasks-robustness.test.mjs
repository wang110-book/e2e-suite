import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { projectDir, stateFor } from '../../e2e-suite/lib/project-store.mjs'
import { localFile, readExample } from '../../e2e-suite/lib/task-assets.mjs'
import { trackTask, taskFlow } from '../../e2e-suite/lib/task-flow.mjs'
import { callTask, recentTask } from '../../e2e-suite/lib/tasks.mjs'

const _dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'suite-data-')))
process.env.E2E_SUITE_HOME = _dataDir
if (process.env.E2E_SUITE_AUTO_BASELINE === undefined) process.env.E2E_SUITE_AUTO_BASELINE = '0'
delete process.env.E2E_SUITE_SESSION_ID
after(() => {
  try { fs.rmSync(_dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch {}
})
function tmpProject(files = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-test-')))
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(dir, name)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, content)
  }
  return dir
}
function cleanup(dir) {
  try { fs.rmSync(stateFor(dir).stateDir, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
}

test('tasks/task-assets/task-flow：保留设备名拦截、CRLF 模板读取、异常输入与单条损坏容错', t => {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  t.after(() => cleanup(root))

  assert.throws(() => localFile(root, 'tests/CON.test.mjs', true))
  assert.throws(() => localFile(root, 'NUL.mjs', true))

  const crlfTemplate = [
    'import json',
    '    actual = subject(*json.loads("[1, 2]"))',
    '    assert actual == json.loads("3")',
  ].join('\r\n')
  assert.deepEqual(readExample(crlfTemplate), { args: [1, 2], expected: 3 })

  assert.throws(() => callTask(root, 's1', 'task_start', { title: 't', files: [], checks: [null] }), /对象/)

  // Corrupt task directory must not break recentTask
  const badTask = path.join(projectDir(root), 'tasks', '1700000000000-00000000-0000-0000-0000-000000000001')
  fs.mkdirSync(badTask, { recursive: true })
  fs.writeFileSync(path.join(badTask, '00000001.json'), '{corrupt')
  assert.equal(recentTask(root, 's1'), null)

  // task-flow sanitizes invalid error code (prevents poisoning) and returns null on corrupt JSONL (existing contract)
  const flowFile = path.join(projectDir(root), 'task-flow.jsonl')
  assert.throws(() => trackTask({ root }, 's1', 'task_verify', { id: 'x' }, () => {
    const err = Error('boom')
    err.details = { code: 'BAD_UPPERCASE_CODE' }
    throw err
  }))
  const flow = taskFlow(root)
  assert.equal(flow.calls, 1)
  assert.equal(flow.reasons.other, 1)
  fs.appendFileSync(flowFile, '{broken-line\n')
  assert.equal(taskFlow(root), null)
})
