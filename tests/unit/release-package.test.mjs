import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PKG = path.join(REPO, 'e2e-suite')

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(REPO, rel), 'utf8'))
}

test('完整发行包保留 ZCode / Antigravity / Codex / ChatGPT 全部清单与一致版本', () => {
  const pkg = readJson('package.json')
  const expectedVer = pkg.version
  assert.ok(expectedVer)
  for (const file of ['case-reporter.mjs','qa-event.mjs','qa-assistant.mjs','modules-store.mjs','diagnostics.mjs','history-impact.mjs','boundary-gaps.mjs','auto-baseline.mjs','auto-baseline-runner.mjs']) {
    assert.ok(fs.existsSync(path.join(PKG,'lib',file)),file)
  }
  assert.equal(pkg.scripts?.['mcp:chatgpt'], 'node e2e-suite/mcp/http-server.mjs')

  // 三份市场清单均指向 ./e2e-suite
  const rootMkt = readJson('marketplace.json')
  assert.equal(rootMkt.plugins?.[0]?.source, './e2e-suite')
  assert.equal(rootMkt.plugins?.[0]?.version, expectedVer)

  const claudeMkt = readJson('.claude-plugin/marketplace.json')
  assert.equal(claudeMkt.plugins?.[0]?.source, './e2e-suite')
  assert.equal(claudeMkt.plugins?.[0]?.version, expectedVer)

  const codexMkt = readJson('.agents/plugins/marketplace.json')
  assert.equal(codexMkt.name, 'e2e-suite')
  assert.equal(codexMkt.plugins?.[0]?.source?.source, 'local')
  assert.equal(codexMkt.plugins?.[0]?.source?.path, './e2e-suite')

  // 三份宿主插件清单版本一致
  for (const manifestRel of [
    'e2e-suite/.zcode-plugin/plugin.json',
    'e2e-suite/.antigravity-plugin/plugin.json',
    'e2e-suite/.codex-plugin/plugin.json',
  ]) {
    const manifest = readJson(manifestRel)
    assert.equal(manifest.version, expectedVer, manifestRel)
  }
})

test('Codex 插件清单所有相对路径均基于 e2e-suite/ 插件根目录且有效', () => {
  const manifest = readJson('e2e-suite/.codex-plugin/plugin.json')
  const skillsDir = path.resolve(PKG, manifest.skills)
  assert.equal(fs.statSync(skillsDir).isDirectory(), true)
  const topSkills = fs.readdirSync(skillsDir, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .sort()
  assert.deepEqual(topSkills, ['frontend-backend-e2e', 'gate-guide', 'test-namespace'])

  const mcpConfigPath = path.resolve(PKG, manifest.mcpServers)
  assert.equal(fs.existsSync(mcpConfigPath), true)
  const mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'))
  const entry = mcpConfig.mcpServers?.['e2e-suite']
  assert.ok(entry)
  assert.equal(entry.command, 'node')
  assert.equal(entry.cwd, '.')
  assert.equal(entry.env?.E2E_SUITE_HOST, 'codex')
  const serverPath = path.resolve(PKG, entry.args[0])
  assert.equal(fs.existsSync(serverPath), true)

  const iconPath = path.resolve(PKG, manifest.interface?.composerIcon)
  assert.equal(fs.existsSync(iconPath), true)
})

test('ChatGPT Apps / Skybridge 与按需技能目录完整存在且未被 .gitignore 忽略', () => {
  const requiredFiles = [
    '.agents/plugins/marketplace.json',
    'e2e-suite/.codex-plugin/plugin.json',
    'e2e-suite/.codex-plugin/mcp.json',
    'e2e-suite/mcp/runtime.mjs',
    'e2e-suite/mcp/server.mjs',
    'e2e-suite/mcp/http-server.mjs',
    'e2e-suite/mcp/project.mjs',
    'e2e-suite/mcp/project.html',
    'e2e-suite/lib/host-compat.mjs',
    'docs/chatgpt.md',
  ]
  for (const rel of requiredFiles) {
    assert.equal(fs.existsSync(path.join(REPO, rel)), true, `missing ${rel}`)
  }

  const projectHtml = fs.readFileSync(path.join(PKG, 'mcp/project.html'), 'utf8')
  assert.match(projectHtml, /window\.openai/)
  assert.match(projectHtml, /openai:set_globals/)

  const hostCompat = fs.readFileSync(path.join(PKG, 'lib/host-compat.mjs'), 'utf8')
  assert.match(hostCompat, /chatgpt-apps/)
  assert.match(hostCompat, /codex/)

  const catalogSkills = fs.readdirSync(path.join(PKG, 'catalog/skills'), { withFileTypes: true })
    .filter(e => e.isDirectory())
  assert.equal(catalogSkills.length, 19)

  for (const rel of [
    '.agents/plugins/marketplace.json',
    'e2e-suite/.codex-plugin/plugin.json',
    'e2e-suite/.codex-plugin/mcp.json',
    'e2e-suite/mcp/http-server.mjs',
    'e2e-suite/mcp/runtime.mjs',
  ]) {
    let ignored = true
    try {
      execFileSync('git', ['check-ignore', '-q', rel], { cwd: REPO, stdio: 'pipe', windowsHide: true })
    } catch (err) {
      if (err.status === 1) ignored = false
      else throw err
    }
    assert.equal(ignored, false, `${rel} must not be ignored by .gitignore`)
  }
})
