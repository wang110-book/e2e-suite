import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpProject, cleanup } from '../harness/project.mjs'
import { baselineAssertions, changedAssertions } from '../../e2e-suite/lib/assertion-history.mjs'
import { requirementRange } from '../../e2e-suite/lib/behavior.mjs'
import { repairBrief } from '../../e2e-suite/lib/repair.mjs'
import { projectTools } from '../../e2e-suite/mcp/project.mjs'

test('assertion-history 保护 JS/TS Vitest 与 Jest expect 断言链及重复次数', t => {
  const file = 'tests/pricing.test.ts'
  const old = [
    "import { it, expect } from 'vitest'",
    "it('pricing', async () => {",
    '  expect(calc(10)).toBe(20)',
    '  expect(calc(10)).toBe(20)',
    '  await expect(fetchFee(5)).resolves.toEqual({ fee: 5 })',
    '  expect(() => calc(-1)).toThrow()',
    '})',
    '',
  ].join('\n')
  const root = tmpProject({ [file]: old })
  t.after(() => cleanup(root))
  const records = baselineAssertions(root, ['pricing'], [file])
  assert.equal(records.length, 1)
  assert.equal(records[0].marks[0][1].length, 4)

  const check = next => {
    fs.writeFileSync(path.join(root, file), next)
    return changedAssertions(root, records)
  }
  // 删掉重复断言、弱化 matcher、修改期望值均须触发复核
  assert.deepEqual(check(old.replace('  expect(calc(10)).toBe(20)\n', '')), ['pricing'])
  assert.deepEqual(check(old.replace('.toBe(20)', '.toBeTruthy()')), ['pricing'])
  assert.deepEqual(check(old.replace('{ fee: 5 }', '{ fee: 6 }')), ['pricing'])
  // 新增断言、注释和空白调整不误报
  assert.deepEqual(check(old.replace('toBe(20)', 'toBe( 20 )').replace('\n})', '\n  expect(calc(0)).toBe(0)\n})') + '// note\n'), [])
})

test('requirementRange 支持中英文通用分段与迁移表述，拒绝优惠/例外/缺段', () => {
  const method = 'shipping.mjs#freight'
  assert.deepEqual(
    requirementRange('Add regression tests, keep existing files. Implement freight(k), integer 0 to 80, 0..20 km => 2 usd, 21..80 km => 4 usd. Cover all ranges.', method),
    { args: [0], index: 0, max: 80, bands: [[0, 2], [21, 4]] }
  )
  assert.deepEqual(
    requirementRange('Refactor freight(n), 0 to 5 items charge 0 usd, 6 to 20 items charge 3 usd. Preserve legacy tests.', method),
    { args: [0], index: 0, max: 20, bands: [[0, 0], [6, 3]] }
  )
  assert.equal(
    requirementRange('Refactor freight(n), 0..5 free, 6..10 => 2. Keep old tests.', method)?.bands[0][1],
    0
  )
  assert.equal(
    requirementRange('补充新版回归测试，保持旧测试不变。实现 freight(n)，整数 0 到 30，0 到 10 件收费 1 元，11 到 30 件收费 3 元。验证全部区间。', method)?.max,
    30
  )
  for (const bad of [
    'Refactor freight(n), 0 to 5 => 1, 7 to 10 => 2.',
    'Refactor freight(n), 0 to 5 => 1, 6 to 10 => 2. Except holiday free.',
    'Refactor freight(n), 0 to 5 items => 1 usd, 6 to 10 km => 2 usd.',
    'Refactor other(n), 0 to 5 => 1, 6 to 10 => 2.',
    'Add regression tests, vip discount applies. Implement freight(n), integer 0 to 10, 0..10 => 1.',
  ]) {
    assert.equal(requirementRange(bad, method), undefined, bad)
  }
})

test('repairBrief 对多方法非 sameAs 修复任务给出结构化提示，不依赖中文业务标题', () => {
  const baseTask = {
    id: 't1', revision: 2, title: 'Sync user quota handlers', state: 'repairable', reason: 'task-failures',
    limit: 3, used: 0, stalled: 0, protectedCases: [], files: ['a.mjs', 'b.mjs'],
    checks: [{ test: 'sync', behavior: 'keep counts aligned' }],
    methods: [{ id: 'a.mjs#one' }, { id: 'b.mjs#two' }],
    added: [],
    history: [{
      runId: 'r1', related: ['sync'], missing: [], regressions: [],
      assessment: { requirements: 'failed', protection: 'passed', health: 'failed' },
    }],
    assessment: { requirements: 'failed', protection: 'passed', health: 'failed' },
  }
  const assets = { tests: [{ file: 'tests/sync.test.mjs', names: ['sync'] }], methods: [] }
  const brief = repairBrief(baseTask, 'b', { level: 4, limit: 3 }, assets, {})
  assert.ok(brief.testHint, 'expected structural testHint for multi-method non-sameAs repair')

  // 单方法或已有 sameAs 计划时不重复注入 testHint
  const singleBrief = repairBrief({ ...baseTask, methods: [{ id: 'a.mjs#one' }] }, 'b', { level: 4, limit: 3 }, assets, {})
  assert.equal(singleBrief.testHint, undefined)
  const sameAsBrief = repairBrief({ ...baseTask, testPlan: [{ test: 'sync2', sameAs: 'sync' }] }, 'b', { level: 4, limit: 3 }, assets, {})
  assert.equal(sameAsBrief.testHint, undefined)
})

test('MCP projectTools 精简后体积低于 13.5 KiB 且保留全部 15 个只读核心工具与绑定约束', () => {
  assert.equal(projectTools.length, 15)
  const bytes = Buffer.byteLength(JSON.stringify(projectTools))
  assert.ok(bytes < 13500, `expected < 13500 bytes, got ${bytes}`)
  for (const t of projectTools) {
    if (t.inputSchema.properties.binding) {
      assert.equal(t.inputSchema.required.includes('binding'), !t.annotations.readOnlyHint, t.name)
    }
  }
})
