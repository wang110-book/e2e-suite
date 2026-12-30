import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { tmpProject, cleanup } from '../harness/project.mjs'
import { configureGateModel, testGateModelConnection, gateModelConfig, isAllowedModelEnvVar, parseTolerantJson, analyzeWithGateModel, invokeStructuredModel } from '../../e2e-suite/lib/gate-model.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'

test('gate-model: parseTolerantJson skips prose brackets and preserves commas inside strings', () => {
  const raw = '[Note] Checking result...\n{"verdict":"confirmed","note":"expected [1, ] got [2]"}'
  const parsed = parseTolerantJson(raw, {
    fields: { verdict: { type: 'string', required: true }, note: { type: 'string', required: true } },
  })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value.verdict, 'confirmed')
  assert.equal(parsed.value.note, 'expected [1, ] got [2]')
})

test('P0-01: gate_model rejects non-model env vars, clears secret on baseUrl change, blocks cross-URL copySecretFrom & HTTP draft env', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => {
    fs.rmSync(path.join(process.env.E2E_SUITE_HOME, 'global'), { recursive: true, force: true })
    cleanup(root)
  })

  // 非模型敏感环境变量拒绝
  for (const badEnv of ['GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'E2E_SUITE_HTTP_TOKEN', 'SSH_AUTH_SOCK', 'DATABASE_URL']) {
    assert.equal(isAllowedModelEnvVar(badEnv), false, badEnv)
    assert.throws(() => configureGateModel(root, { authMode: 'env', apiKeyEnv: badEnv }), /环境变量/)
  }
  assert.equal(isAllowedModelEnvVar('OPENAI_API_KEY'), true)
  assert.equal(isAllowedModelEnvVar('E2E_TEST_MODEL_KEY'), true)

  // configure 修改 baseUrl 但未显式传入新 apiKey 时必须清除旧密钥
  configureGateModel(root, {
    scope: 'global', enabled: false, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://real.example.com/v1', model: 'm1', apiKey: 'sk-old-secret-123456',
  })
  const changed = configureGateModel(root, {
    scope: 'global', baseUrl: 'https://other.example.com/v1',
  })
  assert.equal(changed.secrets.global.hasApiKey, false, '变更 baseUrl 后旧密钥应被清除')

  // 重新写入 global 密钥后，MCP 层拒绝跨 URL copySecretFrom
  configureGateModel(root, {
    scope: 'global', enabled: false, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://real.example.com/v1', model: 'm1', apiKey: 'sk-global-key-999999',
  })
  const svc = createProjectService('s-p0-01', { defaultView: 'full', hostOptions: { surface: 'mcp-stdio' } })
  svc.bind([root])
  const binding = svc.call('project_overview').project.binding
  assert.throws(() => svc.call('gate_model', {
    binding, action: 'test_connection', scope: 'project', copySecretFrom: 'global',
    baseUrl: 'http://127.0.0.1:9/v1', model: 'm1',
  }), /跨地址复制密钥/)
  assert.throws(() => svc.call('gate_model', {
    binding, action: 'configure', scope: 'project', copySecretFrom: 'global',
    baseUrl: 'http://127.0.0.1:9/v1', model: 'm1',
  }), /跨地址复制密钥/)

  // HTTP 模式下禁止未保存草稿读取宿主 env 或跨 URL copySecretFrom
  process.env.OPENAI_API_KEY = 'sk-fake-env-openai-key'
  t.after(() => { delete process.env.OPENAI_API_KEY })
  let hitCount = 0
  const srv = http.createServer((req, res) => { hitCount++; req.resume(); res.end('{}') })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  const mockUrl = `http://127.0.0.1:${srv.address().port}/v1`
  const httpSvc = createProjectService('s-http', { defaultView: 'full', hostOptions: { surface: 'mcp-http' } })
  httpSvc.bind([root])
  const hBinding = httpSvc.call('project_overview').project.binding
  const envBlocked = await httpSvc.call('gate_model', {
    binding: hBinding, action: 'test_connection', authMode: 'env', apiKeyEnv: 'OPENAI_API_KEY',
    baseUrl: mockUrl, model: 'm1',
  })
  assert.equal(envBlocked.ok, false)
  assert.match(envBlocked.error, /HTTP/)
  assert.throws(() => httpSvc.call('gate_model', {
    binding: hBinding, action: 'test_connection', scope: 'project', copySecretFrom: 'global',
    baseUrl: mockUrl, model: 'm1',
  }), /跨地址复制密钥/)
  assert.equal(hitCount, 0)
  // 直接调用库函数且改变 apiKeyEnv 为非模型变量同样被拒绝
  const libBlocked = await testGateModelConnection(root, {
    draft: { authMode: 'env', apiKeyEnv: 'GITHUB_TOKEN', baseUrl: mockUrl, model: 'm1' },
  })
  assert.equal(libBlocked.ok, false)
})

test('gate-model 拒绝 URL 内嵌凭据、强制 redirect:error 并限制响应体大小', async t => {
  const root = tmpProject({})
  t.after(() => cleanup(root))
  assert.throws(() => configureGateModel(root, {
    enabled: true, baseUrl: 'https://user:pass@api.example.com/v1', model: 'm',
  }), /凭据/)

  configureGateModel(root, {
    enabled: true, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'sk-1234567890',
  })
  let seenRedirect
  const oversized = await analyzeWithGateModel(root, {
    prompt: 'check',
    fetchImpl: async (_url, opts) => {
      seenRedirect = opts.redirect
      return { ok: true, status: 200, text: async () => 'x'.repeat(1024 * 1024 + 64) }
    },
  })
  assert.equal(seenRedirect, 'error')
  assert.equal(oversized.ok, false)
  assert.match(oversized.error, /响应体过大/)
})

test('gate-model timeout defaults to 15m, allows up to 60m, and reports request-timeout', async t => {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  t.after(() => cleanup(root))

  assert.equal(gateModelConfig(root).timeoutMs, 900000)
  assert.equal(configureGateModel(root, { timeoutMs: 1800000 }).timeoutMs, 1800000)
  assert.equal(configureGateModel(root, { timeoutMs: 3600000 }).timeoutMs, 3600000)
  assert.throws(() => configureGateModel(root, { timeoutMs: 500 }))
  assert.throws(() => configureGateModel(root, { timeoutMs: 3600001 }))

  configureGateModel(root, {
    enabled: true, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://example.invalid/v1', model: 'm1', apiKey: 'sk-timeout-test', timeoutMs: 12000,
  })
  const res = await invokeStructuredModel(root, {
    prompt: 'hello',
    schemaSpec: { fields: { verdict: { type: 'string', required: true } } },
    fetchImpl: async () => {
      const err = new Error('The operation was aborted due to timeout')
      err.name = 'TimeoutError'
      throw err
    },
  })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'request-timeout')
  assert.equal(res.timeoutSec, 12)
})

test('分析模型：gateModelConfig 默认不再附带 recentAnalyses 噪音字段，后端 analyze 工具仍可用', t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  configureGateModel(root, { scope: 'project', enabled: true, provider: 'openai-compatible', authMode: 'api-key', baseUrl: 'https://api.example.com/v1', model: 'm1', apiKey: 'sk-test-key-12345' })
  const cfg = gateModelConfig(root)
  assert.equal('recentAnalyses' in cfg, false, `gateModelConfig 不应再返回 recentAnalyses：${Object.keys(cfg).join(',')}`)
})
