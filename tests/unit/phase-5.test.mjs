import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmpProject, cleanup } from '../harness/project.mjs'
import { capabilities } from '../../e2e-suite/lib/project-store.mjs'
import { reportDefect, proposeCandidate, evaluateSelectionRule, l5Summary } from '../../e2e-suite/lib/l5-assets.mjs'
import { configureGateModel, gateModelConfig, analyzeWithGateModel } from '../../e2e-suite/lib/gate-model.mjs'

test('L5 能力门控：仅在自主模式+任务修复+正预算+保护基线下解锁，共享配置不可越权提升', () => {
  const base = { level: 5, mode: 'autonomous', taskRepair: true, repairLimit: 3 }
  assert.equal(capabilities(base, true, true).level, 5)
  assert.equal(capabilities(base, true, true).l5Assets, true)

  // 缺基线最多 L2；缺修复授权最多 L3
  assert.equal(capabilities(base, true, false).level, 2)
  assert.equal(capabilities(base, true, false).l5Assets, false)
  assert.equal(capabilities({ ...base, taskRepair: false }, true, true).level, 3)
  assert.equal(capabilities({ ...base, repairLimit: 0 }, true, true).level, 3)

  // 共享配置不能从 L3 越权提到 L5
  const layers = {
    defaults: { level: 3, mode: 'automatic', taskRepair: false, repairLimit: 3 },
    global: {},
    project: { level: 3, mode: 'autonomous', taskRepair: true, repairLimit: 3 },
    shared: { level: 5 },
    session: {},
  }
  assert.equal(capabilities(base, true, true, layers).level, 3)
})

test('L5 重复缺陷上报按指纹归并并保留全部来源与运行证据', t => {
  const root = tmpProject({})
  t.after(() => cleanup(root))
  const r1 = reportDefect(root, { summary: '中文路径导出失败', module: 'export.mjs', runId: 'r1', source: 'user', verdict: 'missed' })
  const r2 = reportDefect(root, { summary: '  中文路径导出失败  ', module: 'export.mjs', runId: 'r2', source: 'run_review', verdict: 'missed' })
  const r3 = reportDefect(root, { summary: '空数组排序异常', module: 'sort.mjs', runId: 'r3', source: 'user' })

  assert.equal(r1.merged, false)
  assert.equal(r2.merged, true)
  assert.equal(r2.defect.id, r1.defect.id)
  assert.equal(r2.defect.occurrences.length, 2)
  assert.equal(r3.merged, false)

  const summary = l5Summary(root)
  assert.equal(summary.defectsTotal, 2)
  assert.equal(summary.duplicateReportsMerged, 1)
})

test('L5 选测规则重放拒绝缺样本与漏掉旧用例的规则', t => {
  const root = tmpProject({
    'tests/old.test.mjs': "import test from 'node:test'\ntest('old', () => {})\n",
    'tests/extra.test.mjs': "import test from 'node:test'\ntest('extra', () => {})\n",
  })
  t.after(() => cleanup(root))

  const noSamples = evaluateSelectionRule(root, { module: 'src/a.mjs', targets: ['tests/extra.test.mjs'] }, [], [])
  assert.equal(noSamples.ok, false)
  assert.equal(noSamples.reason, 'missing-samples')

  const missesExpected = evaluateSelectionRule(
    root,
    { module: 'src/a.mjs', targets: ['tests/old.test.mjs'] },
    [],
    [{ dirtyFiles: ['src/a.mjs'], expectedTargets: ['tests/old.test.mjs', 'tests/extra.test.mjs'] }]
  )
  assert.equal(missesExpected.ok, false)
  assert.equal(missesExpected.reason, 'coverage-reduced')

  const valid = evaluateSelectionRule(
    root,
    { module: 'src/a.mjs', targets: ['tests/extra.test.mjs'] },
    [{ module: 'src/a.mjs', targets: ['tests/old.test.mjs'] }],
    [{ dirtyFiles: ['src/a.mjs'], expectedTargets: ['tests/old.test.mjs', 'tests/extra.test.mjs'] }]
  )
  assert.equal(valid.ok, true)
  assert.equal(valid.casesPassed, 1)
})

test('L5 proposeCandidate 拒绝非测试文件名与路径穿越', t => {
  const root = tmpProject({})
  t.after(() => cleanup(root))
  assert.throws(() => proposeCandidate(root, { kind: 'regression-test', file: '../escape.test.mjs', testName: 'x', content: 'test()' }))
  assert.throws(() => proposeCandidate(root, { kind: 'regression-test', file: 'src/helper.mjs', testName: 'x', content: 'test()' }))
})

test('gate-model URL 安全校验、密钥脱敏、env 模式与未启用安全降级', async t => {
  const root = tmpProject({})
  t.after(() => cleanup(root))

  assert.throws(() => configureGateModel(root, { enabled: true, baseUrl: 'http://example.com/v1', model: 'gpt-4o-mini' }), /https/)
  assert.throws(() => configureGateModel(root, { enabled: true, baseUrl: 'file:///etc/passwd', model: 'x' }), /https/)
  assert.throws(() => configureGateModel(root, { enabled: true, baseUrl: 'https://api.example.com/v1', model: 'x', maxCallsPerDay: -1 }), /maxCallsPerDay/)
  const unlimitedCfg = configureGateModel(root, { enabled: true, baseUrl: 'https://api.example.com/v1', model: 'x', maxCallsPerDay: 0 })
  assert.equal(unlimitedCfg.maxCallsPerDay, 0, '0 表示不限次数')

  const disabled = await analyzeWithGateModel(root, { prompt: 'check' })
  assert.equal(disabled.ok, false)
  assert.equal(disabled.degraded, true)
  assert.equal(disabled.gateVerdictUnchanged, true)

  const secret = 'sk-test-secret-12345678'
  const cfg = configureGateModel(root, {
    enabled: true,
    provider: 'openai-compatible',
    authMode: 'api-key',
    baseUrl: 'https://api.example.com/v1',
    model: 'test-model',
    apiKey: secret,
    maxCallsPerDay: 2,
  })
  assert.equal(cfg.hasApiKey, true)
  assert.equal(cfg.apiKeyPreview, 'sk-***5678')
  assert.equal(JSON.stringify(cfg).includes(secret), false)
  assert.equal(JSON.stringify(gateModelConfig(root)).includes(secret), false)

  // env 模式不泄露环境变量值
  process.env.E2E_TEST_MODEL_KEY = 'env-secret-9999'
  t.after(() => { delete process.env.E2E_TEST_MODEL_KEY })
  const envCfg = configureGateModel(root, { authMode: 'env', apiKeyEnv: 'E2E_TEST_MODEL_KEY', clearApiKey: true })
  assert.equal(envCfg.hasApiKey, true)
  assert.equal(envCfg.apiKeySource, 'env:E2E_TEST_MODEL_KEY')
  assert.equal(JSON.stringify(envCfg).includes('env-secret-9999'), false)
})
