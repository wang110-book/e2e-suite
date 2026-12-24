import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'

function gitHead(root) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
}

function setupL5Project(t, files, session = 'p5-main') {
  const root = tmpProject(files)
  t.after(() => cleanup(root))
  commitFixture(root)
  const service = createProjectService(session, { defaultView: 'full' })
  service.bind([root])
  const ov = service.call('project_overview')
  const binding = ov.project.binding
  const call = (name, args = {}) => service.call(name, { binding, ...args })
  const prep = call('baseline_prepare', { requirement: 'Phase 5 L5 baseline' })
  assert.equal(prep.decision, 'pass')
  const saved = call('settings_update', {
    operationId: randomUUID(),
    revision: call('settings_get').revision,
    patch: { level: 5, mode: 'autonomous', taskRepair: true, repairLimit: 3 },
  })
  assert.equal(saved.capabilities.level, 5)
  assert.equal(saved.capabilities.l5Assets, true)
  return { root, binding, call }
}

test('L5 验收 1-5：普通运行零额外调用、漏测重放捕获、重复归并、规则安全拒绝与生效、撤销不影响他项', t => {
  const files = {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'export.mjs': 'export function formatPath(p) { return p.replace(/\\\\/g, "/") }\n',
    'tests/export.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { formatPath } from '../export.mjs'",
      "test('basic ascii path', () => assert.equal(formatPath('a\\\\b'), 'a/b'))",
      '',
    ].join('\n'),
  }
  const { root, call } = setupL5Project(t, files, 'p5-a')
  const other = setupL5Project(t, files, 'p5-b')

  // 1) 普通任务成功，额外总结调用为零，无重复候选
  assert.deepEqual(call('project_overview',{view:'tasks'}).items,[])
  const normal = call('project_run', {})
  assert.equal(normal.decision, 'pass')
  let summary = call('l5_assets', { action: 'summary' })
  assert.equal(summary.extraSummaryCalls, 0)
  assert.equal(summary.candidatesTotal, 0)
  assert.equal(summary.defectsTotal, 0)

  // 制造缺陷提交与修复提交
  fs.writeFileSync(path.join(root, 'export.mjs'), 'export function formatPath(p) { return p.replace(/[^a-z0-9/]/gi, "") }\n')
  commitFixture(root)
  const bugCommit = gitHead(root)

  fs.writeFileSync(path.join(root, 'export.mjs'), 'export function formatPath(p) { return p.replace(/\\\\/g, "/").normalize("NFC") }\n')
  commitFixture(root)
  const fixedCommit = gitHead(root)

  // 2) 用户通过 run_review 上报漏测，自动登记缺陷；3) 重复上报自动归并
  const rev = call('run_review', { id: normal.runId, verdict: 'missed', note: '中文路径导出丢失字符' })
  assert.ok(rev.defectId)
  const dup = call('l5_assets', {
    action: 'report_defect',
    summary: '中文路径导出丢失字符',
    module: '.',
    source: 'user-recheck',
    bugCommit,
    fixedCommit,
  })
  assert.equal(dup.merged, true)
  assert.equal(dup.defect.id, rev.defectId)
  assert.equal(dup.defect.occurrences.length, 2)

  // 提出回归测试候选（未验证时拒绝应用）
  const regContent = [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { formatPath } from '../export.mjs'",
    "test('unicode chinese path preserved', () => assert.equal(formatPath('目录\\\\文件.txt'), '目录/文件.txt'))",
    '',
  ].join('\n')
  const proposed = call('l5_assets', {
    action: 'propose',
    kind: 'regression-test',
    defectId: rev.defectId,
    file: 'tests/unicode-export.test.mjs',
    testName: 'unicode chinese path preserved',
    content: regContent,
    bugCommit,
    fixedCommit,
  })
  assert.equal(proposed.candidate.status, 'candidate')
  const detail = {action:'summary',candidateId:proposed.candidate.id}
  assert.equal(call('l5_assets',detail).candidate.spec.content,regContent)
  assert.throws(()=>other.call('l5_assets',detail),/当前项目/)
  assert.equal(call('l5_assets',{action:'summary'}).candidates[0].spec,undefined)
  assert.throws(() => call('l5_assets', { action: 'apply', candidateId: proposed.candidate.id }), /verified|已重放验证/)

  // 隔离重放验证：bugCommit 失败并命中目标用例，fixedCommit 通过且常规入口发现
  const verified = call('l5_assets', { action: 'verify', candidateId: proposed.candidate.id })
  assert.equal(verified.verification.ok, true, JSON.stringify(verified.verification))
  assert.equal(verified.verification.bugFailed, true)
  assert.equal(verified.verification.fixedPassed, true)
  assert.equal(verified.verification.regularDiscovered, true)
  assert.equal(verified.candidate.status, 'verified')

  // 应用到项目并提交；新会话/普通门禁重现缺陷时立即拦截，无需阅读历史对话
  const applied = call('l5_assets', { action: 'apply', candidateId: proposed.candidate.id })
  assert.equal(applied.candidate.status, 'applied')
  assert.equal(fs.existsSync(path.join(root, 'tests/unicode-export.test.mjs')), true)
  commitFixture(root)

  fs.writeFileSync(path.join(root, 'export.mjs'), 'export function formatPath(p) { return p.replace(/[^a-z0-9/]/gi, "") }\n')
  const caught = runGate(root, { force: true, full: true, ci: true })
  assert.equal(caught.decision, 'block')
  assert.ok(caught.failing.some(name => name.includes('unicode chinese path preserved')), JSON.stringify(caught.failing))

  // 恢复修复版本（与 HEAD 内容一致，无需空提交）
  fs.writeFileSync(path.join(root, 'export.mjs'), 'export function formatPath(p) { return p.replace(/\\\\/g, "/").normalize("NFC") }\n')

  // 4) 选测规则缺样本不应用；漏覆盖拒绝；合法规则验证应用并在真实 runGate(affected) 中生效
  const missingRule = call('l5_assets', {
    action: 'propose',
    kind: 'selection-rule',
    module: 'export.mjs',
    targets: ['tests/unicode-export.test.mjs'],
    historyCases: [],
  })
  const missVerify = call('l5_assets', { action: 'verify', candidateId: missingRule.candidate.id })
  assert.equal(missVerify.verification.ok, false)
  assert.equal(missVerify.verification.reason, 'missing-samples')
  assert.equal(missVerify.candidate.status, 'candidate')

  const validRule = call('l5_assets', {
    action: 'propose',
    kind: 'selection-rule',
    module: 'export.mjs',
    targets: ['tests/unicode-export.test.mjs'],
    historyCases: [{ dirtyFiles: ['export.mjs'], expectedTargets: ['tests/unicode-export.test.mjs'] }],
  })
  const ruleVerified = call('l5_assets', { action: 'verify', candidateId: validRule.candidate.id })
  assert.equal(ruleVerified.verification.ok, true)
  call('l5_assets', { action: 'apply', candidateId: validRule.candidate.id })

  fs.writeFileSync(path.join(root, 'export.mjs'), 'export function formatPath(p) { return p.replace(/\\\\/g, "/") }\n')
  const affected = runGate(root, { force: true, full: false })
  // Both tests call export.mjs. Base selection requires a full run; L5 cannot shrink it.
  assert.equal(affected.scope, 'full')
  assert.equal(affected.evidence.total, 2)
  assert.equal(affected.decision, 'pass')

  // 5) 撤销已应用回归测试：文件移除、审计保留、项目 B 完全不受影响
  const reverted = call('l5_assets', { action: 'revert', candidateId: proposed.candidate.id })
  assert.equal(reverted.candidate.status, 'reverted')
  assert.equal(fs.existsSync(path.join(root, 'tests/unicode-export.test.mjs')), false)
  summary = call('l5_assets', { action: 'summary' })
  assert.equal(summary.appliedAssets, 1)
  assert.equal(summary.revertedAssets, 1)
  assert.equal(summary.replayCaptureRate, 1)
  assert.equal(summary.regularDiscoveryRate, 1)
  assert.ok(summary.audit.some(a => a.action === 'revert'))
  assert.equal(other.call('l5_assets', { action: 'summary' }).candidatesTotal, 0)
  assert.equal(other.call('l5_assets', { action: 'summary' }).activeSelectionRules, 0)
})

test('L5 修复提交仅有其他用例通过时不能证明候选已被执行', t => {
  const { root, call } = setupL5Project(t, {
    'package.json':'{"scripts":{"test":"node --test"}}',
    'price.mjs':'export const fixed = false',
    'tests/other.test.mjs':"import test from 'node:test';test('other',()=>{})",
  }, 'p5-skipped')
  const bugCommit = gitHead(root)
  fs.writeFileSync(path.join(root,'price.mjs'),'export const fixed = true')
  commitFixture(root)
  const {candidate} = call('l5_assets', {action:'propose',kind:'regression-test',
    file:'tests/price.test.mjs',testName:'price floor',bugCommit,fixedCommit:gitHead(root),
    content:"import test from 'node:test';import {fixed} from '../price.mjs';if(!fixed) test('price floor',()=>{throw Error('floor')})"})
  const {verification} = call('l5_assets',{action:'verify',candidateId:candidate.id})
  assert.equal(verification.bugFailed,true)
  assert.equal(verification.fixedPassed,true)
  assert.equal(verification.regularDiscovered,false)
  assert.equal(verification.ok,false)
  assert.throws(()=>call('l5_assets',{action:'apply',candidateId:candidate.id}),/已重放验证/)
})

test('gate_model 接入本地模拟 API：密钥脱敏、连接测试、预算限制与断连安全降级', async t => {
  const received = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      received.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw || '{}') })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ message: { content: '根因：路径过滤移除了非 ASCII 字符。建议保留 unicode 回归用例。' } }],
      }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  let closed = false
  t.after(() => { if (!closed) server.close() })

  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/ok.test.mjs': "import test from 'node:test'\ntest('ok', () => {})\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  const service = createProjectService('p5-model', { defaultView: 'full' })
  service.bind([root])
  const binding = service.call('project_overview').project.binding
  const call = (name, args = {}) => service.call(name, { binding, ...args })

  const configured = call('gate_model', {
    action: 'configure',
    scope: 'project',
    enabled: true,
    provider: 'openai-compatible',
    authMode: 'api-key',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    model: 'mock-gate-v1',
    apiKey: 'sk-local-mock-9876',
    dataScope: 'summary-only',
    maxCallsPerDay: 2,
    timeoutMs: 3000,
  })
  assert.equal(configured.hasApiKey, true)
  assert.equal(configured.apiKeyPreview, 'sk-***9876')
  assert.equal(JSON.stringify(configured).includes('sk-local-mock-9876'), false)

  const conn = await call('gate_model', { action: 'test_connection' })
  assert.equal(conn.ok, true)
  assert.equal(conn.status, 200)

  const ana = await call('gate_model', { action: 'analyze', prompt: '请分析 unicode 导出失败' })
  assert.equal(ana.ok, true)
  assert.equal(ana.callsToday, 2)
  assert.equal(ana.remainingCallsToday, 0)
  assert.equal(ana.gateVerdictUnchanged, true)
  assert.match(ana.analysis, /unicode/)
  assert.equal(received.at(-1).auth, 'Bearer sk-local-mock-9876')
  assert.equal(call('l5_assets', { action: 'summary' }).extraSummaryCalls, 1)

  // 超每日预算安全降级
  const over = await call('gate_model', { action: 'analyze', prompt: '第二次调用' })
  assert.equal(over.ok, false)
  assert.equal(over.degraded, true)
  assert.equal(over.error, 'daily-budget-exceeded')

  // 服务不可达时安全降级且不改变门禁判定
  call('gate_model', { action: 'configure', maxCallsPerDay: 5 })
  await new Promise(resolve => server.close(() => { closed = true; resolve() }))
  const down = await call('gate_model', { action: 'analyze', prompt: '服务断开' })
  assert.equal(down.ok, false)
  assert.equal(down.degraded, true)
  assert.equal(down.gateVerdictUnchanged, true)
})

test('gate_model 分层配置与密钥来源互不串写', t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'ok.test.mjs': "import test from 'node:test'; test('ok',()=>{})",
  })
  t.after(() => cleanup(root))
  const service = createProjectService()
  service.bind([root])
  const binding = service.call('project_overview', { view: 'projects' }).projects[0].binding
  const call = (args) => service.call('gate_model', { binding, ...args })

  call({ action: 'configure', scope: 'global', provider: 'openai-compatible', model: 'global-m', apiKey: 'sk-global-1111' })
  call({ action: 'configure', scope: 'project', model: 'proj-m', maxCallsPerDay: 9 })
  const cfg = call({ action: 'get' })
  assert.equal(cfg.model, 'proj-m')
  assert.equal(cfg.layers.global.model, 'global-m')
  assert.equal(cfg.layers.project.model, 'proj-m')
  assert.equal(cfg.layers.global.maxCallsPerDay, undefined)
  assert.equal(cfg.layers.project.maxCallsPerDay, 9)
  assert.equal(cfg.secrets.global.hasApiKey, true)
  assert.equal(cfg.secrets.project.hasApiKey, false)
  assert.equal(cfg.apiKeySource, 'global')
  assert.throws(() => call({action:'configure',inherit:['apiKey']}),/继承字段/)
  assert.throws(() => call({action:'configure',inherit:['model'],model:'bad'}),/冲突/)
  assert.throws(() => call({action:'configure',apiKey:' ',model:'bad'}),/apiKey/)
  assert.equal(call({action:'get'}).model, 'proj-m')
  const restored = call({action:'configure', inherit:['model','maxCallsPerDay']})
  assert.equal(restored.model,'global-m')
  assert.equal(restored.sources.model,'global')
  assert.equal(restored.maxCallsPerDay,restored.layers.defaults.maxCallsPerDay)
  assert.deepEqual(restored.layers.project,{})
  const host = call({action:'configure',authMode:'authorized-host'})
  assert.equal(host.hasApiKey,false)
  assert.equal(host.apiKeyPreview,null)
  assert.equal(host.secrets.global.hasApiKey,true)
  call({action:'configure',scope:'project',baseUrl:'https://example.org',model:'only-here'})
  assert.throws(() => call({action:'configure',scope:'global',enabled:true}),/baseUrl/)
})
