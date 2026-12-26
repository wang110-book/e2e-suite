import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import {
  configureGateModel, gateModelConfig, testGateModelConnection, analyzeWithGateModel, invokeStructuredModel,
} from '../../e2e-suite/lib/gate-model.mjs'
import { reviewRun, runDetail } from '../../e2e-suite/lib/project-store.mjs'
import { appendRun } from '../../e2e-suite/lib/project-store.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import * as QA from '../../e2e-suite/lib/qa-assistant.mjs'

test('QA 模块提供复核建议、自动复核与原因汇总入口', () => {
  assert.equal(typeof QA.suggestRunReview, 'function', 'suggestRunReview 应已实现')
  assert.equal(typeof QA.maybeAutoReviewRun, 'function', 'maybeAutoReviewRun 应已实现')
  assert.equal(typeof QA.summarizeRunReasons, 'function', 'summarizeRunReasons 应已实现')
})

function jsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    body: null,
    text: async () => JSON.stringify(payload),
  }
}

test('模型参数扩展：0=不限每日次数、maxInputChars 支持到 128000、reasoningEffort 按提供商映射', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))

  // maxCallsPerDay = 0 表示不限次数
  let cfg = configureGateModel(root, {
    enabled: true, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://api.example.com/v1', model: 'm1', apiKey: 'sk-test-1234567890',
    maxCallsPerDay: 0, maxInputChars: 128000, reasoningEffort: 'high',
  })
  assert.equal(cfg.maxCallsPerDay, 0)
  assert.equal(cfg.maxInputChars, 128000)
  assert.equal(cfg.reasoningEffort, 'high')

  // 不限次数时即使已调用 25 次也不应触发 daily-budget-exceeded
  const bodies = []
  const fetchImpl = async (url, init) => {
    bodies.push({ url, body: JSON.parse(init.body) })
    return jsonResponse({ choices: [{ message: { content: 'OK' } }] })
  }
  for (let i = 0; i < 25; i++) {
    const r = await analyzeWithGateModel(root, { prompt: 'hi ' + i, fetchImpl })
    assert.equal(r.ok, true, JSON.stringify(r))
  }

  // OpenAI 兼容传 reasoning_effort
  assert.equal(bodies.at(-1).body.reasoning_effort, 'high')

  // Anthropic 映射 thinking 且保证 max_tokens > budget_tokens
  configureGateModel(root, { provider: 'anthropic', reasoningEffort: 'low', maxOutputTokens: 256 })
  await analyzeWithGateModel(root, { prompt: 'claude', fetchImpl })
  assert.equal(bodies.at(-1).body.thinking.type, 'enabled')
  assert.ok(bodies.at(-1).body.max_tokens > bodies.at(-1).body.thinking.budget_tokens, JSON.stringify(bodies.at(-1).body))

  // Gemini 映射 generationConfig.thinkingConfig
  configureGateModel(root, { provider: 'gemini', reasoningEffort: 'medium' })
  const gFetch = async (url, init) => { bodies.push({ url, body: JSON.parse(init.body) }); return jsonResponse({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }) }
  await analyzeWithGateModel(root, { prompt: 'gemini', fetchImpl: gFetch })
  assert.ok(bodies.at(-1).body.generationConfig.thinkingConfig, JSON.stringify(bodies.at(-1).body))

  // inherit reasoningEffort 恢复默认（不传）
  cfg = configureGateModel(root, { inherit: ['reasoningEffort'] })
  assert.equal(cfg.reasoningEffort, '')
  await analyzeWithGateModel(root, { prompt: 'default effort', fetchImpl })
  assert.equal(bodies.at(-1).body.reasoning_effort, undefined)

  // 超出范围与非法推理强度拒绝
  assert.throws(() => configureGateModel(root, { maxInputChars: 128001 }), /maxInputChars/)
  assert.throws(() => configureGateModel(root, { reasoningEffort: 'ultra' }), /reasoningEffort/)
  assert.throws(() => configureGateModel(root, { maxCallsPerDay: -1 }), /maxCallsPerDay/)
})

test('连接测试安全边界：draft.baseUrl 与已存密钥来源地址不一致时，绝不自动借用已存密钥', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => {
    fs.rmSync(path.join(process.env.E2E_SUITE_HOME, 'global'), { recursive: true, force: true })
    cleanup(root)
  })
  configureGateModel(root, {
    scope: 'project', enabled: false, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://real-provider.example.com/v1', model: 'm1', apiKey: 'sk-saved-secret-987654',
  })

  let called = 0
  const spyFetch = async () => { called++; return jsonResponse({ choices: [{ message: { content: 'OK' } }] }) }

  // 1. 改了 baseUrl 但没填新 key：拒绝借用旧 key
  const leaked = await testGateModelConnection(root, {
    draft: { scope: 'project', baseUrl: 'http://127.0.0.1:9999/v1', model: 'm1' },
    fetchImpl: spyFetch,
  })
  assert.equal(leaked.ok, false)
  assert.equal(called, 0, '地址不一致时绝不能发出携带已存密钥的请求')
  assert.match(leaked.error, /密钥|Base URL|baseUrl|重新输入/)

  // 2. 不改地址（省略 baseUrl）：仍可用已存密钥在未启用状态下测试
  const savedOk = await testGateModelConnection(root, {
    draft: { scope: 'project', model: 'm1' },
    fetchImpl: async (url, init) => {
      called++
      assert.equal(url, 'https://real-provider.example.com/v1/chat/completions')
      assert.equal(init.headers.authorization, 'Bearer sk-saved-secret-987654')
      return jsonResponse({ choices: [{ message: { content: 'OK' } }] })
    },
  })
  assert.equal(savedOk.ok, true, JSON.stringify(savedOk))
  assert.equal(called, 1)

  // 3. 改了 baseUrl 但用户显式输入新 apiKey：允许测试新组合
  const explicitOk = await testGateModelConnection(root, {
    draft: { scope: 'project', baseUrl: 'http://127.0.0.1:9998/v1', model: 'm1', apiKey: 'sk-new-key-123456' },
    fetchImpl: async (url, init) => {
      called++
      assert.equal(init.headers.authorization, 'Bearer sk-new-key-123456')
      return jsonResponse({ choices: [{ message: { content: 'OK' } }] })
    },
  })
  assert.equal(explicitOk.ok, true)
  assert.equal(called, 2)
})

test('短密钥预览不回显完整原文，legacy 配额计数不重复相加', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  const cfg = configureGateModel(root, { scope: 'project', apiKey: 'ABCDEF7', baseUrl: 'https://x.example.com', model: 'm' })
  assert.ok(cfg.secrets.project.apiKeyPreview === '***' || !cfg.secrets.project.apiKeyPreview.replace('***', '').includes('ABCDEF7'))
  assert.equal(cfg.secrets.project.apiKeyPreview, '***')
})

test('分析模型复核建议预填 + 仅模型来源复核允许人工二次改判（人工结论仍不可改）', async t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/a.test.mjs': "import test from 'node:test'; test('a', () => { throw new Error('fail') })\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const run = appendRun(root, 's1', { decision: 'block', reason: 'strict-failures', testResult: 'failed', scope: 'full', module: '.', failing: ['a'], tail: 'Error: fail', runner: 'node-test' })

  configureGateModel(root, {
    scope: 'project', enabled: true, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://api.example.com/v1', model: 'm1', apiKey: 'sk-test-1234567890',
    dataScope: 'diff-and-errors',
  })

  // 1. 模型建议预填：返回结构化建议但不直接落库
  const suggestion = await QA.suggestRunReview(root, run.id, {
    fetchImpl: async () => jsonResponse({ choices: [{ message: { content: '```json\n{"verdict":"false-block","note":"测试文件未改动，疑似抖动拦截"}\n```' } }] }),
  })
  assert.equal(suggestion.ok, true)
  assert.equal(suggestion.source, 'model')
  assert.equal(suggestion.verdict, 'false-block')
  assert.ok(suggestion.note.length >= 4)
  assert.equal(runDetail(root, run.id).review, undefined, '建议预填不得自动写入复核结论')

  // 2. 人工写入自己的复核后不可修改
  reviewRun(root, run.id, 'confirmed', '确认失败')
  assert.throws(() => reviewRun(root, run.id, 'false-block', '想改'), /已有复核结论/)

  // 3. 模型来源复核写入带 source='gate-model'，随后允许人工覆盖并保留覆盖审计
  const autoRoot = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(autoRoot))
  const autoRun = appendRun(autoRoot, 's1', { decision: 'block', reason: 'new-failures', testResult: 'failed', scope: 'full', module: '.', failing: ['b'], runner: 'node-test' })
  // 通过内部/服务入口写入模型复核
  reviewRun(autoRoot, autoRun.id, 'false-block', '模型判断疑似误拦', { source: 'gate-model' })
  assert.equal(runDetail(autoRoot, autoRun.id).review.source, 'gate-model')
  // 人工覆盖模型复核
  reviewRun(autoRoot, autoRun.id, 'confirmed', '人工核实是真实回归')
  const afterHuman = runDetail(autoRoot, autoRun.id).review
  assert.equal(afterHuman.verdict, 'confirmed')
  assert.equal(afterHuman.source, undefined, '人工覆盖后应视为人工结论')
  assert.equal(afterHuman.overridden.verdict, 'false-block')
  // 人工结论不可再改
  assert.throws(() => reviewRun(autoRoot, autoRun.id, 'false-block', '再次修改'), /已有复核结论/)

  // 4. 自动复核默认关闭；即使开启也绝不自动写入 missed / false-green（防污染缺陷库）
  configureGateModel(root, { autoTriggers: { autoReview: false } })
  assert.equal(gateModelConfig(root).autoTriggers.autoReview, false)
  const modelAutoTrigger = configureGateModel(root, { autoTriggers: { autoReview: true } })
  assert.equal(modelAutoTrigger.autoTriggers.autoReview, true)

  configureGateModel(root,{dataScope:'diff-and-errors'})
  const autoRun2 = appendRun(root, 's1', { tail:'AssertionError: c', decision: 'block', reason: 'strict-failures', testResult: 'failed', scope: 'full', module: '.', failing: ['c'], runner: 'node-test' })
  const dangerousAuto = await QA.maybeAutoReviewRun(root, autoRun2.id, {
    force: true, // 在测试中直接调用执行函数
    fetchImpl: async () => jsonResponse({ choices: [{ message: { content: '{"verdict":"false-green","note":"模型猜测漏测"}' } }] }),
  })
  assert.equal(dangerousAuto.applied, false, '模型自动复核不允许直接判 missed/false-green')
  assert.equal(runDetail(root, autoRun2.id).review, undefined)

  const safeAuto = await QA.maybeAutoReviewRun(root, autoRun2.id, {
    force: true,
    fetchImpl: async () => jsonResponse({ choices: [{ message: { content: '{"verdict":"confirmed","note":"断言确实失败，确认拦截有效"}' } }] }),
  })
  assert.equal(safeAuto.applied, true)
  assert.equal(runDetail(root, autoRun2.id).review.verdict, 'confirmed')
  assert.equal(runDetail(root, autoRun2.id).review.source, 'gate-model')
})

test('MCP 层支持 reason 过滤运行记录与 qa_assist 复核建议/原因汇总入口', async t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/a.test.mjs': "import test from 'node:test'; test('a', () => {})\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const service = createProjectService('sess-r', { defaultView: 'full' })
  service.bind([root])
  const overview = service.call('project_overview')
  const binding = overview.project.binding

  // 造几条不同 reason 的运行记录
  appendRun(root, 'sess-r', { decision: 'unevaluated', reason: 'test-timeout', testResult: 'unknown', scope: 'full', module: '.', runner: 'node-test' })
  appendRun(root, 'sess-r', { decision: 'unevaluated', reason: 'test-timeout', testResult: 'unknown', scope: 'full', module: '.', runner: 'node-test' })
  appendRun(root, 'sess-r', { decision: 'block', reason: 'frozen-test', testResult: 'passed', scope: 'full', module: '.', runner: 'node-test' })

  const timeoutRuns = service.call('runs_list', { binding, reason: 'test-timeout' })
  assert.equal(timeoutRuns.items.length, 2, JSON.stringify(timeoutRuns))

  const ov2 = service.call('project_overview')
  assert.ok(Array.isArray(ov2.reasonBreakdown), 'project_overview 应提供 reasonBreakdown')
  const timeoutGroup = ov2.reasonBreakdown.find(g => g.reason === 'test-timeout')
  assert.ok(timeoutGroup && timeoutGroup.count === 2, JSON.stringify(ov2.reasonBreakdown))

  // qa_assist 汇总原因：模型未开启时返回本地分组与降级说明，不报错
  const summary = await service.call('qa_assist', { binding, action: 'summarize_runs' })
  assert.ok(summary && (summary.summary || Array.isArray(summary.groups)), JSON.stringify(summary))
})

test('分析模型默认值、推理截断诊断与 Route A 真实证据分流', async t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'src/price.mjs': 'export const price = n => n * 0.9\n',
    'tests/a.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { price } from '../src/price.mjs'\ntest('discount check', () => { assert.equal(price(100), 90) })\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  const defaults = gateModelConfig(root)
  assert.equal(defaults.maxOutputTokens, 2048)
  assert.equal(defaults.timeoutMs, 300000)

  configureGateModel(root, {
    scope: 'project', enabled: true, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://api.example.com/v1', model: 'm-reason', apiKey: 'sk-test-1234567890',
    dataScope: 'diff-and-errors', allowReviewDiff:true, allowReviewTests:true, reasoningEffort: 'medium',
  })

  // Route 1a: unevaluated + passed (large-change) 无 diff 时 0ms 本地返回，拒绝 false-green
  const unevalPass = appendRun(root, 's1', {
    decision: 'unevaluated', reason: 'large-change', testResult: 'passed',
    scope: 'full', trigger: 'stop', durationMs: 12000, module: '.', runner: 'node-test',
    changedFiles: ['src/price.mjs'],
    messages: ['轻量交付证据不足，请使用完整任务流程核对需求与保护范围。'],
  })
  assert.throws(() => reviewRun(root, unevalPass.id, 'false-green', '不应允许'), /复核结论或备注无效/)
  let shouldNotCall = 0
  const r1 = await QA.suggestRunReview(root, unevalPass.id, {
    fetchImpl: async () => { shouldNotCall++; throw Error('should not call model') },
  })
  assert.equal(shouldNotCall, 0)
  assert.equal(r1.reason, 'rule-determined')
  assert.match(r1.note, /轻量交付证据不足/)

  // Route 1b: unevaluated + test-timeout 始终走本地规则 0ms
  const timeoutRun = appendRun(root, 's1', {
    decision: 'unevaluated', reason: 'test-timeout', testResult: 'unknown',
    scope: 'full', trigger: 'stop', durationMs: 30000, module: '.', runner: 'node-test',
    changedFiles: ['src/price.mjs'],
  })
  const rTimeout = await QA.suggestRunReview(root, timeoutRun.id, {
    fetchImpl: async () => { shouldNotCall++; throw Error('should not call model') },
  })
  assert.equal(shouldNotCall, 0)
  assert.equal(rTimeout.reason, 'rule-determined')

  // Route 2a: clean pass without changedFiles/diff -> insufficient-evidence, 不空跑模型
  const emptyGreen = appendRun(root, 's1', {
    decision: 'pass', reason: 'green', testResult: 'passed',
    scope: 'full', trigger: 'manual', durationMs: 1000, module: '.', runner: 'node-test',
    changedFiles: [],
  })
  const r2a = await QA.suggestRunReview(root, emptyGreen.id, {
    fetchImpl: async () => { shouldNotCall++; throw Error('should not call model') },
  })
  assert.equal(shouldNotCall, 0)
  assert.equal(r2a.reason, 'insufficient-evidence')

  // Route 2b: clean pass WITH real git diff -> 把真实 diff 喂给模型，支持返回 false-green/missed/confirmed
  fs.writeFileSync(path.join(root, 'tests/a.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('discount check', () => { assert.ok(true) })\n")
  const captured = []
  const diffGreen = appendRun(root, 's1', {
    reviewSnapshot: QA.captureReviewSnapshot(root,root,['tests/a.test.mjs']),
    decision: 'pass', reason: 'green', testResult: 'passed',
    scope: 'full', trigger: 'manual', durationMs: 1000, module: '.', runner: 'node-test',
    changedFiles: ['tests/a.test.mjs'],
  })
  const r2b = await QA.suggestRunReview(root, diffGreen.id, {
    fetchImpl: async (_url, init) => {
      captured.push(JSON.parse(init.body))
      return jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: '{"verdict":"false-green","note":"断言被弱化为 assert.ok(true)"}' } }] })
    },
  })
  assert.equal(r2b.ok, true)
  assert.equal(r2b.verdict, 'false-green')
  assert.deepEqual(r2b.evidenceUsed, ['git-diff'])
  assert.match(captured[0].messages[1].content, /assert\.ok\(true\)/)
  assert.match(captured[0].messages[1].content, /assert\.equal\(price\(100\), 90\)/)

  // Route 2c: unevaluated + large-change WITH real git diff -> 调用模型审计 diff，提示词强调 unevaluated/large-change
  const largeWithDiff = appendRun(root, 's1', {
    reviewSnapshot: QA.captureReviewSnapshot(root,root,['tests/a.test.mjs']),
    decision: 'unevaluated', reason: 'large-change', testResult: 'passed',
    scope: 'full', trigger: 'stop', durationMs: 12000, module: '.', runner: 'node-test',
    changedFiles: ['tests/a.test.mjs'],
    messages: ['轻量交付证据不足，请使用完整任务流程核对需求与保护范围。'],
  })
  const rLarge = await QA.suggestRunReview(root, largeWithDiff.id, {
    fetchImpl: async (_url, init) => {
      captured.push(JSON.parse(init.body))
      return jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: '{"verdict":"missed","note":"改动较大，断言被弱化需补测"}' } }] })
    },
  })
  assert.equal(rLarge.ok, true)
  assert.equal(rLarge.verdict, 'missed')
  assert.deepEqual(rLarge.evidenceUsed, ['git-diff'])
  assert.match(captured.at(-1).messages[0].content, /unevaluated \/ large-change/)

  // Route 2d: unevaluated + coverage-reduced WITH real error-tail & failing test snippet -> 调用模型定位缺失原因
  const covRun = appendRun(root, 's1', {
    reviewSnapshot: QA.captureReviewSnapshot(root,root,[]),
    decision: 'unevaluated', reason: 'coverage-reduced', testResult: 'unknown',
    scope: 'full', trigger: 'manual', durationMs: 5000, module: '.', runner: 'node-test',
    failing: ['discount check'],
    changedFiles: [],
    attempts: [{ stage: 'test', status: 1, timing: { elapsedMs: 4800 }, tail: 'SyntaxError: Unexpected token' }],
  })
  const rCov = await QA.suggestRunReview(root, covRun.id, {
    fetchImpl: async (_url, init) => {
      captured.push(JSON.parse(init.body))
      return jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: '{"verdict":"confirmed","note":"tests/a.test.mjs 语法错误导致受保护用例未跑完"}' } }] })
    },
  })
  assert.equal(rCov.ok, true)
  assert.equal(rCov.verdict, 'confirmed')
  assert.deepEqual(rCov.evidenceUsed.sort(), ['error-tail', 'test-snippet'])
  assert.match(captured.at(-1).messages[0].content, /coverage-reduced/)
  assert.doesNotMatch(captured.at(-1).messages[0].content, /false-block/)

  // Route 3: block run carries error-tail + failing test snippet + git-diff + reasoning-token-exhausted check
  const blockRun = appendRun(root, 's1', {
    reviewSnapshot: QA.captureReviewSnapshot(root,root,['tests/a.test.mjs']),
    decision: 'block',
    reason: 'strict-failures',
    testResult: 'failed',
    scope: 'full',
    trigger: 'manual',
    durationMs: 12000,
    module: '.',
    runner: 'node-test',
    failing: ['discount check'],
    changedFiles: ['tests/a.test.mjs'],
    protection: { total: 1, failing: [] },
    attempts: [{ stage: 'test', status: 1, timing: { elapsedMs: 11800 }, tail: 'AssertionError: boom-from-attempt-tail' }],
  })
  const exhausted = await QA.suggestRunReview(root, blockRun.id, {
    fetchImpl: async (_url, init) => {
      captured.push(JSON.parse(init.body))
      return jsonResponse({
        choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: '思考中...' } }],
        usage: { completion_tokens: 2048, completion_tokens_details: { reasoning_tokens: 2048 } },
      })
    },
  })
  assert.equal(exhausted.ok, false)
  assert.equal(exhausted.reason, 'reasoning-token-exhausted')
  assert.ok(captured.at(-1).max_tokens >= 2560, 'reasoningEffort=medium 应抬高 openai-compatible max_tokens')
  assert.match(captured.at(-1).messages[1].content, /boom-from-attempt-tail/)
  assert.match(captured.at(-1).messages[1].content, /discount check/)
  assert.match(captured.at(-1).messages[1].content, /代码改动 Diff/)
  assert.match(captured.at(-1).messages[1].content, /失败用例源码片段/)

  // 空 reasoningEffort 不得下发 reasoning_effort 字段
  configureGateModel(root, { reasoningEffort: '' })
  const r3 = await QA.suggestRunReview(root, blockRun.id, {
    fetchImpl: async (_url, init) => {
      captured.push(JSON.parse(init.body))
      return jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: '{"verdict":"confirmed","note":"断言确实失败。"}' } }] })
    },
  })
  assert.equal(captured.at(-1).reasoning_effort, undefined)
  assert.deepEqual(r3.evidenceUsed.sort(), ['error-tail', 'git-diff', 'test-snippet'])
})
