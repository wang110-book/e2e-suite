import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseGitIntent, detectPartialStaging, evaluateGitCommandGate } from '../../e2e-suite/lib/git-command-guard.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
}

test('parseGitIntent ignores quoted strings, non-commit/push commands, and dry-run', () => {
  assert.equal(parseGitIntent('echo "git commit -m hi"').matched, false)
  assert.equal(parseGitIntent('git log --oneline -n 5').matched, false)
  assert.equal(parseGitIntent('git status -sb').matched, false)
  assert.equal(parseGitIntent('git commit --dry-run -m "x"').dryRun, true)
  assert.equal(parseGitIntent('git push --dry-run origin main').dryRun, true)
  assert.equal(parseGitIntent('git push -n origin main').dryRun, true)
})

test('parseGitIntent detects commit/push, -C/cd directories, --amend, and refuses --no-verify bypass', () => {
  const cwd = path.resolve(os.tmpdir(), 'repo-root')
  const cdCommit = parseGitIntent('cd sub && git commit -m "feat"', { cwd })
  assert.equal(cdCommit.matched, true)
  assert.equal(cdCommit.action, 'commit')
  assert.equal(cdCommit.targetDir, path.resolve(cwd, 'sub'))

  const dashCPush = parseGitIntent('git -C packages/app push origin main', { cwd })
  assert.equal(dashCPush.matched, true)
  assert.equal(dashCPush.action, 'push')
  assert.equal(dashCPush.targetDir, path.resolve(cwd, 'packages/app'))

  const noVerify = parseGitIntent('git commit --no-verify -m "bypass"', { cwd })
  assert.equal(noVerify.matched, true)
  assert.equal(noVerify.action, 'commit')
  assert.equal(noVerify.noVerifyFlag, true)
  assert.equal(noVerify.skipEnv, false, '--no-verify must never set skipEnv')
  assert.equal(noVerify.dryRun, false, '-n/--no-verify on commit is NOT dry-run')

  const shortNoVerify = parseGitIntent('git commit -nam "x"', { cwd })
  assert.equal(shortNoVerify.noVerifyFlag, true)
  assert.equal(shortNoVerify.commitAll, true)

  const amend = parseGitIntent('git commit --amend --no-edit', { cwd })
  assert.equal(amend.amend, true)
  assert.equal(amend.matched, true)
})

test('parseGitIntent supports POSIX and PowerShell syntax variants', () => {
  const cwd = path.resolve(os.tmpdir(), 'repo-pwsh')
  const posixSkip = parseGitIntent('TEST_GATE_SKIP=1 git commit -m "hotfix"', { cwd, env: {} })
  assert.equal(posixSkip.matched, true)
  assert.equal(posixSkip.skipEnv, true)

  const pwshSkip = parseGitIntent("$env:TEST_GATE_SKIP='1'; git commit -m \"hotfix\"", { cwd, env: {} })
  assert.equal(pwshSkip.matched, true)
  assert.equal(pwshSkip.skipEnv, true)

  const pwshCall = parseGitIntent('& "git.exe" commit -m "msg"', { cwd, env: {} })
  assert.equal(pwshCall.matched, true)
  assert.equal(pwshCall.action, 'commit')

  const pwshBacktick = parseGitIntent('git commit -m `"escaped`"', { cwd, env: {} })
  assert.equal(pwshBacktick.matched, true)
  assert.equal(pwshBacktick.action, 'commit')

  const pwshCd = parseGitIntent('Set-Location sub; git push origin main', { cwd, env: {} })
  assert.equal(pwshCd.matched, true)
  assert.equal(pwshCd.action, 'push')
  assert.equal(pwshCd.targetDir, path.resolve(cwd, 'sub'))
})

test('detectPartialStaging catches staged vs working-tree mismatch and allows clean full staging', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-p9-partial-'))
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
    fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = () => 1\n')
    fs.writeFileSync(path.join(dir, 'a.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from './a.mjs'; test('a', () => assert.equal(a(), 1))\n")
    git(dir, ['init'])
    git(dir, ['config', 'user.email', 'test@example.com'])
    git(dir, ['config', 'user.name', 'Test'])
    git(dir, ['add', '.'])
    git(dir, ['commit', '-m', 'init'])

    // Stage one version of a.mjs, then edit a.mjs again (classic partial staging mismatch)
    fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = () => 2\n')
    git(dir, ['add', 'a.mjs'])
    fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = () => 3\n')

    const partial = detectPartialStaging(dir)
    assert.equal(partial.partial, true)
    assert.ok(partial.overlappingFiles.includes('a.mjs'))

    const prevHome = process.env.E2E_SUITE_HOME
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-p9-partial-home-'))
    process.env.E2E_SUITE_HOME = home
    try {
      const denied = evaluateGitCommandGate('git commit -m "partial"', { cwd: dir, env: {} })
      assert.equal(denied.decision, 'deny')
      assert.equal(denied.reason, 'partial-staging')
    } finally {
      if (prevHome === undefined) delete process.env.E2E_SUITE_HOME
      else process.env.E2E_SUITE_HOME = prevHome
      fs.rmSync(home, { recursive: true, force: true })
    }

    // Re-stage fully -> no longer partial
    git(dir, ['add', 'a.mjs'])
    const clean = detectPartialStaging(dir)
    assert.equal(clean.partial, false)
    assert.equal(clean.hasStaged, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
