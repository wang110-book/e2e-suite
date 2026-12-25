import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createMcpRuntime } from '../../e2e-suite/mcp/runtime.mjs'
import { projectDir } from '../../e2e-suite/lib/project-store.mjs'
import { evaluateGoalDrift, listGoalDriftAlerts } from '../../e2e-suite/lib/qa-assistant.mjs'
import { publishProtection, protectionFor, listProtectionHistory } from '../../e2e-suite/lib/project-store.mjs'

function makeGitRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-base-upd-'))
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 't', scripts: { test: 'node --test tests/*.test.mjs' } }))
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(root, 'tests/a.test.mjs'), "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('old-name-case', () => { assert.equal(1 + 1, 2) })\n")
  execFileSync('git', ['init', '-q'], { cwd: root })
  execFileSync('git', ['config', 'user.email', 't@t.com'], { cwd: root })
  execFileSync('git', ['config', 'user.name', 't'], { cwd: root })
  execFileSync('git', ['add', '.'], { cwd: root })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: root })
  return root
}

test('test_gate_reset 支持模型带原因重置基线并闭环关联的 sent/active 偏离告警，同时归档旧基线', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-base-home-'))
  const root = makeGitRepo()
  t.after(() => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }) })

  // 构造受保护用例基线
  publishProtection(root, {
    commit: 'abc', runner: 'node-test', requirement: 'init',
    cases: ['old-name-case'], failing: [], total: 1, skipped: 0,
  })
  assert.equal(protectionFor(root)?.total, 1)

  // 触发一条 coverage-reduced 高偏离告警，并模拟用户点「交给主模型核实」（状态 -> sent）
  const ev = await evaluateGoalDrift(root, { id: 'run-cov-1', reason: 'coverage-reduced', decision: 'unevaluated', changedFiles: [] })
  assert.equal(ev.alerted, true, '未配置 goals 时 coverage-reduced 应产生高偏离告警')
  const alertsFile = path.join(projectDir(root), 'qa/drift-alerts.json')
  const store = JSON.parse(fs.readFileSync(alertsFile, 'utf8'))
  store.alerts[0].status = 'sent'
  fs.writeFileSync(alertsFile, JSON.stringify(store, null, 2))
  assert.equal(listGoalDriftAlerts(root).active.length, 0, 'sent 状态不在面板 active 列表')

  // 通过 MCP 运行时（主模型通道）调用 test_gate_reset 带 reason 重置
  const rt = createMcpRuntime({
    env: { ...process.env, E2E_SUITE_HOME: home, E2E_SUITE_AUTO_BASELINE: '0' },
    surface: 'mcp-stdio',
  })
  t.after(() => rt.cleanup())

  // 先在 tools/list 中找到 test_gate_reset，确认 schema 暴露 reason 参数
  const listRes = await rt.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  const allTools = listRes.result.tools
  assert.ok(Buffer.byteLength(JSON.stringify(allTools), 'utf8') <= 17000, 'tools/list 总字节预算不可超')
  const resetTool = allTools.find(x => x.name === 'test_gate_reset')
  assert.ok(resetTool.inputSchema.properties.reason, 'test_gate_reset 应向主模型暴露 reason 参数')

  const res = await rt.handleMessage({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'test_gate_reset', arguments: { project_root: root, reason: '主模型已核实：2 个用例仅改名扩断言，用户同意重建基线' } },
  })
  assert.ok(!res.result?.isError, 'test_gate_reset 调用不应报错: ' + JSON.stringify(res))
  const payload = JSON.parse(res.result.content[0].text)
  assert.ok(payload.removed.includes('protection'), '应清除旧保护基线')
  assert.equal(payload.resolvedDriftCount >= 1, true, '应同步闭环该基线关联的偏离告警')
  assert.equal(protectionFor(root), null)
  const hist = listProtectionHistory(root)
  assert.ok(hist.length >= 1, '旧基线必须先归档到 protection-history')

  const afterStore = JSON.parse(fs.readFileSync(alertsFile, 'utf8'))
  const targetAlert = afterStore.alerts.find(a => a.reason === 'coverage-reduced')
  assert.notEqual(['sent', 'active', 'in-review'].includes(targetAlert.status), true, '原告警不得继续保持未闭环状态')
  assert.match(targetAlert.resolutionNote || '', /改名扩断言/)
})

test('描述文案准确性：test_gate_run 不再误导「更新保护基线」', () => {
  const src = fs.readFileSync(new URL('../../e2e-suite/mcp/runtime.mjs', import.meta.url), 'utf8')
  assert.ok(!src.includes('执行完整门禁判定并更新基线/绿史/脏标记'), 'test_gate_run 描述不应声称会更新基线')
})
