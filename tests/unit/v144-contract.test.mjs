import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import * as GC from '../../e2e-suite/lib/gate-core.mjs'
import * as PS from '../../e2e-suite/lib/project-store.mjs'
import * as L5 from '../../e2e-suite/lib/l5-assets.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { gateModelConfig, configureGateModel } from '../../e2e-suite/lib/gate-model.mjs'

const cleanEnv = (extra = {}) => {
  const env = { ...process.env }
  for (const k of ['ZCODE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'E2E_SUITE_HOST', 'CI']) delete env[k]
  return { ...env, ...extra }
}

// ── 规范 1：唯一触发入口 runGate（静态守卫，白名单内禁止裸跑测试） ──
test('规范 1：除白名单外，e2e-suite 源码不得绕过 runGate 自行 spawn 测试命令', () => {
  const whitelist = new Set(['gate-core.mjs', 'evidence.mjs', 'behavior-probe.mjs', 'test-safety.mjs', 'method-evidence.mjs'])
  const dirs = ['e2e-suite/lib', 'e2e-suite/hooks', 'e2e-suite/mcp']
  const offenders = []
  function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name)
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(full); continue }
      if (!/\.(mjs|cjs|py)$/.test(e.name)) continue
      if (whitelist.has(e.name)) continue
      const text = fs.readFileSync(full, 'utf8')
      // 查找 spawn/exec 中直接带 pytest / --test / vitest / jest 的调用
      const lines = text.split('\n')
      lines.forEach((line, idx) => {
        if (/(?:spawnSync|execFileSync|execSync|spawn|execFile)\s*\([^)]*(?:['"]pytest['"]|['"]--test['"]|['"]vitest['"]|['"]jest['"])/.test(line)) {
          offenders.push(`${full}:${idx + 1}`)
        }
      })
    }
  }
  for (const d of dirs) walk(d)
  assert.deepEqual(offenders, [], `发现绕过 runGate 的裸测试命令执行：${offenders.join(', ')}`)
})

// ── 规范 2：包装脚本识别为 node-test，不触发 runner-changed ──
test('规范 2：node tools/run-tests.mjs 包装脚本识别为 node-test，与 node --test 基线兼容不触发 runner-changed', t => {
  const wrapper = "import { spawnSync } from 'node:child_process'; const r = spawnSync(process.execPath, ['--test', 'tests/a.test.mjs'], { stdio: 'inherit' }); process.exit(r.status ?? 1)\n"
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node tools/run-tests.mjs' } }),
    'tools/run-tests.mjs': wrapper,
    'app.mjs': 'export const v = 1\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { v } from '../app.mjs'; test('works', () => assert.equal(v, 1))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const plan = GC.detect(root)
  assert.equal(plan.runner, 'node-test', `包装脚本应识别为 node-test，实际 ${plan.runner}`)

  // 建立 node-test 保护基线后，改回包装脚本再跑手动运行不得报 runner-changed
  const prep = GC.runGate(root, { prepare: true, env: cleanEnv() })
  assert.equal(prep.decision, 'pass', JSON.stringify(prep))
  fs.writeFileSync(path.join(root, 'app.mjs'), 'export const v = 1 // touch\n')
  const r = GC.runGate(root, { force: true, full: true, env: cleanEnv() })
  assert.notEqual(r.reason, 'runner-changed', JSON.stringify(r))
  assert.equal(r.decision, 'pass', JSON.stringify(r))
})

test('规范 2b：真发生运行器类型变化时 messages/nextAction 完整落盘到 runDetail，且手动运行不被静默卡死', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'app.mjs': 'export const v = 1\n',
    'tests/a.test.mjs': "import test from 'node:test'; test('a', () => {})\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const prep = GC.runGate(root, { prepare: true, env: cleanEnv() })
  assert.equal(prep.decision, 'pass', JSON.stringify(prep))

  // 把 package.json test 改成非 node 测试（如 python 脚本占位退出 0 但非 TAP），制造真 generic 变更
  fs.writeFileSync(path.join(root, 'custom.mjs'), "console.log('hello custom')\n")
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node custom.mjs' } }))
  const r = GC.runGate(root, { force: true, full: true, env: cleanEnv() })
  assert.notEqual(r.reason, 'runner-changed', '手动「运行全部测试」不应只返回静默拒跑的 runner-changed 而无运行结果')
  assert.ok(Array.isArray(r.messages) && r.messages.length > 0, '结果应包含可读 messages')
  if (r.runId) {
    const d = PS.runDetail(root, r.runId)
    assert.ok(Array.isArray(d.messages) && d.messages.length > 0, `runDetail.messages 不得丢失：${JSON.stringify(d)}`)
  }
})

// ── 规范 4：运行记录轮转默认上限 200 ──
test('规范 4：appendRun 默认只保留最新 200 条运行记录（可配置 E2E_SUITE_MAX_RUNS）', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'runs-home-'))
  const oldHome = process.env.E2E_SUITE_HOME
  process.env.E2E_SUITE_HOME = base
  t.after(() => { if (oldHome === undefined) delete process.env.E2E_SUITE_HOME; else process.env.E2E_SUITE_HOME = oldHome; fs.rmSync(base, { recursive: true, force: true }) })
  const root = path.join(base, 'proj')
  fs.mkdirSync(root, { recursive: true })
  for (let i = 0; i < 225; i++) PS.appendRun(root, 's1', { decision: 'pass', reason: 'green', testResult: 'passed' })
  const dir = path.join(PS.projectDir(root), 'runs')
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'))
  assert.ok(files.length <= 200, `默认轮转后最多 200 条，当前 ${files.length}`)
})

// ── 基线历史归档与详情查询 ──
test('基线历史：替换/重置保护基线会归档旧版本，baseline_history 与 baseline_detail 可查且用例带状态', t => {
  assert.equal(typeof PS.listProtectionHistory, 'function', 'listProtectionHistory 应已实现')
  assert.equal(typeof PS.protectionDetail, 'function', 'protectionDetail 应已实现')
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  PS.publishProtection(root, { commit: 'a'.repeat(40), runner: 'node-test', cases: ['c1', 'c2'], failing: ['c1'], total: 2, skipped: 0 })
  PS.publishProtection(root, { commit: 'b'.repeat(40), runner: 'node-test', cases: ['c2', 'c3'], failing: [], total: 2, skipped: 0 }, { overwrite: true })
  const hist = PS.listProtectionHistory(root)
  assert.equal(hist.length, 1, '替换一次后历史归档中应有 1 份旧基线')
  assert.equal(hist[0].cases.length, 2)
  assert.equal(hist[0].reason, 'replaced')

  PS.resetProtection(root)
  const hist2 = PS.listProtectionHistory(root)
  assert.equal(hist2.length, 2)
  assert.equal(hist2[0].reason, 'reset', '最新一条归档应是 reset')
  assert.equal(PS.protectionFor(root), null)

  const curDetail = PS.protectionDetail(root, null)
  assert.equal(curDetail, null)
  const archived = PS.protectionDetail(root, hist2.find(h => h.failing?.length === 1).historyId)
  assert.equal(archived.total, 2)
  assert.ok(Array.isArray(archived.caseDetails) && archived.caseDetails.length === 2)
  assert.equal(archived.caseDetails.find(x => x.name === 'c1').status, 'failing')
})

// ── L5 误登记缺陷清理 ──
test('误登记缺陷可通过 dismiss_defect 移除，不被登记候选阻塞', async t => {
  assert.equal(typeof L5.dismissDefect, 'function', 'dismissDefect 应已实现')
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  const { defect } = L5.reportDefect(root, { summary: '误登记测试缺陷', module: '.', source: 'test' })
  assert.ok(defect.id)
  const res = L5.dismissDefect(root, defect.id, { reason: '用户确认是误登记' })
  assert.equal(res.ok, true)
  assert.equal(L5.l5Summary(root).defects.some(d => d.id === defect.id), false, '已忽略缺陷不应再出现在活动缺陷列表中')
})

// ── 测试用例资产列表与源码片段接口 ──
test('测试用例资产接口：返回保护基线/项目用例合并列表，可获取指定用例源码片段', async t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/cart.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('cart adds items', () => {\n  assert.equal(1 + 1, 2);\n});\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  PS.publishProtection(root, { commit: 'a'.repeat(40), runner: 'node-test', cases: ['cart adds items'], failing: [], total: 1, skipped: 0 })

  const service = createProjectService('sess-v144', { defaultView: 'full' })
  service.bind([root])
  const binding = service.call('project_overview').project.binding
  const list = service.call('modules_manage', { binding, action: 'test_cases' })
  assert.ok(Array.isArray(list.items), JSON.stringify(list))
  const row = list.items.find(x => x.name === 'cart adds items')
  assert.ok(row, '测试用例资产列表中应包含项目里的 test 用例')
  assert.equal(row.protected, true)
  assert.match(row.file, /cart\.test\.mjs$/)

  const detail = service.call('modules_manage', { binding, action: 'test_case_detail', name: row.name, file: row.file })
  assert.ok(detail.snippet && detail.snippet.includes('cart adds items'), `源码片段应包含该测试用例代码：${JSON.stringify(detail)}`)
  assert.match(detail.file, /cart\.test\.mjs$/)
  // 越界路径拒绝
  assert.throws(() => service.call('modules_manage', { binding, action: 'test_case_detail', name: 'x', file: '../../package.json' }))
})

// ── 模型配置 recentAnalyses 不暴露给前端；后端 analyze 保留给冻结测试 ──
test('分析模型：gateModelConfig 默认不再附带 recentAnalyses 噪音字段，后端 analyze 工具仍可用', t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  configureGateModel(root, { scope: 'project', enabled: true, provider: 'openai-compatible', authMode: 'api-key', baseUrl: 'https://api.example.com/v1', model: 'm1', apiKey: 'sk-test-key-12345' })
  const cfg = gateModelConfig(root)
  assert.equal('recentAnalyses' in cfg, false, `gateModelConfig 不应再返回 recentAnalyses：${Object.keys(cfg).join(',')}`)
})

// ── 面板 UI 契约静态断言（对应第十章/十一章/十二章） ──
test('面板 UI 契约：25 根柱图自适应、真分页、L0-L5 点击切换、基线弹窗、模型入口收敛、任务方案 A、全局 .fold-main/.fold-sub', () => {
  const html = fs.readFileSync('e2e-suite/mcp/project.html', 'utf8')
  // 1. 柱状图 25 次自适应
  assert.match(html, /25\s*次|slice\(0,\s*25\)/, '柱状图窗口应为 25 次')
  // 2. 运行记录真分页（不再有“加载更多”按钮）
  assert.equal(html.includes('id="more" hidden>加载更多'), false, '不应再使用无限追加的「加载更多」按钮')
  // 3. 任务标签移除（方案 A）
  assert.equal(html.includes('id="tab-task"'), false, '应移除独立的「任务」标签页')
  // 4. 模型测试分析与最近分析记录移除
  assert.equal(html.includes('输入问题快速测试分析'), false, '应删除「输入问题快速测试分析」输入框')
  assert.equal(html.includes('最近分析记录'), false, '应删除「最近分析记录」折叠块')
  // 5. 运行详情与统计区的分析模型按钮移除
  assert.equal(html.includes('分析模型辅助解读'), false, '应删除运行详情里的「分析模型辅助解读」块')
  assert.equal(html.includes('让分析模型汇总原因'), false, '应删除统计区的「让分析模型汇总原因」按钮')
  assert.equal(html.includes('用分析模型分析此缺陷'), false, '应删除缺陷卡里的「用分析模型分析此缺陷」按钮')
  // 6. 手动登记缺陷移除
  assert.equal(html.includes('id="toggleReportDefect"'), false, '应删除「手动登记缺陷」按钮')
  // 7. 基线详情弹窗、环境状态卡、统一折叠样式类
  assert.ok(html.includes('id="baselineDialog"'), '应有基线信息弹窗 #baselineDialog')
  assert.ok(html.includes('运行环境与连接状态'), '应有「运行环境与连接状态」折叠卡')
  assert.ok(html.includes('fold-main') && html.includes('fold-sub'), '应有统一的 .fold-main / .fold-sub 折叠样式类')
})

test('基线防覆盖契约：未显式指定 overwrite 时重复 publishProtection 不得覆盖现有保护基线', t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  PS.publishProtection(root, { commit: 'a'.repeat(40), runner: 'node-test', cases: ['c1'], failing: [], total: 1, skipped: 0 })
  assert.throws(() => PS.publishProtection(root, { commit: 'b'.repeat(40), runner: 'node-test', cases: ['c2'], failing: [], total: 1, skipped: 0 }), /已变化/)
  assert.deepEqual(PS.protectionFor(root).cases, ['c1'])
  assert.equal(PS.listProtectionHistory(root).length, 0, '未发生替换时不应产生替换归档')
})
