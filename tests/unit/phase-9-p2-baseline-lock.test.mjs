import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { withFileLock, protectionFor, publishProtection, resolveProtectionForHead, appendRun } from '../../e2e-suite/lib/project-store.mjs'
import { runGate, recordSelectionRecall, readSelectionRecall, hasAncestor } from '../../e2e-suite/lib/gate-core.mjs'
import { maybeAutoAdvanceBaseline } from '../../e2e-suite/lib/baseline-advance.mjs'
import { computeTreeDigest } from '../../e2e-suite/lib/smart-schedule.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
}

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-p9-p2-'))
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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-p9-p2-home-'))
  process.env.E2E_SUITE_HOME = home
  try {
    return fn(home)
  } finally {
    if (prevHome === undefined) delete process.env.E2E_SUITE_HOME
    else process.env.E2E_SUITE_HOME = prevHome
    fs.rmSync(home, { recursive: true, force: true })
  }
}

test('withFileLock reclaims dead PID and stale TTL locks and serializes concurrent writes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-p9-lock-'))
  const target = path.join(dir, 'state.json')
  const lockPath = target + '.lock'
  try {
    // Dead PID lock is reclaimed immediately
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: 'dead', at: Date.now() }))
    let ran = false
    withFileLock(target, () => { ran = true }, { waitMs: 500 })
    assert.equal(ran, true)
    assert.equal(fs.existsSync(lockPath), false)

    // Stale TTL lock (even with current PID) is reclaimed
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'stale', at: Date.now() - 60_000 }))
    ran = false
    withFileLock(target, () => { ran = true }, { staleMs: 500, waitMs: 500 })
    assert.equal(ran, true)

    // Concurrent multi-process increment loses zero updates
    fs.writeFileSync(target, JSON.stringify({ count: 0 }))
    const storeUrl = new URL('../../e2e-suite/lib/project-store.mjs', import.meta.url).href
    const workerCode = `
      import fs from 'node:fs';
      import { withFileLock } from ${JSON.stringify(storeUrl)};
      const file = process.argv[1];
      for (let i = 0; i < 5; i++) {
        withFileLock(file, () => {
          const d = JSON.parse(fs.readFileSync(file, 'utf8'));
          d.count += 1;
          fs.writeFileSync(file, JSON.stringify(d));
        }, { waitMs: 5000, retryMs: 10 });
      }
    `
    await Promise.all([1, 2, 3].map(() => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode, target], { stdio: 'inherit' })
      child.on('exit', code => code === 0 ? resolve() : reject(new Error(`exit ${code}`)))
    })))
    const finalData = JSON.parse(fs.readFileSync(target, 'utf8'))
    assert.equal(finalData.count, 15)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveProtectionForHead switches branch baseline instead of reporting unrelated-baseline', () => {
  withIsolatedHome(() => {
    const dir = makeRepo({
      'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
      'a.mjs': 'export const a = () => 1\n',
    })
    try {
      const mainCommit = git(dir, ['rev-parse', 'HEAD'])
      const mainBranch = git(dir, ['symbolic-ref', '--short', 'HEAD'])
      publishProtection(dir, { commit: mainCommit, branch: mainBranch, runner: 'node-test', cases: ['a'], failing: [], total: 1, skipped: 0 })

      git(dir, ['checkout', '--orphan', 'feature-x'])
      git(dir, ['rm', '-rf', '.'])
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
      fs.writeFileSync(path.join(dir, 'b.mjs'), 'export const b = () => 2\n')
      git(dir, ['add', '.'])
      git(dir, ['commit', '-m', 'orphan feature'])
      const featCommit = git(dir, ['rev-parse', 'HEAD'])
      publishProtection(dir, { commit: featCommit, branch: 'feature-x', runner: 'node-test', cases: ['b'], failing: [], total: 1, skipped: 0 }, { overwrite: true })

      // Switch back to main -> resolves main baseline automatically
      git(dir, ['checkout', mainBranch])
      const resolved = resolveProtectionForHead(dir, mainCommit, hasAncestor)
      assert.equal(resolved.switched, true)
      assert.equal(resolved.protection.commit, mainCommit)
      assert.equal(protectionFor(dir).commit, mainCommit)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

test('maybeAutoAdvanceBaseline carries forward verified commits and blocks on unapproved frozen-test', () => {
  withIsolatedHome(() => {
    const dir = makeRepo({
      'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
      'a.mjs': 'export const a = () => 1\n',
      'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a', () => assert.equal(a(), 1))\n",
    })
    try {
      assert.equal(runGate(dir, { prepare: true }).decision, 'pass')
      const initHead = git(dir, ['rev-parse', 'HEAD'])

      // Edit prod code, verify, commit, auto-advance (zero rerun)
      fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = () => 1 // v2\n')
      const runRes = runGate(dir, { force: true, full: true })
      assert.equal(runRes.decision, 'pass')
      git(dir, ['add', 'a.mjs'])
      git(dir, ['commit', '-m', 'v2'])
      const head2 = git(dir, ['rev-parse', 'HEAD'])
      // Presence of ignorable untracked metadata must not block auto-advance
      fs.writeFileSync(path.join(dir, '.generation'), 'meta')

      const adv = maybeAutoAdvanceBaseline(dir, { gateMode: 'smart' })
      assert.equal(adv.advanced, true, JSON.stringify(adv))
      assert.equal(adv.reason, 'baseline-carried-forward')
      assert.equal(protectionFor(dir).commit, head2)
      assert.notEqual(head2, initHead)

      // Modify a protected test file and commit -> auto-advance MUST refuse
      fs.writeFileSync(path.join(dir, 'tests/a.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from '../a.mjs'; test('a', () => assert.equal(a(), 1)) // mod\n")
      git(dir, ['add', 'tests/a.test.mjs'])
      git(dir, ['commit', '-m', 'mod protected test'])
      const advBlocked = maybeAutoAdvanceBaseline(dir, { gateMode: 'smart' })
      assert.equal(advBlocked.advanced, false)
      assert.equal(advBlocked.reason, 'frozen-test')
      const head3Digest = computeTreeDigest(dir, { ref: 'HEAD' })
      const advBlockedVerified = maybeAutoAdvanceBaseline(dir, { gateMode: 'smart', verifiedTreeDigest: head3Digest })
      assert.equal(advBlockedVerified.advanced, false)
      assert.equal(advBlockedVerified.reason, 'frozen-test')
      assert.equal(protectionFor(dir).commit, head2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

test('recordSelectionRecall computes escape rate from prior subset run', () => {
  withIsolatedHome(() => {
    const dir = makeRepo({ 'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }) })
    try {
      appendRun(dir, null, {
        runner: 'node-test',
        decision: 'pass',
        reason: 'subset-green',
        scope: 'subset',
        testResult: 'passed',
        module: '.',
        verifiedTargets: ['tests/a.test.mjs'],
      })
      const stats = recordSelectionRecall(dir, {
        failingFiles: ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs', 'tests/d.test.mjs'],
        workspace: dir,
        moduleRel: '.',
      })
      assert.equal(stats.caught, 1)
      assert.equal(stats.escaped, 3)
      assert.equal(stats.total, 4)
      assert.equal(stats.recall, 0.25)
      assert.equal(readSelectionRecall(dir).recall, 0.25)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
