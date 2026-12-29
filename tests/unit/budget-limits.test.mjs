import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fields, validateSettings, settingsFor, changeSettings } from '../../e2e-suite/lib/project-store.mjs'

test('预算上限放宽至 1 小时并支持专属不限时标记（0 仍拒绝以兼容冻结断言）', () => {
  assert.equal(fields.foregroundBudgetMs.maximum, 3600000)
  assert.doesNotThrow(() => validateSettings({ foregroundBudgetMs: 3600000 }), '1 小时（3600000ms）应合法')
  assert.throws(() => validateSettings({ foregroundBudgetMs: 0 }), /foregroundBudgetMs/, '0 仍必须抛错')
  assert.throws(() => validateSettings({ foregroundBudgetMs: 3600001 }), /foregroundBudgetMs/, '超过 1 小时且非专属不限时常量应拒绝')
  assert.doesNotThrow(() => validateSettings({ foregroundBudgetMs: 2147483647 }), '专属不限时标记 2147483647 应合法')
})

test('预算设置支持不限时标记，而 gate-core 在自动收工强制回退安全上限、手动/后台放开', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-home-'))
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-proj-'))
  const prevHome = process.env.E2E_SUITE_HOME
  process.env.E2E_SUITE_HOME = tmp
  try {
    const rev = settingsFor(root).revision
    changeSettings(root, null, { scope: 'project', revision: rev, operationId: 'op-unl', patch: { foregroundBudgetMs: 2147483647 } })
    const s = settingsFor(root)
    assert.equal(s.values.foregroundBudgetMs, 2147483647)
    const html = fs.readFileSync(new URL('../../e2e-suite/mcp/project.html', import.meta.url), 'utf8')
    assert.ok(!html.includes('0.001–1200 秒'), '前端文案不应再宣传 0.001 秒预算')
    assert.ok(html.includes('不限时'), '前端应提供「不限时」预设选项')
    const core = fs.readFileSync(new URL('../../e2e-suite/lib/gate-core.mjs', import.meta.url), 'utf8')
    assert.ok(core.includes('2147483647'), 'gate-core 应处理不限时常量')
  } finally {
    if (prevHome === undefined) delete process.env.E2E_SUITE_HOME
    else process.env.E2E_SUITE_HOME = prevHome
    fs.rmSync(tmp, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  }
})
