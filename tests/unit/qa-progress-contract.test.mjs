import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { suggestRunReview } from '../../e2e-suite/lib/qa-assistant.mjs'
import { configureGateModel } from '../../e2e-suite/lib/gate-model.mjs'
import { appendRun, writeRunningProgress, readRunningProgress, clearRunningProgress } from '../../e2e-suite/lib/project-store.mjs'

test('suggestRunReview reviews prepare baseline runs via anchored commit diff', async t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'calc.mjs': 'export const f = x => x\n',
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  fs.writeFileSync(path.join(root, 'calc.mjs'), 'export const f = x => x + 1\n')
  execFileSync('git', ['add', 'calc.mjs'], { cwd: root, windowsHide: true })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'update calc'], { cwd: root, windowsHide: true })
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim()

  configureGateModel(root, {
    enabled: true, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://example.invalid/v1', model: 'm1', apiKey: 'sk-prepare-test',
  })
  const prepRun = appendRun(root, null, {
    decision: 'pass', reason: 'green', testResult: 'passed',
    scope: 'full', trigger: 'prepare', durationMs: 1000, module: '.', runner: 'node-test',
    commit: head, changedFiles: [],
  })
  const prompts = []
  const res = await suggestRunReview(root, prepRun.id, {
    fetchImpl: async (_, init) => {
      prompts.push(JSON.parse(init.body).messages.at(-1).content)
      return { ok: true, status: 200, body: null, text: async () => JSON.stringify({ choices: [{ message: { content: '{"verdict":"confirmed","note":"已核对基线提交改动"}' } }] }) }
    },
  })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.source, 'model')
  assert.deepEqual(res.evidenceUsed, ['commit-diff'])
  assert.match(prompts[0], /\+export const f = x => x \+ 1/)
})

test('project.html eliminates user-visible ms units and labels timeout in seconds', () => {
  const html = fs.readFileSync(path.resolve('e2e-suite/mcp/project.html'), 'utf8')
  const visibleMsLines = html.split('\n')
    .filter(l => /['"`]\s*ms\b|\+\s*['"`]\s*ms\b|毫秒|（ms）/.test(l) && !/animation-duration|transition-duration/.test(l))
  assert.deepEqual(visibleMsLines, [], `found unexpected visible ms strings:\n${visibleMsLines.join('\n')}`)
  assert.match(html, /单次超时（秒，默认 900）/)
  assert.match(html, /request-timeout/)
  assert.match(html, /function isRuleDeterminedRun\(run\)/)
  assert.match(html, /verdictShortLabel\(r\.review\.verdict, r\)/)
  assert.doesNotMatch(html, /verdicts\[r\.review\.verdict\]/)
  assert.match(html, /pill\('门禁已判'\)/)
  assert.doesNotMatch(html, /无需复核|规则已定性/)
  assert.match(html, /pill\('待复核', 'warn'\)/)
  assert.match(html, /record-dur/)
  assert.match(html, /record-note/)
  assert.match(html, /pre\s*\{[\s\S]*?max-height:\s*260px[\s\S]*?white-space:\s*pre-wrap[\s\S]*?overflow:\s*auto/)
  assert.doesNotMatch(html, /无需人工复核或调用分析模型/)
  assert.match(html, /if \(lp && lp\.total > 0\)/)
  assert.match(html, /value\.background\?\.active\) \{ startLiveProgressPolling\(\) \}/)
  assert.doesNotMatch(html, /historyWindowUntil|args\.until\s*=\s*lastAt/)
  assert.match(html, /historyOffsetStack/)
})

test('readRunningProgress reports 0% determinate progress when expectedTotal is known', t => {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  t.after(() => {
    clearRunningProgress(root)
    cleanup(root)
  })
  writeRunningProgress(root, {
    active: true,
    startedAt: new Date().toISOString(),
    runner: 'node-test',
    scope: 'full',
    expectedTotal: 120,
    cancellable: false,
  })
  const p = readRunningProgress(root)
  assert.equal(p.active, true)
  assert.equal(p.total, 120)
  assert.equal(p.completed, 0)
  assert.equal(p.percent, 0)
})
