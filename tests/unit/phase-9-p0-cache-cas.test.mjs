import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { runGate, stateFor } from '../../e2e-suite/lib/gate-core.mjs'
import { FULL_PASSED_DELIVERY_ESCALATIONS, computeTreeDigest, isIgnorableUntrackedFile, workspaceEnvKey } from '../../e2e-suite/lib/smart-schedule.mjs'
import { semanticPackageJsonHash, computeTrackedConfigHash, updateFileCache, planFromFileCache, discoverTestFiles } from '../../e2e-suite/lib/test-cache.mjs'
import { changeSettings, settingsFor } from '../../e2e-suite/lib/project-store.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
}

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-p9-p0-'))
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
  }
  git(dir, ['init'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  git(dir, ['config', 'user.name', 'Test'])
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'init'])
  return dir
}

function withIsolatedHome(fn) {
  const prevHome = process.env.E2E_SUITE_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-p9-p0-home-'))
  process.env.E2E_SUITE_HOME = home
  try {
    return fn(home)
  } finally {
    if (prevHome === undefined) delete process.env.E2E_SUITE_HOME
    else process.env.E2E_SUITE_HOME = prevHome
    fs.rmSync(home, { recursive: true, force: true })
  }
}

test('FULL_PASSED_DELIVERY_ESCALATIONS includes shared-config and shared-code', () => {
  assert.equal(FULL_PASSED_DELIVERY_ESCALATIONS.has('shared-config'), true)
  assert.equal(FULL_PASSED_DELIVERY_ESCALATIONS.has('shared-code'), true)
})

test('workspaceEnvKey ignores commit SHA while remaining sensitive to gateMode and semanticConfigHash', () => {
  const plan = { runner: 'node-test', test: { cmd: 'node', args: ['--test'] }, build: [] }
  const policy = { strict: false, values: { gateMode: 'smart' } }
  const k1 = workspaceEnvKey(plan, policy, { id: 'p1', runner: 'node-test' }, 'commit-a', 'rt1', 'cfg1')
  const k2 = workspaceEnvKey(plan, policy, { id: 'p2', runner: 'node-test' }, 'commit-b', 'rt1', 'cfg1')
  const k3 = workspaceEnvKey(plan, policy, { id: 'p2', runner: 'node-test' }, 'commit-b', 'rt1', 'cfg2')
  assert.equal(k1, k2, 'commit SHA and baseline UUID must not invalidate CAS env key')
  assert.notEqual(k1, k3, 'semanticConfigHash change must invalidate CAS env key')
})

test('semanticPackageJsonHash ignores metadata edits and invalidates on runtime fields', () => {
  const base = JSON.stringify({ name: 'demo', version: '1.0.0', description: 'a', scripts: { test: 'node --test' }, dependencies: { x: '1.0.0' } })
  const metaOnly = JSON.stringify({ description: 'updated', author: 'me', keywords: ['k'], version: '1.0.1', name: 'demo', scripts: { test: 'node --test' }, dependencies: { x: '1.0.0' } })
  const depChange = JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'node --test' }, dependencies: { x: '2.0.0' } })
  const scriptChange = JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'node --test --only' }, dependencies: { x: '1.0.0' } })
  const exportChange = JSON.stringify({ name: 'demo', version: '1.0.0', exports: './index.js', scripts: { test: 'node --test' }, dependencies: { x: '1.0.0' } })
  assert.equal(semanticPackageJsonHash(base), semanticPackageJsonHash(metaOnly))
  assert.notEqual(semanticPackageJsonHash(base), semanticPackageJsonHash(depChange))
  assert.notEqual(semanticPackageJsonHash(base), semanticPackageJsonHash(scriptChange))
  assert.notEqual(semanticPackageJsonHash(base), semanticPackageJsonHash(exportChange))
  // Invalid JSON falls back conservatively
  assert.notEqual(semanticPackageJsonHash('{invalid'), semanticPackageJsonHash('{invalid2'))
})

test('isIgnorableUntrackedFile ignores tool metadata but keeps config/code/env files', () => {
  assert.equal(isIgnorableUntrackedFile('design-system/e2e-suite/.generation'), true)
  assert.equal(isIgnorableUntrackedFile('.DS_Store'), true)
  assert.equal(isIgnorableUntrackedFile('scratch.tmp'), true)
  assert.equal(isIgnorableUntrackedFile('.env'), false)
  assert.equal(isIgnorableUntrackedFile('.env.local'), false)
  assert.equal(isIgnorableUntrackedFile('vite.config.mjs'), false)
  assert.equal(isIgnorableUntrackedFile('src/app.mjs'), false)
  assert.equal(isIgnorableUntrackedFile('tests/a.test.mjs'), false)
})

test('computeTreeDigest matches across working tree, staged index, and committed HEAD', () => {
  const dir = makeRepo({
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
    'a.mjs': 'export const a = () => 1\n',
  })
  try {
    const initHeadDigest = computeTreeDigest(dir, { ref: 'HEAD' })
    assert.ok(initHeadDigest)
    fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = () => 2\n')
    const wtDigest = computeTreeDigest(dir, { stagedOnly: false })
    assert.notEqual(wtDigest, initHeadDigest)
    git(dir, ['add', 'a.mjs'])
    const stagedDigest = computeTreeDigest(dir, { stagedOnly: true })
    assert.equal(stagedDigest, wtDigest, 'staged digest must equal working-tree digest once fully staged')
    git(dir, ['commit', '-m', 'update a'])
    const postHeadDigest = computeTreeDigest(dir, { ref: 'HEAD' })
    assert.equal(postHeadDigest, stagedDigest, 'HEAD tree digest must equal pre-commit staged digest')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('smart mode full run on shared-config clears marker/obligation and reuses verified-unchanged', () => {
  withIsolatedHome(() => {
    const dir = makeRepo({
      'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
      'a.mjs': 'export const a = () => 1\n',
      'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a', () => assert.equal(a(), 1))\n",
    })
    try {
      assert.equal(runGate(dir, { prepare: true }).decision, 'pass')
      changeSettings(dir, null, { revision: settingsFor(dir, null).revision, operationId: 'p0-smart', patch: { gateMode: 'smart' } })
      const before = git(dir, ['rev-parse', 'HEAD'])
      // Modify package.json scripts (shared-config) and also drop an untracked .generation file
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test', lint: 'echo ok' } }))
      fs.mkdirSync(path.join(dir, 'design-system/e2e-suite'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'design-system/e2e-suite/.generation'), 'meta')
      const st = stateFor(dir)
      fs.mkdirSync(st.stateDir, { recursive: true })
      fs.writeFileSync(st.markerPath, 'package.json\n')
      fs.writeFileSync(st.obligationPath, JSON.stringify({ since: before }))

      const first = runGate(dir, { explicitDelivery: true })
      assert.equal(first.testResult, 'passed')
      assert.equal(first.scope, 'full')
      assert.equal(fs.existsSync(st.markerPath), false, 'dirty marker must be cleared after full green shared-config run')
      assert.equal(fs.existsSync(st.obligationPath), false, 'pending-edit.json must be cleared after full green shared-config run')

      const second = runGate(dir, {})
      assert.equal(second.reason, 'verified-unchanged')
      assert.equal(second.testResult, 'passed')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

test('monorepo sub-package package.json change only invalidates that sub-package cache', () => {
  withIsolatedHome(() => {
    const dir = makeRepo({
      'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
      'packages/a/package.json': JSON.stringify({ name: 'pkg-a', version: '1.0.0', dependencies: { foo: '1.0.0' } }),
      'packages/a/a.test.mjs': "import test from 'node:test'; test('a', () => {})\n",
      'packages/b/package.json': JSON.stringify({ name: 'pkg-b', version: '1.0.0', dependencies: { bar: '1.0.0' } }),
      'packages/b/b.test.mjs': "import test from 'node:test'; test('b', () => {})\n",
    })
    try {
      const cfg = computeTrackedConfigHash(dir)
      const all = ['packages/a/a.test.mjs', 'packages/b/b.test.mjs']
      updateFileCache(dir, 'node-test', {
        runtimeFingerprint: 'rt-mono',
        trackedConfigHash: cfg,
        fileDeps: { 'packages/a/a.test.mjs': ['packages/a/a.test.mjs'], 'packages/b/b.test.mjs': ['packages/b/b.test.mjs'] },
        executedFiles: all,
        caseEvents: [
          { file: 'packages/a/a.test.mjs', name: 'a', outcome: 'passed' },
          { file: 'packages/b/b.test.mjs', name: 'b', outcome: 'passed' },
        ],
        allTestFiles: all,
      })
      // Metadata-only edit on pkg-a version keeps both fresh
      fs.writeFileSync(path.join(dir, 'packages/a/package.json'), JSON.stringify({ name: 'pkg-a', version: '1.0.1', dependencies: { foo: '1.0.0' } }))
      let plan = planFromFileCache(dir, 'node-test', { runtimeFingerprint: 'rt-mono', trackedConfigHash: computeTrackedConfigHash(dir), allTestFiles: all })
      assert.deepEqual(plan.staleFiles, [])

      // Runtime dep change on pkg-a invalidates ONLY pkg-a
      fs.writeFileSync(path.join(dir, 'packages/a/package.json'), JSON.stringify({ name: 'pkg-a', version: '1.0.1', dependencies: { foo: '2.0.0' } }))
      plan = planFromFileCache(dir, 'node-test', { runtimeFingerprint: 'rt-mono', trackedConfigHash: computeTrackedConfigHash(dir), allTestFiles: all })
      assert.deepEqual(plan.staleFiles, ['packages/a/a.test.mjs'])
      assert.deepEqual(plan.freshFiles, ['packages/b/b.test.mjs'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

test('discoverTestFiles uses git ls-files and respects .gitignore', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-p9-discover-'))
  try {
    fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored-tests/\n')
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'ignored-tests'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'tests/real.test.mjs'), "import test from 'node:test'; test('r', () => {})\n")
    fs.writeFileSync(path.join(dir, 'ignored-tests/fake.test.mjs'), "import test from 'node:test'; test('f', () => {})\n")
    git(dir, ['init'])
    git(dir, ['config', 'user.email', 'test@example.com'])
    git(dir, ['config', 'user.name', 'Test'])
    git(dir, ['add', '.'])
    git(dir, ['commit', '-m', 'init'])

    const found = discoverTestFiles(dir, 'node-test')
    assert.deepEqual(found, ['tests/real.test.mjs'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
