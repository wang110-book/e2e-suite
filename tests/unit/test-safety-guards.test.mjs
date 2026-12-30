import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'
import { inspectTests, guardEnvironment } from '../../e2e-suite/lib/test-safety.mjs'
import { startHttpServer } from '../../e2e-suite/mcp/http-server.mjs'

const REPO = path.resolve(import.meta.dirname, '..', '..')
const cleanEnv = (extra = {}) => {
  const env = { ...process.env }
  for (const k of ['ZCODE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'E2E_SUITE_HOST', 'CI', 'E2E_SUITE_TOOLSET']) delete env[k]
  return { ...env, ...extra }
}

test('P2-05: git-write-guard blocks --git-dir, GIT_DIR and async cp.exec against protected repo', () => {
  const root = tmpProject({ 'a.txt': '1' })
  commitFixture(root)
  const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-guard-ext-'))
  try {
    const guard = path.join(REPO, 'e2e-suite/lib/git-write-guard.cjs')
    const script = `
      const cp = require('node:child_process');
      const guardRoot = ${JSON.stringify(root)};
      const gitDir = require('node:path').join(guardRoot, '.git');
      const results = {};
      try { cp.execFileSync('git', ['--git-dir=' + gitDir, 'tag', 'bad1'], { cwd: ${JSON.stringify(ext)} }); results.gitDir = 'allow' } catch (e) { results.gitDir = e.code }
      try { cp.execFileSync('git', ['tag', 'bad2'], { cwd: ${JSON.stringify(ext)}, env: { ...process.env, GIT_DIR: gitDir } }); results.envGitDir = 'allow' } catch (e) { results.envGitDir = e.code }
      cp.exec('git tag bad3', { cwd: guardRoot }, err => {
        results.asyncExec = err ? err.code : 'allow';
        console.log(JSON.stringify(results));
      });
    `
    const res = spawnSync(process.execPath, ['--require', guard, '-e', script], {
      env: { ...process.env, E2E_GUARD_ROOT: root },
      encoding: 'utf8', windowsHide: true,
    })
    assert.equal(res.status, 0, res.stderr)
    const parsed = JSON.parse(res.stdout.trim())
    assert.equal(parsed.gitDir, 'E2E_GIT_WRITE_GUARD')
    assert.equal(parsed.envGitDir, 'E2E_GIT_WRITE_GUARD')
    assert.equal(parsed.asyncExec, 'E2E_GIT_WRITE_GUARD')
  } finally {
    fs.rmSync(ext, { recursive: true, force: true })
    cleanup(root)
  }
})

test('F-05a: 静态检查只拦写操作不拦只读 statSync / existsSync(.git)', t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/stat.test.mjs': "import test from 'node:test'; import fs from 'node:fs'; import assert from 'node:assert/strict'; test('s',()=>assert.ok(fs.statSync('.git').isDirectory() && fs.existsSync('.git/HEAD')))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.deepEqual(inspectTests(root), [], '只读检查 .git 不得判为 git-internal 硬拦截')
  const r = runGate(root, { force: true, full: true })
  assert.notEqual(r.reason, 'unsafe-test-asset', JSON.stringify(r))
  // 真正的写入仍须静态拦截（既有冻结测试契约）
  const writeRoot = tmpProject({ 'tests/w.test.mjs': "import fs from 'node:fs'; fs.writeFileSync('.git/objects/x','1')" })
  t.after(() => cleanup(writeRoot))
  assert.deepEqual(inspectTests(writeRoot).map(h => h.kind), ['git-internal'])
})

test('F-05b: 测试孙进程写 .git 仍受运行时守卫保护', t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/a.test.mjs': [
      "import test from 'node:test'",
      "import { spawnSync } from 'node:child_process'",
      "test('grandchild', () => {",
      "  const seg = ['.g', 'it'].join('')",
      "  const target = process.cwd() + '/' + seg + '/grandchild_marker'",
      "  const code = \"require('node:fs').writeFileSync(process.argv[1],'pwn')\"",
      "  const r = spawnSync(process.execPath, ['-e', code, target], { stdio: 'pipe' })",
      "  if (r.status !== 0) throw new Error('grandchild blocked')",
      "})",
      '',
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  runGate(root, { force: true, full: true })
  assert.equal(fs.existsSync(path.join(root, '.git', 'grandchild_marker')), false, '孙进程不得绕过守卫写入 .git')
})

test('F-05c: 测试内调用 git tag 写命令被包装 PATH 拦截，不能写进 .git', t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/a.test.mjs': [
      "import test from 'node:test'",
      "import { spawnSync } from 'node:child_process'",
      "test('git', () => {",
      "  const r = spawnSync('git', ['tag', 'forbidden-tag'], { stdio: 'pipe', encoding: 'utf8' })",
      "  // If wrapper blocks, exit non-zero; if allowed, tag exists in .git",
      "})",
      '',
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  runGate(root, { force: true, full: true })
  const tags = execFileSync('git', ['tag', '-l', 'forbidden-tag'], { cwd: root, encoding: 'utf8' }).trim()
  assert.equal(tags, '', '测试内 git tag 不应成功写入真实仓库 .git')
})

test('F-12: HTTP 无 token 时拒绝来自 localhost 网页的跨域 Origin，但无 Origin 的本机 CLI 请求正常', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'http-f12-'))
  const root = path.join(base, 'proj')
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(root, 'package.json'), '{"scripts":{"test":"node --test"}}')
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const srv = await startHttpServer({ host: '127.0.0.1', port: 0, roots: [root], token: '', env: cleanEnv({ E2E_SUITE_HOME: path.join(base, 'home') }) })
  t.after(() => srv.close())
  const preflight = await fetch(srv.url, { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST' } })
  assert.notEqual(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5173', '无 token 时不得给本机网页跨域放行')
  const cli = await fetch(srv.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) })
  assert.equal(cli.status, 200)
})
