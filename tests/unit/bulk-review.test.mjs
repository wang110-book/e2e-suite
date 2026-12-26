import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { configureGateModel } from '../../e2e-suite/lib/gate-model.mjs'
import { appendRun, runDetail, reviewRun } from '../../e2e-suite/lib/project-store.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import * as QA from '../../e2e-suite/lib/qa-assistant.mjs'

function jsonResponse(payload) {
  return { ok: true, status: 200, body: null, text: async () => JSON.stringify(payload) }
}

test('QA 模块提供未复核拦截的批量模型复核入口', () => {
  assert.equal(typeof QA.bulkReviewUnreviewed, 'function', 'bulkReviewUnreviewed 应已实现')
})

test('批量复核：一次处理全部待复核拦截并写入模型来源结论，跳过已复核与非拦截记录', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}', 'tests/a.test.mjs': "import test from 'node:test'; test('a',()=>{})\n" })
  t.after(() => cleanup(root))
  commitFixture(root)
  configureGateModel(root, {
    scope: 'project', dataScope:'diff-and-errors', enabled: true, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://api.example.com/v1', model: 'm1', apiKey: 'sk-test-1234567890', maxCallsPerDay: 20,
  })
  const blocked = [1, 2, 3].map(i => appendRun(root, 's1', { decision: 'block', reason: 'strict-failures', testResult: 'failed', tail:'AssertionError: fixture', scope: 'full', module: '.', failing: ['case' + i], runner: 'node-test' }))
  const already = appendRun(root, 's1', { decision: 'block', reason: 'strict-failures', testResult: 'failed', tail:'AssertionError: fixture', scope: 'full', module: '.', failing: ['done'], runner: 'node-test' })
  reviewRun(root, already.id, 'confirmed', '人工已复核')
  const passed = appendRun(root, 's1', { decision: 'pass', reason: 'green', testResult: 'passed', scope: 'full', module: '.', runner: 'node-test' })

  let calls = 0
  const fetchImpl = async () => {
    calls++
    return jsonResponse({ choices: [{ message: { content: '{"verdict":"false-block","note":"证据不足，疑似误拦"}' } }] })
  }
  const res = await QA.bulkReviewUnreviewed(root, { fetchImpl })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.total, 3)
  assert.equal(res.applied, 3)
  assert.equal(res.remaining, 0)
  assert.equal(calls, 3, '仅对未复核拦截调用模型')
  for (const run of blocked) {
    const d = runDetail(root, run.id)
    assert.equal(d.review.verdict, 'false-block')
    assert.equal(d.review.source, 'gate-model')
    assert.ok(d.review.note.length > 0)
  }
  assert.equal(runDetail(root, already.id).review.note, '人工已复核', '已复核记录不得被覆盖')
  assert.equal(runDetail(root, passed.id).review, undefined)
})

test('批量复核：受每日额度约束，额度耗尽即停止并报告剩余条数', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  commitFixture(root)
  configureGateModel(root, {
    scope: 'project', dataScope:'diff-and-errors', enabled: true, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://api.example.com/v1', model: 'm1', apiKey: 'sk-test-1234567890', maxCallsPerDay: 2,
  })
  const runs = [1, 2, 3].map(i => appendRun(root, 's1', { decision: 'block', reason: 'strict-failures', testResult: 'failed', tail:'AssertionError: fixture', scope: 'full', module: '.', failing: ['c' + i], runner: 'node-test' }))
  let calls = 0
  const fetchImpl = async () => { calls++; return jsonResponse({ choices: [{ message: { content: '{"verdict":"confirmed","note":"确认真实失败"}' } }] }) }
  const res = await QA.bulkReviewUnreviewed(root, { fetchImpl })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.applied, 2)
  assert.equal(res.remaining, 1)
  assert.equal(res.stopReason, 'daily-budget-exceeded')
  assert.equal(calls, 2, '额度耗尽后不得继续请求模型')
  const reviewed = runs.filter(r => runDetail(root, r.id).review)
  assert.equal(reviewed.length, 2)
})

test('批量复核：模型给出不安全结论时不写入，未启用模型时友好返回 disabled', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  commitFixture(root)
  const run = appendRun(root, 's1', { decision: 'block', reason: 'strict-failures', testResult: 'failed', tail:'AssertionError: fixture', scope: 'full', module: '.', failing: ['x'], runner: 'node-test' })
  // 未启用模型
  const off = await QA.bulkReviewUnreviewed(root, { fetchImpl: async () => { throw Error('should not call') } })
  assert.equal(off.ok, false)
  assert.equal(off.reason, 'disabled')
  assert.equal(off.remaining, 1)
  // 启用模型但返回 missed/false-green（block 运行不允许）
  configureGateModel(root, {
    scope: 'project', dataScope:'diff-and-errors', enabled: true, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://api.example.com/v1', model: 'm1', apiKey: 'sk-test-1234567890', maxCallsPerDay: 20,
  })
  const res = await QA.bulkReviewUnreviewed(root, {
    fetchImpl: async () => jsonResponse({ choices: [{ message: { content: '{"verdict":"false-green","note":"模型猜测"}' } }] }),
  })
  assert.equal(res.ok, true)
  assert.equal(res.applied, 0)
  assert.equal(runDetail(root, run.id).review, undefined, '不得写入不安全结论')
  assert.equal(res.remaining, 1)
})

test('MCP 服务层 qa_assist 支持 bulk_review 动作（模型未启用时返回 disabled 不抛错）', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  commitFixture(root)
  appendRun(root, 's1', { decision: 'block', reason: 'strict-failures', testResult: 'failed', tail:'AssertionError: fixture', scope: 'full', module: '.', failing: ['x'], runner: 'node-test' })
  const service = createProjectService('sess-bulk', { defaultView: 'full' })
  service.bind([root])
  const overview = service.call('project_overview')
  const binding = overview.project.binding
  const res = await service.call('qa_assist', { binding, action: 'bulk_review' })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'disabled')
  assert.equal(res.remaining, 1)
})
