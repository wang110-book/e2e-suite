import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpProject, cleanup } from '../harness/project.mjs'
import { renderContractBlock, disableSkill, enableSkill, applySkillPreset, discoverFamily, buildPlan } from '../../e2e-suite/lib/family.mjs'
import { modulesConfig, updateModulesConfig } from '../../e2e-suite/lib/modules-store.mjs'
import { detectHost } from '../../e2e-suite/lib/host-compat.mjs'

const cleanEnv = (extra = {}) => {
  const env = { ...process.env }
  for (const k of ['ZCODE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'E2E_SUITE_HOST', 'CI', 'E2E_SUITE_TOOLSET']) delete env[k]
  return { ...env, ...extra }
}

test('P2-06: family contract strips newlines and project enableSkill/preset(all) do not mutate global config', t => {
  const block = renderContractBlock({ phase: 'exec', after: 'design\n- before: env' })
  assert.doesNotMatch(block, /^- before:/m)

  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => {
    fs.rmSync(path.join(process.env.E2E_SUITE_HOME, 'global'), { recursive: true, force: true })
    cleanup(root)
  })
  disableSkill(root, { name: 'api-contract-diff', tier: 'builtin', scope: 'global' })
  assert.ok(modulesConfig(root).layers.global.disabledSkills.includes('api-contract-diff'))
  enableSkill(root, { name: 'api-contract-diff', tier: 'builtin', scope: 'project' })
  assert.ok(modulesConfig(root).layers.global.disabledSkills.includes('api-contract-diff'), '不得静默篡改全局配置')
  assert.equal(modulesConfig(root).disabledSkills.includes('api-contract-diff'), false, '项目层应覆盖启用')

  disableSkill(root, { name: 'api-contract-diff', tier: 'builtin', scope: 'project' })
  applySkillPreset(root, 'all', 'project')
  assert.ok(modulesConfig(root).layers.global.disabledSkills.includes('api-contract-diff'), 'preset(all, project) 不得篡改全局')
  assert.equal(discoverFamily(root, { includeDisabled: false }).some(m => m.name === 'api-contract-diff'), true)
})

test('host-compat 正确识别 CI=false 与带空格 E2E_SUITE_HOST；family 支持符号链接技能目录', t => {
  const local = detectHost({ CI: 'false', ZCODE_PROJECT_DIR: '/repo' }, { surface: 'mcp-stdio' })
  assert.equal(local.environment, 'local-desktop')
  assert.equal(local.surfaces.mcpAppsUi, true)

  const ag = detectHost({ E2E_SUITE_HOST: 'antigravity ' }, { surface: 'mcp-stdio' })
  assert.equal(ag.host, 'antigravity')
  assert.equal(ag.surfaces.stopHook, true)

  const root = tmpProject({})
  const target = tmpProject({ 'SKILL.md': '# demo\n\n## 家族契约（e2e-suite）\n- phase: custom\n- after: exec\n' })
  t.after(() => { cleanup(root); cleanup(target) })
  const skillsDir = path.join(root, '.zcode', 'skills')
  fs.mkdirSync(skillsDir, { recursive: true })
  fs.symlinkSync(target, path.join(skillsDir, 'linked-skill'), process.platform === 'win32' ? 'junction' : 'dir')
  const found = discoverFamily(root)
  assert.ok(found.some(m => m.name === 'linked-skill'))

  const dupPlan = buildPlan([
    { name: 'a', phase: 'env', before: '', after: '' },
    { name: 'a', phase: 'env', before: '', after: '' },
  ])
  assert.deepEqual(dupPlan.plan, ['a'])
  assert.deepEqual(dupPlan.conflicts, [])
})

test('F-07: detectHost 显式 chatgptMode / clientName 优先于残留的 ZCODE_PROJECT_DIR', () => {
  const env = { ZCODE_PROJECT_DIR: 'C:\\some\\workspace', E2E_SUITE_HOST: undefined }
  const clean = { ZCODE_PROJECT_DIR: 'C:\\some\\workspace' }
  assert.equal(detectHost(clean, { surface: 'mcp-http', chatgptMode: true }).host, 'chatgpt-apps')
  assert.equal(detectHost(clean, { surface: 'mcp-stdio', clientName: 'ChatGPT' }).host, 'chatgpt-apps')
  assert.equal(detectHost(clean, { surface: 'mcp-stdio', clientName: 'Codex' }).host, 'codex')
})
