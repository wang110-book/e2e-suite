import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { planSmartMilestone, detectDroppedPublicExports, shouldBlockFakeGreen, runGate, markEdit, stateFor } from '../../e2e-suite/lib/gate-core.mjs'
import { workspaceEnvKey } from '../../e2e-suite/lib/smart-schedule.mjs'
import { changeSettings, settingsFor, appendRun } from '../../e2e-suite/lib/project-store.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'

function makeBaseInput() {
  return {
    protection: { id: 'p-1', runner: 'node-test' },
    runner: 'node-test',
    safeSubsetEntry: true,
    entryChanged: false,
    effectiveRisk: null,
    droppedExports: [],
    hasUntrackedNonCodeAsset: false,
    frozenTest: false,
    dirtyFiles: ['src/math.mjs'],
    isNonTriggerDoc: f => /\.md$/i.test(f),
    isTestFile: f => /\.test\.mjs$/i.test(f),
    cachePlan: {
      ready: true,
      configChanged: false,
      allTestFiles: Array.from({ length: 10 }, (_, i) => `tests/t${i}.test.mjs`),
      staleFiles: ['tests/t0.test.mjs', 'tests/t1.test.mjs'],
      freshFiles: Array.from({ length: 8 }, (_, i) => `tests/t${i + 2}.test.mjs`),
      knownDeps: new Set(['src/math.mjs']),
    },
  }
}

test('planSmartMilestone runs full staleFiles closure when all 6 safety red lines pass', () => {
  const res = planSmartMilestone(makeBaseInput())
  assert.equal(res.action, 'closure')
  assert.equal(res.escalationReason, null)
  assert.deepEqual(res.targets, ['tests/t0.test.mjs', 'tests/t1.test.mjs'])
})

test('planSmartMilestone returns reuse when staleFiles is empty and safe', () => {
  const input = makeBaseInput()
  input.cachePlan.staleFiles = []
  const res = planSmartMilestone(input)
  assert.equal(res.action, 'reuse')
  assert.equal(res.escalationReason, null)
})

test('planSmartMilestone escalates to full on every single safety red line', () => {
  // 1. No protection baseline
  let inp = makeBaseInput(); inp.protection = null
  assert.deepEqual(planSmartMilestone(inp), { action: 'full', escalationReason: 'no-protection-baseline' })

  // 2. Runner subset unsafe / unsupported
  inp = makeBaseInput(); inp.safeSubsetEntry = false
  assert.deepEqual(planSmartMilestone(inp), { action: 'full', escalationReason: 'runner-subset-unsafe' })
  inp = makeBaseInput(); inp.runner = 'jest'
  assert.deepEqual(planSmartMilestone(inp), { action: 'full', escalationReason: 'runner-subset-unsafe' })

  // 3. file-cache unavailable
  inp = makeBaseInput(); inp.cachePlan.ready = false
  assert.deepEqual(planSmartMilestone(inp), { action: 'full', escalationReason: 'file-cache-unavailable' })

  // 4. Config or entry changed
  inp = makeBaseInput(); inp.cachePlan.configChanged = true
  assert.deepEqual(planSmartMilestone(inp), { action: 'full', escalationReason: 'config-or-entry-changed' })
  inp = makeBaseInput(); inp.entryChanged = true
  assert.deepEqual(planSmartMilestone(inp), { action: 'full', escalationReason: 'config-or-entry-changed' })

  // 5. High risk / droppedExports / untracked non-code asset
  inp = makeBaseInput(); inp.effectiveRisk = 'shared-config'
  assert.deepEqual(planSmartMilestone(inp), { action: 'full', escalationReason: 'high-risk-or-untracked-asset' })
  inp = makeBaseInput(); inp.droppedExports = ['calcTotal']
  assert.deepEqual(planSmartMilestone(inp), { action: 'full', escalationReason: 'high-risk-or-untracked-asset' })
  inp = makeBaseInput(); inp.hasUntrackedNonCodeAsset = true
  assert.deepEqual(planSmartMilestone(inp), { action: 'full', escalationReason: 'high-risk-or-untracked-asset' })

  // 6. Frozen test changed
  inp = makeBaseInput(); inp.frozenTest = true
  assert.deepEqual(planSmartMilestone(inp), { action: 'full', escalationReason: 'frozen-test-changed' })

  // 7. New/untracked code file not in knownDeps
  inp = makeBaseInput(); inp.dirtyFiles = ['src/math.mjs', 'src/new-module.mjs']
  assert.deepEqual(planSmartMilestone(inp), { action: 'full', escalationReason: 'untracked-code-file' })

  // 8. Blast radius >= 70%
  inp = makeBaseInput()
  inp.cachePlan.staleFiles = Array.from({ length: 7 }, (_, i) => `tests/t${i}.test.mjs`)
  assert.deepEqual(planSmartMilestone(inp), { action: 'full', escalationReason: 'blast-radius-exceeded' })

  // 9. Security/integrity delivery check issue prevents reuse even when staleFiles is empty
  inp = makeBaseInput()
  inp.cachePlan.staleFiles = []
  inp.checkIssue = 'sensitive-change'
  assert.deepEqual(planSmartMilestone(inp), { action: 'full', escalationReason: 'delivery-check-issue' })

  // Non-blocking lightweight delivery hints still follow the 6 safety red lines
  inp = makeBaseInput()
  inp.cachePlan.staleFiles = []
  inp.checkIssue = 'no-current-delta'
  assert.equal(planSmartMilestone(inp).action, 'reuse')
  inp = makeBaseInput()
  inp.checkIssue = 'new-test-required'
  assert.equal(planSmartMilestone(inp).action, 'closure')
})

test('detectDroppedPublicExports works for monorepo subdirectory projectRoot', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-exports-mono-'))
  try {
    const pkgDir = path.join(repo, 'packages', 'web')
    fs.mkdirSync(path.join(pkgDir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(pkgDir, 'src/api.mjs'), 'export function stay() { return 1 }\nexport function gone() { return 2 }\n')
    const git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true })
    git(['init'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    git(['add', '.'])
    git(['commit', '-m', 'init'])

    fs.writeFileSync(path.join(pkgDir, 'src/api.mjs'), 'export function stay() { return 2 }\n')
    assert.deepEqual(detectDroppedPublicExports(pkgDir, ['src/api.mjs']), ['gone'])
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('shouldBlockFakeGreen blocks only in strict mode (unless env override)', () => {
  const prev = process.env.E2E_SUITE_BLOCK_FAKE_GREEN
  delete process.env.E2E_SUITE_BLOCK_FAKE_GREEN
  try {
    assert.equal(shouldBlockFakeGreen('no-tests-executed', { gateMode: 'smart' }), false)
    assert.equal(shouldBlockFakeGreen('no-tests-executed', { gateMode: 'standard' }), false)
    assert.equal(shouldBlockFakeGreen('no-tests-executed', { gateMode: 'strict' }), true)
    assert.equal(shouldBlockFakeGreen('green', { gateMode: 'strict' }), false)
  } finally {
    if (prev !== undefined) process.env.E2E_SUITE_BLOCK_FAKE_GREEN = prev
  }
})

test('detectDroppedPublicExports detects removed JS exports not re-added', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-exports-'))
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'src/api.mjs'), 'export function keep() { return 1 }\nexport function removeMe() { return 2 }\n')
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
    execFileSync('git', ['add', '.'], { cwd: dir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })

    fs.writeFileSync(path.join(dir, 'src/api.mjs'), 'export function keep() { return 10 }\n')
    assert.deepEqual(detectDroppedPublicExports(dir, ['src/api.mjs']), ['removeMe'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('detectDroppedPublicExports detects removed exports across a committed edit when given baseRef', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-exports-commit-'))
  const prevHome = process.env.E2E_SUITE_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-exports-home-'))
  process.env.E2E_SUITE_HOME = home
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
    fs.writeFileSync(path.join(dir, 'src/api.mjs'), 'export function keep() { return 1 }\nexport function removeMe() { return 2 }\n')
    fs.writeFileSync(path.join(dir, 'tests/api.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { keep } from '../src/api.mjs'; test('keep', () => assert.equal(keep(), 1))\n")
    const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true })
    git(['init'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    git(['add', '.'])
    git(['commit', '-m', 'init'])
    const since = git(['rev-parse', 'HEAD']).trim()
    assert.equal(runGate(dir, { prepare: true }).decision, 'pass')

    // Mark edit before committing so obligation.since points to the pre-deletion commit
    markEdit(dir, 'src/api.mjs')
    fs.writeFileSync(path.join(dir, 'src/api.mjs'), 'export function keep() { return 1 }\n')
    git(['add', '.'])
    git(['commit', '-m', 'drop removeMe'])

    assert.deepEqual(detectDroppedPublicExports(dir, ['src/api.mjs']), [])
    assert.deepEqual(detectDroppedPublicExports(dir, ['src/api.mjs'], since), ['removeMe'])

    changeSettings(dir, null, { revision: settingsFor(dir, null).revision, operationId: 'op-strict-drop', patch: { gateMode: 'strict' } })
    const res = runGate(dir, {})
    assert.equal(res.decision, 'block')
    assert.equal(res.reason, 'public-api-removed')
    assert.deepEqual(res.droppedExports, ['removeMe'])

    // Verify smart milestone escalates to full when committed edit drops a public export
    changeSettings(dir, null, { revision: settingsFor(dir, null).revision, operationId: 'op-smart-drop', patch: { gateMode: 'smart' } })
    markEdit(dir, 'src/api.mjs')
    // Rewrite obligation.since to the pre-deletion commit to simulate committed edit in smart mode
    fs.writeFileSync(stateFor(dir).obligationPath, JSON.stringify({ since }))
    const smartRes = runGate(dir, {})
    assert.equal(smartRes.scope, 'full')
    assert.equal(smartRes.schedule?.escalationReason, 'high-risk-or-untracked-asset')
  } finally {
    if (prevHome === undefined) delete process.env.E2E_SUITE_HOME
    else process.env.E2E_SUITE_HOME = prevHome
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('workspaceEnvKey distinguishes gateMode values even when strict flag matches', () => {
  const plan = { runner: 'node-test', test: { cmd: 'node', args: ['--test'] }, build: [] }
  const kSmart = workspaceEnvKey(plan, { strict: false, values: { gateMode: 'smart' } }, null, 'abc', 'rt')
  const kStd = workspaceEnvKey(plan, { strict: false, values: { gateMode: 'standard' } }, null, 'abc', 'rt')
  const kStrict = workspaceEnvKey(plan, { strict: true, values: { gateMode: 'strict' } }, null, 'abc', 'rt')
  assert.ok(kSmart && kStd && kStrict)
  assert.notEqual(kSmart, kStd)
  assert.notEqual(kSmart, kStrict)
  assert.notEqual(kStd, kStrict)
})

test('smart milestone reuse clears obligationPath so next stop returns clean-turn', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-milestone-reuse-'))
  const prevHome = process.env.E2E_SUITE_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-milestone-home-'))
  process.env.E2E_SUITE_HOME = home
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
    fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = () => 1\n')
    fs.writeFileSync(path.join(dir, 'a.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { a } from './a.mjs'; test('a', () => assert.equal(a(), 1))\n")
    const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true })
    git(['init'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    git(['add', '.'])
    git(['commit', '-m', 'init'])
    assert.equal(runGate(dir, { prepare: true }).decision, 'pass')
    changeSettings(dir, null, { revision: settingsFor(dir, null).revision, operationId: 'op-smart-reuse', patch: { gateMode: 'smart' } })

    const beforeCommit = git(['rev-parse', 'HEAD']).trim()
    fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = () => 1 // note\n')
    // Warm cache with the exact edited content first (without committing yet)
    assert.equal(runGate(dir, { force: true, full: true }).decision, 'pass')
    // Now commit that exact content while keeping an obligation pointing before the commit
    git(['add', '.'])
    git(['commit', '-m', 'note'])
    fs.writeFileSync(stateFor(dir).obligationPath, JSON.stringify({ since: beforeCommit }))

    const reuseRes = runGate(dir, {})
    assert.equal(reuseRes.decision, 'pass')
    assert.equal(reuseRes.reason, 'verified-unchanged')
    assert.equal(fs.existsSync(stateFor(dir).obligationPath), false, 'obligationPath must be cleared on smart milestone reuse')

    const nextStop = runGate(dir, {})
    assert.equal(nextStop.reason, 'clean-turn')
  } finally {
    if (prevHome === undefined) delete process.env.E2E_SUITE_HOME
    else process.env.E2E_SUITE_HOME = prevHome
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('detectDroppedPublicExports catches multi-line export lists, multi-declarator const, and TS types', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-exports-ast-'))
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'src/mod.mjs'), 'const foo = 1; const bar = 2;\nexport const a = 10, b = 20;\nexport {\n  foo,\n  bar as renamedBar,\n};\n')
    fs.writeFileSync(path.join(dir, 'src/types.ts'), 'export interface KeepCfg { id: string }\nexport interface OldCfg { old: boolean }\nexport type OldAlias = string\nexport enum OldKind { A }\n')
    const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true })
    git(['init'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    git(['add', '.'])
    git(['commit', '-m', 'init'])

    fs.writeFileSync(path.join(dir, 'src/mod.mjs'), 'const foo = 1;\nexport const a = 10;\nexport {\n  foo,\n};\n')
    fs.writeFileSync(path.join(dir, 'src/types.ts'), 'export interface KeepCfg { id: string }\n')
    assert.deepEqual(
      detectDroppedPublicExports(dir, ['src/mod.mjs', 'src/types.ts']),
      ['OldAlias', 'OldCfg', 'OldKind', 'b', 'renamedBar'],
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('project_run({ delivery: true }) uses smart milestone closure in smart mode and full in standard mode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-delivery-smart-'))
  const prevHome = process.env.E2E_SUITE_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-delivery-home-'))
  process.env.E2E_SUITE_HOME = home
  try {
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
    for (const k of ['a', 'b', 'c', 'd']) {
      fs.writeFileSync(path.join(dir, `${k}.mjs`), `export const ${k} = () => '${k}'\n`)
      fs.writeFileSync(path.join(dir, `tests/${k}.test.mjs`), `import test from 'node:test'; import assert from 'node:assert/strict'; import { ${k} } from '../${k}.mjs'; test('${k}', () => assert.equal(${k}(), '${k}'))\n`)
    }
    const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true })
    git(['init'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    git(['add', '.'])
    git(['commit', '-m', 'init'])
    assert.equal(runGate(dir, { prepare: true }).decision, 'pass')

    const svc = createProjectService('s-delivery')
    svc.bind([dir])
    const binding = svc.call('project_overview').project.binding

    // Safe 1/4 edit in smart mode -> smart-milestone-closure (1 test, not blind full)
    fs.writeFileSync(path.join(dir, 'a.mjs'), "export const a = () => 'a' // safe edit\n")
    const smartDelivery = svc.call('project_run', { binding, delivery: true, view: 'full' })
    assert.equal(smartDelivery.scope, 'subset')
    assert.equal(smartDelivery.schedule?.reason, 'smart-milestone-closure')
    assert.equal(smartDelivery.evidence?.total, 1)

    // Standard mode delivery -> always full
    const rev = svc.call('project_overview', { binding }).revision
    svc.call('settings_update', { binding, revision: rev, operationId: 'op-del-std', patch: { gateMode: 'standard' } })
    fs.writeFileSync(path.join(dir, 'a.mjs'), "export const a = () => 'a' // std edit\n")
    const stdDelivery = svc.call('project_run', { binding, delivery: true, view: 'full' })
    assert.equal(stdDelivery.scope, 'full')
    assert.equal(stdDelivery.evidence?.total, 4)
  } finally {
    if (prevHome === undefined) delete process.env.E2E_SUITE_HOME
    else process.env.E2E_SUITE_HOME = prevHome
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  }
})
