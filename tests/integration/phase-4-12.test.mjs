import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { baselineAssertions, changedAssertions } from '../../e2e-suite/lib/assertion-history.mjs'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'

function setupL4(t, files, session = 'p412') {
  const root = tmpProject(files)
  t.after(() => cleanup(root))
  commitFixture(root)
  const service = createProjectService(session, { defaultView: 'compact' })
  service.bind([root])
  const ov = service.call('project_overview')
  const binding = ov.project.binding
  const call = (name, args = {}) => service.call(name, { binding, ...args })
  call('settings_update', {
    operationId: randomUUID(),
    revision: ov.revision,
    patch: { level: 4, taskRepair: true, mode: 'autonomous', repairLimit: 3 },
  })
  return { root, service, binding, call }
}

test('英文分段需求自动补测检出边界错误并可经单元素 edits 修复通过', t => {
  const { root, call } = setupL4(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/old.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('legacy', () => assert.equal(1, 1))\n",
    'shipping.mjs': 'export function freight(n) {\n  return n > 10 ? 0 : 5\n}\n',
  }, 'p412-en')
  const spec = 'Add regression tests, keep existing files. Implement freight(n), integer 0 to 20, 0..9 items charge 5 usd, 10..20 items charge 0 usd. Cover all ranges.'
  const started = call('task_start', {
    title: 'Shipping freight',
    files: ['shipping.mjs'],
    checks: [{ test: 'freight_range', behavior: spec }],
    methods: [{ id: 'shipping.mjs#freight', purpose: 'Compute freight', output: 'usd', sideEffects: false }],
  })
  const failed = call('task_verify', { revision: started.revision, view: 'repair' })
  assert.equal(failed.state, 'repairable')
  const fixed = call('task_repair', {
    id: started.id,
    revision: failed.revision,
    reason: 'fix inclusive threshold',
    edits: [{ file: 'shipping.mjs', before: 'n > 10', after: 'n >= 10' }],
  })
  assert.equal(fixed.state, 'verified')
  assert.equal(fixed.next, 'done')
  const full = call('task_get', { id: started.id, view: 'full' })
  assert.equal(full.behavior.passed, 21)
})

test('多方法英文修复任务自动返回结构化 testHint 并通过批量 edits 完成修复', t => {
  const { root, call } = setupL4(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'a.mjs': 'export function alpha(n) {\n  return n + 9\n}\n',
    'b.mjs': 'export function beta(n) {\n  return n + 19\n}\n',
    'tests/old.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { alpha } from '../a.mjs'",
      "import { beta } from '../b.mjs'",
      "test('combined', () => { const x = alpha(1), y = beta(1); assert.equal(x, 10); assert.equal(y, 20) })",
      '',
    ].join('\n'),
  }, 'p412-multi')
  const started = call('task_start', {
    title: 'Align alpha and beta',
    files: ['a.mjs', 'b.mjs'],
    checks: [{ test: 'combined', behavior: 'alpha(1)=10 and beta(1)=20' }],
    methods: [
      { id: 'a.mjs#alpha', purpose: 'alpha', output: 'int', sideEffects: false },
      { id: 'b.mjs#beta', purpose: 'beta', output: 'int', sideEffects: false },
    ],
  })
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export function alpha(n) {\n  return n + 1\n}\n')
  fs.writeFileSync(path.join(root, 'b.mjs'), 'export function beta(n) {\n  return n + 2\n}\n')
  const failed = call('task_verify', { revision: started.revision, view: 'repair' })
  assert.equal(failed.state, 'repairable')
  assert.ok(failed.testHint, 'expected structural testHint without Chinese title keywords')
  const done = call('task_repair', {
    id: started.id,
    revision: failed.revision,
    reason: 'update both handlers',
    edits: [
      { file: 'a.mjs', before: 'n + 1', after: 'n + 9' },
      { file: 'b.mjs', before: 'n + 2', after: 'n + 19' },
    ],
  })
  assert.equal(done.state, 'verified')
})

test('TS/Vitest 风格 expect 断言文件可独立登记基线并检出篡改', t => {
  const file = 'tests/pricing.test.ts'
  const content = "import { test, expect } from 'vitest'\ntest('ts_price', () => {\n  expect(2 + 3).toBe(5)\n})\n"
  const root = tmpProject({ [file]: content })
  t.after(() => cleanup(root))
  commitFixture(root)
  const records = baselineAssertions(root, ['ts_price'])
  assert.equal(records.length, 1)
  assert.equal(records[0].file, file)
  fs.writeFileSync(path.join(root, file), content.replace('.toBe(5)', '.toBeDefined()'))
  assert.deepEqual(changedAssertions(root, records), ['ts_price'])
})
