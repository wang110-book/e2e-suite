import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { listRuns, protectionFor } from '../../e2e-suite/lib/project-store.mjs'

const AG_HOOK = path.resolve('e2e-suite/hooks/antigravity.mjs')
const ZC_HOOK = path.resolve('e2e-suite/hooks/gate-hook.mjs')

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-p9-flow-'))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
  fs.writeFileSync(path.join(dir, 'calc.mjs'), 'export const add = (a, b) => a + b\n')
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'tests/calc.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from '../calc.mjs'; test('add', () => assert.equal(add(1, 2), 3))\n")
  git(dir, ['init'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  git(dir, ['config', 'user.name', 'Test'])
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'init'])
  return dir
}

function runAgHook(payload, home) {
  const r = spawnSync(process.execPath, [AG_HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, E2E_SUITE_HOME: home, E2E_SUITE_AUTO_BASELINE: '0' },
    windowsHide: true,
    timeout: 60_000,
  })
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout.trim() || '{}')
}

function runZcHook(payload, home, cwd) {
  return spawnSync(process.execPath, [ZC_HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, E2E_SUITE_HOME: home, E2E_SUITE_AUTO_BASELINE: '0', ZCODE_PROJECT_DIR: cwd },
    windowsHide: true,
    timeout: 60_000,
  })
}

test('Antigravity PreToolUse commit -> PostToolUse advance -> push -> Stop runs tests only once', () => {
  const dir = makeRepo()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-p9-ag-home-'))
  const prevHome = process.env.E2E_SUITE_HOME
  process.env.E2E_SUITE_HOME = home
  try {
    // Prepare initial baseline
    const prep = spawnSync(process.execPath, [path.resolve('e2e-suite/lib/gate-cli.mjs'), 'prepare', dir], {
      env: { ...process.env, E2E_SUITE_HOME: home, E2E_SUITE_AUTO_BASELINE: '0' },
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.equal(prep.status, 0, prep.stdout + prep.stderr)

    const countRuns = () => (listRuns(dir, { limit: 50 }).items || []).filter(r => r.trigger !== 'prepare').length

    // Edit & stage
    fs.writeFileSync(path.join(dir, 'calc.mjs'), 'export const add = (a, b) => a + b // v2\n')
    git(dir, ['add', 'calc.mjs'])

    // 1) PreToolUse: git commit runs verification once and allows commit
    const preCommit = runAgHook({
      hookEventName: 'PreToolUse',
      cwd: dir,
      workspacePaths: [dir],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "v2"' } },
    }, home)
    assert.equal(preCommit.decision, 'allow')
    const afterPreCommitRuns = countRuns()
    assert.equal(afterPreCommitRuns, 1, 'should execute tests exactly once on pre-commit')

    // Execute real commit
    git(dir, ['commit', '-m', 'v2'])
    const newHead = git(dir, ['rev-parse', 'HEAD'])

    // 2) PostToolUse: run_command commit auto-advances protection.json with zero extra runs
    runAgHook({
      hookEventName: 'PostToolUse',
      cwd: dir,
      workspacePaths: [dir],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "v2"' } },
    }, home)
    assert.equal(protectionFor(dir).commit, newHead)
    assert.equal(countRuns(), afterPreCommitRuns, 'auto-advance must add zero extra test runs')

    // 3) PreToolUse: git push passes in 0s (head protected / CAS matched)
    const prePush = runAgHook({
      hookEventName: 'PreToolUse',
      cwd: dir,
      workspacePaths: [dir],
      toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } },
    }, home)
    assert.equal(prePush.decision, 'allow')
    assert.equal(countRuns(), afterPreCommitRuns, 'push must reuse snapshot with zero extra runs')

    // 4) Stop passes with zero extra runs
    const stop = runAgHook({
      hookEventName: 'Stop',
      cwd: dir,
      workspacePaths: [dir],
      fullyIdle: true,
      terminationReason: 'NO_TOOL_CALL',
    }, home)
    assert.equal(stop.decision, 'stop')
    assert.equal(countRuns(), afterPreCommitRuns, 'Stop after commit+push must run zero extra tests')
  } finally {
    if (prevHome === undefined) delete process.env.E2E_SUITE_HOME
    else process.env.E2E_SUITE_HOME = prevHome
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('ZCode PreToolUse Bash denies partial staging (exit 2) and allows verified commit + push (exit 0)', () => {
  const dir = makeRepo()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-p9-zc-home-'))
  const prevHome = process.env.E2E_SUITE_HOME
  process.env.E2E_SUITE_HOME = home
  try {
    // Partial staging must exit 2
    fs.writeFileSync(path.join(dir, 'calc.mjs'), 'export const add = (a, b) => a + b // staged\n')
    git(dir, ['add', 'calc.mjs'])
    fs.writeFileSync(path.join(dir, 'calc.mjs'), 'export const add = (a, b) => a + b // unstaged\n')
    const denied = runZcHook({
      hook_event_name: 'PreToolUse',
      cwd: dir,
      tool_input: { command: 'git commit -m "partial"' },
    }, home, dir)
    assert.equal(denied.status, 2)
    assert.match(denied.stderr, /部分暂存/)

    // Fully stage -> allowed and verified once
    git(dir, ['add', 'calc.mjs'])
    const allowed = runZcHook({
      hook_event_name: 'PreToolUse',
      cwd: dir,
      tool_input: { command: 'git commit -m "full"' },
    }, home, dir)
    assert.equal(allowed.status, 0, allowed.stderr)
    const runCount = (listRuns(dir, { limit: 50 }).items || []).length
    assert.equal(runCount, 1)

    git(dir, ['commit', '-m', 'full'])
    const pushAllowed = runZcHook({
      hook_event_name: 'PreToolUse',
      cwd: dir,
      tool_input: { command: 'git push origin main' },
    }, home, dir)
    assert.equal(pushAllowed.status, 0, pushAllowed.stderr)
    assert.equal((listRuns(dir, { limit: 50 }).items || []).length, 1)
  } finally {
    if (prevHome === undefined) delete process.env.E2E_SUITE_HOME
    else process.env.E2E_SUITE_HOME = prevHome
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  }
})
