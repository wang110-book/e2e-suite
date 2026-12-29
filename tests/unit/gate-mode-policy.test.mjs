import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { defaults, fields, validateSettings, migrateLegacySettings, settingsFor, changeSettings, capabilities, projectDir, protectionFor, appendRun } from '../../e2e-suite/lib/project-store.mjs'
import { modulesConfig, updateModulesConfig } from '../../e2e-suite/lib/modules-store.mjs'
import { shouldAutoInvokeModel, reasonLabel, suggestRunReview } from '../../e2e-suite/lib/qa-assistant.mjs'
import { isExcludedModelPath, configureGateModel } from '../../e2e-suite/lib/gate-model.mjs'

function makeSandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-mode-policy-'))
  const home = path.join(dir, 'home')
  const repo = path.join(dir, 'repo')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  const prevHome = process.env.E2E_SUITE_HOME
  process.env.E2E_SUITE_HOME = home
  return {
    dir, home, repo,
    cleanup() {
      if (prevHome === undefined) delete process.env.E2E_SUITE_HOME
      else process.env.E2E_SUITE_HOME = prevHome
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('defaults use smart mode and 20-minute budget with exactly 4 settings fields', () => {
  assert.deepEqual(Object.keys(fields).sort(), ['autoBaseline', 'foregroundBudgetMs', 'gateMode', 'namespaceWarnings'])
  assert.equal(defaults.gateMode, 'smart')
  assert.equal(defaults.foregroundBudgetMs, 1200000)
  assert.equal(defaults.autoBaseline, true)
  assert.equal(defaults.namespaceWarnings, true)
})

test('validateSettings rejects removed legacy fields', () => {
  for (const key of ['level', 'mode', 'profile', 'deliveryMode', 'testScope', 'taskRepair', 'repairLimit', 'autoRepair']) {
    assert.throws(() => validateSettings({ [key]: 1 }), /未知设置/)
  }
  assert.throws(() => validateSettings({ gateMode: 'manual' }), /gateMode 可选/)
  assert.deepEqual(validateSettings({ gateMode: 'strict', foregroundBudgetMs: 600000 }), { gateMode: 'strict', foregroundBudgetMs: 600000 })
})

test('migrateLegacySettings maps old fields cleanly without throwing', () => {
  assert.equal(migrateLegacySettings({ profile: 'strict' }).gateMode, 'strict')
  assert.equal(migrateLegacySettings({ testScope: 'full' }).gateMode, 'strict')
  assert.equal(migrateLegacySettings({ profile: 'balanced', deliveryMode: 'adaptive' }).gateMode, 'smart')
  assert.equal(migrateLegacySettings({ profile: 'balanced', level: 5 }).gateMode, 'smart')
  assert.equal(migrateLegacySettings({ profile: 'balanced', level: 3 }).gateMode, 'standard')
  assert.equal(migrateLegacySettings({ profile: 'light' }).gateMode, 'standard')
  assert.equal(migrateLegacySettings({ namespaceWarnings: false }).gateMode, undefined)
  assert.equal(migrateLegacySettings({ gateMode: 'strict', profile: 'light' }).gateMode, 'strict')
})

test('changeSettings only permits project and global scopes and ignores legacy keys on read', () => {
  const sb = makeSandbox()
  try {
    const pSettings = path.join(projectDir(sb.repo), 'settings')
    fs.mkdirSync(pSettings, { recursive: true })
    fs.writeFileSync(path.join(pSettings, '000000000001.json'), JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      id: 'legacy-1',
      at: new Date().toISOString(),
      scope: 'project',
      before: {},
      after: { level: 5, mode: 'autonomous', profile: 'strict', taskRepair: true, repairLimit: 3, namespaceWarnings: false },
      operationId: 'op-legacy',
      signature: 'sig',
    }))
    const loaded = settingsFor(sb.repo)
    assert.equal(loaded.values.gateMode, 'strict')
    assert.equal(loaded.values.namespaceWarnings, false)
    assert.equal('level' in loaded.values, false)
    assert.equal('taskRepair' in loaded.values, false)
    assert.equal(capabilities(loaded.values, true, false).mode, 'strict')
    assert.equal(capabilities(loaded.values, true, false).automatic, true)

    assert.throws(
      () => changeSettings(sb.repo, 'sess-1', { scope: 'session', revision: loaded.revision, operationId: 'op-s', patch: { gateMode: 'smart' } }),
      /仅支持 project 或 global/
    )
    assert.throws(
      () => changeSettings(sb.repo, 'sess-1', { scope: 'once', revision: loaded.revision, operationId: 'op-o', patch: { gateMode: 'smart' } }),
      /仅支持 project 或 global/
    )

    changeSettings(sb.repo, 'sess-1', { scope: 'project', revision: loaded.revision, operationId: 'op-p', patch: { gateMode: 'smart' } })
    assert.equal(settingsFor(sb.repo).values.gateMode, 'smart')
  } finally {
    sb.cleanup()
  }
})

test('modules-store ignores removed toolPacks and designGoals and keeps skill flags only', () => {
  const sb = makeSandbox()
  try {
    const file = path.join(projectDir(sb.repo), 'modules.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({
      toolPacks: { taskL3: false, taskRepairL4: false, l5Assets: false, gateModel: false },
      designGoals: { items: [{ id: 'g1', text: 'keep' }], driftSensitivity: 'low' },
      disabledSkills: ['foo-skill'],
    }))
    const cfg = modulesConfig(sb.repo)
    assert.deepEqual(cfg.disabledSkills, ['foo-skill'])
    assert.equal('toolPacks' in cfg, false)
    assert.equal('designGoals' in cfg, false)
    const updated = updateModulesConfig(sb.repo, { scope: 'project', disabledSkills: ['bar-skill'] })
    assert.deepEqual(updated.disabledSkills, ['bar-skill'])
  } finally {
    sb.cleanup()
  }
})

test('shouldAutoInvokeModel follows gateMode matrix', () => {
  assert.equal(shouldAutoInvokeModel('smart', 'failure-diagnosis'), true)
  assert.equal(shouldAutoInvokeModel('smart', 'blind-spot'), true)
  assert.equal(shouldAutoInvokeModel('smart', 'delivery-review'), false)
  assert.equal(shouldAutoInvokeModel('standard', 'failure-diagnosis'), false)
  assert.equal(shouldAutoInvokeModel('standard', 'blind-spot'), false)
  assert.equal(shouldAutoInvokeModel('standard', 'delivery-review'), false)
  assert.equal(shouldAutoInvokeModel('strict', 'failure-diagnosis'), true)
  assert.equal(shouldAutoInvokeModel('strict', 'blind-spot'), true)
  assert.equal(shouldAutoInvokeModel('strict', 'delivery-review'), true)
})

test('isExcludedModelPath supports trailing-slash directories and single vs double globs', () => {
  assert.equal(isExcludedModelPath('vault/token.mjs', ['vault/']), true)
  assert.equal(isExcludedModelPath('apps/web/vault/nested/a.mjs', ['vault/']), true)
  assert.equal(isExcludedModelPath('src/vault-info.mjs', ['vault/']), false)
  assert.equal(isExcludedModelPath('internal/a.mjs', ['internal/*']), true)
  assert.equal(isExcludedModelPath('internal/sub/a.mjs', ['internal/*']), false)
  assert.equal(isExcludedModelPath('internal/sub/a.mjs', ['internal/**']), true)
  assert.equal(isExcludedModelPath('app/config.json', ['internal/**']), false)
})

test('project.html keeps clean post-refactor contract without legacy once/L5/toolPacks/300000 refs', () => {
  const html = fs.readFileSync(path.resolve('e2e-suite/mcp/project.html'), 'utf8')
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1]
  assert.ok(script, 'project.html inline script missing')
  assert.doesNotThrow(() => new Function(script))
  assert.equal(html.includes('runTests({ once:'), false)
  assert.equal(html.includes("bound('project_run', { once:"), false)
  assert.equal(html.includes('L5 回归'), false)
  assert.equal(html.includes('L5 缺陷'), false)
  assert.equal(html.includes('toolPacks'), false)
  assert.equal(html.includes('|| 300000'), false)
  assert.equal(html.includes("if ($('custom'))"), false)
  assert.equal(html.includes('innerHTML'), false)
  assert.equal(html.includes("unlimitedChk.id = 'unlimitedCallsChk'"), false)

  const verifyPanel = fs.readFileSync(path.resolve('tools/verify-panel.mjs'), 'utf8')
  for (const stale of ['#profile', '#l5PipelineBox', 'l5_assets', '#toolPacksBox', '#designGoalsBox', 'autoTriggers', '#levelUnlockBox']) {
    assert.equal(verifyPanel.includes(stale), false, `verify-panel.mjs still references removed selector/tool: ${stale}`)
  }
  assert.equal(/#scope['"]\)\.(?:selectOption|inputValue|click)|#scope\s+option/.test(verifyPanel), false, 'verify-panel.mjs must not interact with removed #scope dropdown')
})

test('reasonLabel includes public-api-removed and suggestRunReview filters excluded paths from prepare commit diff', async () => {
  assert.equal(reasonLabel('public-api-removed'), '公开导出接口被移除（严格模式拦截）')

  const sb = makeSandbox()
  try {
    const git = args => execFileSync('git', args, { cwd: sb.repo, encoding: 'utf8', windowsHide: true })
    fs.mkdirSync(path.join(sb.repo, 'src'), { recursive: true })
    fs.mkdirSync(path.join(sb.repo, 'internal'), { recursive: true })
    fs.writeFileSync(path.join(sb.repo, 'src/app.mjs'), 'export const value = 1\n')
    fs.writeFileSync(path.join(sb.repo, '.env'), 'APP_ENV=dev\n')
    fs.writeFileSync(path.join(sb.repo, 'internal/notes.txt'), 'old note\n')
    git(['init'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    git(['add', '.'])
    git(['commit', '-m', 'init'])

    fs.writeFileSync(path.join(sb.repo, 'src/app.mjs'), 'export const value = 42 // normalExportValue\n')
    fs.writeFileSync(path.join(sb.repo, '.env'), 'APP_TOKEN=SUPER_SECRET_ENV_TOKEN\n')
    fs.writeFileSync(path.join(sb.repo, 'internal/notes.txt'), 'INTERNAL_PRIVATE_NOTE\n')
    git(['add', '.'])
    git(['commit', '-m', 'update'])
    const head = git(['rev-parse', 'HEAD']).trim()

    configureGateModel(sb.repo, {
      scope: 'project',
      enabled: true,
      provider: 'openai-compatible',
      authMode: 'authorized-host',
      baseUrl: 'https://model.example.test/v1',
      model: 'mock-model',
      excludePaths: ['internal/**'],
    })
    const rec = appendRun(sb.repo, 's1', {
      trigger: 'prepare',
      runner: 'node-test',
      scope: 'full',
      decision: 'pass',
      testResult: 'passed',
      reason: 'green',
      module: '.',
      commit: head,
      changedFiles: [],
    })

    let sentBody = ''
    const fetchImpl = async (_url, init) => {
      sentBody = String(init?.body || '')
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ choices: [{ message: { content: JSON.stringify({ verdict: 'confirmed', note: 'ok' }) } }] })
        },
      }
    }
    const res = await suggestRunReview(sb.repo, rec.id, { fetchImpl })
    assert.equal(res.source, 'model')
    assert.equal(sentBody.includes('normalExportValue'), true)
    assert.equal(sentBody.includes('SUPER_SECRET_ENV_TOKEN'), false)
    assert.equal(sentBody.includes('INTERNAL_PRIVATE_NOTE'), false)
  } finally {
    sb.cleanup()
  }
})

test('protectionFor returns null when missing and throws on corrupted JSON (no TOCTOU existsSync)', () => {
  const sb = makeSandbox()
  try {
    assert.equal(protectionFor(sb.repo), null)
    const pFile = path.join(projectDir(sb.repo), 'protection.json')
    fs.mkdirSync(path.dirname(pFile), { recursive: true })
    fs.writeFileSync(pFile, '{broken-json')
    assert.throws(() => protectionFor(sb.repo), /无法读取|保护基线格式异常/)
    fs.writeFileSync(pFile, '{}')
    assert.throws(() => protectionFor(sb.repo), /保护基线格式异常/)
  } finally {
    sb.cleanup()
  }
})
