import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { runGate, stateFor, detect } from '../../e2e-suite/lib/gate-core.mjs'
import { advanceBaseline, approveBaselineFiles } from '../../e2e-suite/lib/baseline-advance.mjs'
import { protectionFor, listProtectionHistory } from '../../e2e-suite/lib/project-store.mjs'

function commitAll(root, message = 'update') {
  execFileSync('git', ['add', '-A'], { cwd: root, windowsHide: true })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', message], { cwd: root, windowsHide: true })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim()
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
