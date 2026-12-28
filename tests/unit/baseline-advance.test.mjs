import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { runGate, stateFor, detect } from '../../e2e-suite/lib/gate-core.mjs'
import { advanceBaseline, approveBaselineFiles } from '../../e2e-suite/lib/baseline-advance.mjs'
import { inspectDelivery } from '../../e2e-suite/lib/delivery.mjs'
import { inheritedCoverage } from '../../e2e-suite/lib/continuity.mjs'
import { protectionFor, listProtectionHistory } from '../../e2e-suite/lib/project-store.mjs'
import { createMcpRuntime } from '../../e2e-suite/mcp/runtime.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'

function commitAll(root, message = 'update') {
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' })
  execFileSync('git', ['commit', '-qm', message], { cwd: root, stdio: 'ignore' })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
}

test('advanceBaseline carries forward all untouched node tests with zero reruns and archives old baseline', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = () => 1\n',
    'b.mjs': 'export const b = () => 2\n',
    'README.md': '# v1\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a-ok', () => assert.equal(a(), 1))\n",
    'tests/b.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { b } from '../b.mjs'; test('b-ok', () => assert.equal(b(), 2))\n",
  })
  t.after(() => cleanup(root))
  const c1 = commitFixture(root)

  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass')
  const oldProt = protectionFor(root)
  assert.equal(oldProt.commit, c1)

  // Simulate a stale dirty marker left behind before committing README.md.
  const st = stateFor(root)
  fs.mkdirSync(st.stateDir, { recursive: true })
  fs.writeFileSync(st.markerPath, 'README.md\n')
  // Commit a docs-only change so HEAD advances while all test deps remain identical.
  fs.writeFileSync(path.join(root, 'README.md'), '# v2\n')
  const c2 = commitAll(root, 'docs')

  const adv = advanceBaseline(root, { reason: '文档提交后零重跑结转基线' })
  assert.equal(adv.decision, 'pass', JSON.stringify(adv))
  assert.equal(fs.existsSync(st.markerPath), false, 'stale dirty marker should be pruned on clean HEAD')
  assert.equal(adv.reason, 'baseline-carried-forward')
  assert.equal(adv.scope, 'none')
  assert.equal(adv.carryforward.carriedFiles, 2)
  assert.equal(adv.carryforward.executedFiles, 0)
  assert.equal(adv.protection.commit, c2)
  assert.equal(adv.protection.total, 2)
  assert.ok(listProtectionHistory(root).some(h => h.id === oldProt.id))
})

test('advanceBaseline re-runs ONLY affected and new node test files and merges carried-forward slices', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = () => 1\n',
    'b.mjs': 'export const b = () => 2\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a-ok', () => assert.equal(a(), 1))\n",
    'tests/b.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { b } from '../b.mjs'; test('b-ok', () => assert.equal(b(), 2))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true }).decision, 'pass')

  // Touch only a.mjs and add tests/c.test.mjs; b.test.mjs must be carried forward.
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = () => 1 // touched\n')
  fs.writeFileSync(path.join(root, 'tests/c.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('c-ok', () => assert.equal(3, 3))\n")
  const c2 = commitAll(root, 'touch a + add c')

  const adv = advanceBaseline(root, { reason: '局部改动增量推进' })
  assert.equal(adv.decision, 'pass', JSON.stringify(adv))
  assert.equal(adv.reason, 'baseline-advanced')
  assert.equal(adv.scope, 'subset')
  assert.equal(adv.carryforward.carriedFiles, 1)
  assert.deepEqual(adv.carryforward.executedTargets, ['tests/a.test.mjs', 'tests/c.test.mjs'])
  assert.equal(adv.protection.commit, c2)
  assert.equal(adv.protection.total, 3)
  assert.deepEqual([...adv.protection.cases].sort(), ['a-ok', 'b-ok', 'c-ok'])
  assert.equal(adv.protection.caseFiles['b-ok'], 'tests/b.test.mjs')
})

test('advanceBaseline is Fail-Closed when an affected test fails (leaves old baseline intact)', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = () => 1\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a-ok', () => assert.equal(a(), 1))\n",
  })
  t.after(() => cleanup(root))
  const c1 = commitFixture(root)
  assert.equal(runGate(root, { prepare: true }).decision, 'pass')
  const oldProt = protectionFor(root)

  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = () => 999\n')
  commitAll(root, 'break a')

  const adv = advanceBaseline(root, { reason: '尝试推进失败提交' })
  assert.equal(adv.decision, 'block')
  assert.equal(adv.reason, 'advance-failures')
  assert.equal(adv.testResult, 'failed')
  const cur = protectionFor(root)
  assert.equal(cur.id, oldProt.id)
  assert.equal(cur.commit, c1)
})

test('advanceBaseline supports Python unittest Carryforward advancement', t => {
  const root = tmpProject({
    'a.py': 'def a():\n    return 1\n',
    'b.py': 'def b():\n    return 2\n',
    'tests/test_a.py': 'import unittest\nfrom a import a\nclass TA(unittest.TestCase):\n    def test_a(self):\n        self.assertEqual(a(), 1)\n',
    'tests/test_b.py': 'import unittest\nfrom b import b\nclass TB(unittest.TestCase):\n    def test_b(self):\n        self.assertEqual(b(), 2)\n',
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  if (detect(root)?.runner !== 'unittest') {
    t.skip('python unittest runtime unavailable')
    return
  }

  assert.equal(runGate(root, { prepare: true }).decision, 'pass')
  fs.writeFileSync(path.join(root, 'a.py'), 'def a():\n    return 1  # comment\n')
  commitAll(root, 'edit a.py')

  const adv = advanceBaseline(root, { reason: 'python unittest carryforward' })
  assert.equal(adv.decision, 'pass', JSON.stringify(adv))
  assert.equal(adv.reason, 'baseline-advanced')
  assert.equal(adv.carryforward.carriedFiles, 1)
  assert.deepEqual(adv.carryforward.executedTargets, ['tests/test_a.py'])
  assert.equal(adv.protection.total, 2)
})

test('approveBaselineFiles approves exact content hash, unblocks frozen-test, and re-engages on 1-byte edit', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = () => 1\n',
    'b.mjs': 'export const b = () => 2\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a-old', () => assert.equal(a(), 1))\n",
    'tests/b.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { b } from '../b.mjs'; test('b-old', () => assert.equal(b(), 2))\n",
  })
  t.after(() => cleanup(root))
  const head = commitFixture(root)
  assert.equal(runGate(root, { prepare: true }).decision, 'pass')

  // Rewrite tests/a.test.mjs -> triggers frozen-test.
  const rewritten = "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a-renamed', () => assert.equal(a(), 1))\n"
  fs.writeFileSync(path.join(root, 'tests/a.test.mjs'), rewritten)
  assert.equal(inspectDelivery(root, protectionFor(root), head).issue, 'frozen-test')

  // Scoped approval for ONLY tests/a.test.mjs.
  const ok = approveBaselineFiles(root, { files: ['tests/a.test.mjs'], reason: '用户确认重构并重命名 a 测试' })
  assert.equal(ok.decision, 'pass', JSON.stringify(ok))
  assert.equal(ok.reason, 'baseline-files-approved')
  assert.deepEqual(ok.approvedFiles, ['tests/a.test.mjs'])
  assert.deepEqual([...ok.protection.cases].sort(), ['a-renamed', 'b-old'])
  assert.equal(ok.protection.total, 2)

  // Exact approved bytes no longer trigger frozen-test.
  assert.notEqual(inspectDelivery(root, protectionFor(root), head).issue, 'frozen-test')

  // 1-byte tweak re-engages frozen-test immediately.
  fs.writeFileSync(path.join(root, 'tests/a.test.mjs'), rewritten + ' ')
  assert.equal(inspectDelivery(root, protectionFor(root), head).issue, 'frozen-test')
})

test('approveBaselineFiles rejects missing reason, path traversal, non-test files, and failing tests', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = () => 1\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a-old', () => assert.equal(a(), 1))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true }).decision, 'pass')
  const origId = protectionFor(root).id

  assert.equal(approveBaselineFiles(root, { files: ['tests/a.test.mjs'], reason: 'ok' }).reason, 'reason-required')
  assert.equal(approveBaselineFiles(root, { files: ['../outside.test.mjs'], reason: 'valid reason' }).reason, 'invalid-approval-file')
  assert.equal(approveBaselineFiles(root, { files: ['a.mjs'], reason: 'valid reason' }).reason, 'invalid-approval-file')

  fs.writeFileSync(path.join(root, 'tests/a.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('a-bad', () => assert.equal(1, 2))\n")
  const failRes = approveBaselineFiles(root, { files: ['tests/a.test.mjs'], reason: '尝试批准失败测试' })
  assert.equal(failRes.decision, 'block')
  assert.equal(failRes.reason, 'approval-failures')
  assert.equal(protectionFor(root).id, origId)
})

test('stageSubsetCoverage persists fast-path new-tests-only cases and protects them after commit', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = () => 1\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a-old', () => assert.equal(a(), 1))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true }).decision, 'pass')

  // Add a brand new test file; auto Stop runs new-tests-only subset and stages coverage.
  fs.writeFileSync(path.join(root, 'tests/new.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('brand-new-case', () => assert.equal(2, 2))\n")
  const sub = runGate(root, {})
  assert.equal(sub.decision, 'pass', JSON.stringify(sub))
  assert.equal(sub.scope, 'subset')

  // Commit the new test file -> inheritedCoverage on new HEAD must include brand-new-case!
  const c2 = commitAll(root, 'add new test')
  const inherited = inheritedCoverage(root, protectionFor(root), c2)
  assert.ok(inherited.includes('brand-new-case'), `expected brand-new-case in ${JSON.stringify(inherited)}`)

  // Deleting the newly protected test file triggers coverage-reduced!
  fs.unlinkSync(path.join(root, 'tests/new.test.mjs'))
  const covFail = runGate(root, { force: true, full: true })
  assert.equal(covFail.reason, 'coverage-reduced')
  assert.ok(covFail.missingCases.includes('brand-new-case'))
})

test('MCP baseline_prepare routes advance and files cleanly while staying within tools/list byte budget', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-adv-mcp-'))
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = () => 1\n',
    'README.md': '# v1\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a-ok', () => assert.equal(a(), 1))\n",
  })
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true })
    cleanup(root)
  })
  commitFixture(root)

  const rt = createMcpRuntime({
    env: { ...process.env, E2E_SUITE_HOME: home, E2E_SUITE_AUTO_BASELINE: '0' },
    surface: 'mcp-stdio',
  })
  t.after(() => rt.cleanup())

  const listRes = await rt.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  const toolBytes = Buffer.byteLength(JSON.stringify(listRes.result.tools), 'utf8')
  assert.ok(toolBytes <= 17000, `tools/list bytes ${toolBytes} exceeded 17000`)

  const service = createProjectService('sess-adv', { defaultView: 'full' })
  service.bind([root])
  const binding = service.call('project_overview').project.binding

  // Initial prepare
  const p1 = service.call('baseline_prepare', { binding })
  assert.equal(p1.decision, 'pass')

  // Docs commit + advance: true
  fs.writeFileSync(path.join(root, 'README.md'), '# v2\n')
  commitAll(root, 'docs')
  const adv = service.call('baseline_prepare', { binding, advance: true, reason: 'docs commit advance' })
  assert.equal(adv.decision, 'pass')
  assert.equal(adv.reason, 'baseline-carried-forward')

  // Modify test + files: [...] scoped approval
  fs.writeFileSync(path.join(root, 'tests/a.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a-v2', () => assert.equal(a(), 1))\n")
  const appr = service.call('baseline_prepare', { binding, files: ['tests/a.test.mjs'], reason: 'MCP 定向批准测试重构' })
  assert.equal(appr.decision, 'pass')
  assert.equal(appr.reason, 'baseline-files-approved')
  assert.deepEqual(appr.protection.cases, ['a-v2'])
})
