import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { runGate, stateFor } from '../../e2e-suite/lib/gate-core.mjs'
import { inspectDelivery } from '../../e2e-suite/lib/delivery.mjs'
import { inheritedCoverage } from '../../e2e-suite/lib/continuity.mjs'
import { approveBaselineFiles } from '../../e2e-suite/lib/baseline-advance.mjs'
import { protectionFor } from '../../e2e-suite/lib/project-store.mjs'
import { createMcpRuntime } from '../../e2e-suite/mcp/runtime.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'

function commitAll(root, message = 'update') {
  execFileSync('git', ['add', '-A'], { cwd: root, windowsHide: true })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', message], { cwd: root, windowsHide: true })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim()
}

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
