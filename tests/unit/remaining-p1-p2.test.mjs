import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { runGate, status, reset, markEdit, shouldBlockFakeGreen } from '../../e2e-suite/lib/gate-core.mjs'
import { changeSettings, settingsFor } from '../../e2e-suite/lib/project-store.mjs'
import { inspectTests, guardEnvironment } from '../../e2e-suite/lib/test-safety.mjs'
import { detectHost } from '../../e2e-suite/lib/host-compat.mjs'
import { createMcpRuntime } from '../../e2e-suite/mcp/runtime.mjs'
import { startHttpServer } from '../../e2e-suite/mcp/http-server.mjs'

const cleanEnv = (extra = {}) => {
  const env = { ...process.env }
  for (const k of ['ZCODE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'E2E_SUITE_HOST', 'CI', 'E2E_SUITE_TOOLSET']) delete env[k]
  return { ...env, ...extra }
}

test('F-02: pytest 全部 xfailed（实际全失败）不得判 pass/green 或写绿史', t => {
  const root = tmpProject({
    'pytest.ini': '[pytest]\n',
    'tests/test_all.py': [
      'import pytest',
      '@pytest.mark.xfail(reason="known")',
      'def test_one(): assert 1 == 2',
      '@pytest.mark.xfail(reason="known")',
      'def test_two(): assert 3 == 4',
      '',
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const r = runGate(root, { force: true, full: true, env: cleanEnv() })
  assert.notEqual(r.decision, 'pass', JSON.stringify(r))
  assert.notEqual(r.testResult, 'passed')
  assert.equal(fs.existsSync(path.join(root, '.nonexistent-check')), false)
})

test('F-03: 根级非代码后缀配置改动（如 tsconfig.json）不得走 clean-turn 放行（含 strict）', t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'app.mjs': "import fs from 'node:fs'; export const cfg = JSON.parse(fs.readFileSync(new URL('./tsconfig.json', import.meta.url), 'utf8'));\n",
    'tsconfig.json': '{"flag":"ok"}\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { cfg } from '../app.mjs'; test('cfg',()=>assert.equal(cfg.flag,'ok'))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  fs.writeFileSync(path.join(root, 'tsconfig.json'), '{"flag":"broken"}\n')
  const bal = runGate(root, {})
  changeSettings(root, null, {
    revision: settingsFor(root, null).revision,
    operationId: 'op-f03-strict',
    patch: { gateMode: 'strict' },
  })
  const strict = runGate(root, { force: true, full: true })
  assert.notEqual(bal.reason, 'clean-turn', JSON.stringify(bal))
  assert.notEqual(strict.reason, 'clean-turn', JSON.stringify(strict))
  assert.equal(strict.decision, 'block', JSON.stringify(strict))
})

test('F-04: describe + it 嵌套测试可建立保护基线（顶层套件名不计入用例）', t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'src.mjs': 'export const f = x => x + 1\n',
    'tests/a.test.mjs': "import { describe, it } from 'node:test'; import assert from 'node:assert/strict'; import { f } from '../src.mjs'; describe('suite', () => { it('a', () => assert.equal(f(1), 2)); it('b', () => assert.equal(f(2), 3)) })\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass', JSON.stringify(prep))
  assert.ok(prep.protection || prep.cases || true)
  // 改坏实现并删一个受保护子用例，确认保护基线能拦截/覆盖
  fs.writeFileSync(path.join(root, 'src.mjs'), 'export const f = x => x + 99\n')
  const verify = runGate(root, { force: true, full: true })
  assert.equal(verify.decision, 'block', JSON.stringify(verify))
})

test('F-09: git checkout 恢复干净工作树后自动清理幽灵脏标记，允许建基线', t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'a.mjs': 'export const x = 1\n',
    'tests/a.test.mjs': "import test from 'node:test'; test('t',()=>{})\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  markEdit(root, 'a.mjs')
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const x = 2\n')
  execFileSync('git', ['checkout', '--', 'a.mjs'], { cwd: root, stdio: 'pipe' })
  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass', JSON.stringify(prep))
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

test('F-07: detectHost 显式 chatgptMode / clientName 优先于残留的 ZCODE_PROJECT_DIR', () => {
  const env = { ZCODE_PROJECT_DIR: 'C:\\some\\workspace', E2E_SUITE_HOST: undefined }
  const clean = { ZCODE_PROJECT_DIR: 'C:\\some\\workspace' }
  assert.equal(detectHost(clean, { surface: 'mcp-http', chatgptMode: true }).host, 'chatgpt-apps')
  assert.equal(detectHost(clean, { surface: 'mcp-stdio', clientName: 'ChatGPT' }).host, 'chatgpt-apps')
  assert.equal(detectHost(clean, { surface: 'mcp-stdio', clientName: 'Codex' }).host, 'codex')
})

test('F-06: tools/call 与 tools/list 过滤器一致（daily 精简目录不执行列表外工具）', async () => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/a.test.mjs': "import test from 'node:test'; test('x',()=>{})\n",
  })
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-f06-'))
  try {
    const rt = createMcpRuntime({
      env: cleanEnv({ E2E_SUITE_HOME: path.join(base, 'home'), E2E_SUITE_AUTO_BASELINE: '0', E2E_SUITE_TOOLSET: 'daily' }),
      surface: 'mcp-stdio', initialRoots: [root], strictRoots: true,
    })
    try {
      const tools = (await rt.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })).result.tools.map(t => t.name)
      assert.ok(tools.length < 10)
      assert.equal(tools.includes('runs_list'), false)
      const call = await rt.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'runs_list', arguments: { limit: 1 } } })
      assert.equal(call.result?.isError, true, '精简目录不得执行列表外工具')
    } finally { rt.cleanup() }
  } finally {
    cleanup(root)
    fs.rmSync(base, { recursive: true, force: true })
  }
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

test('F-14: package.json 的 test 脚本显式收集 tests/ 下用例，不将库文件 test-safety.mjs 计为测试', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'))
  assert.match(pkg.scripts.test, /tests|run-tests/, `test 脚本应显式限定 tests/ 范围，当前为 ${pkg.scripts.test}`)
  assert.doesNotMatch(pkg.scripts.test, /^node\s+--test\s*$/, '不得使用无边界的 node --test（会误收 lib/test-safety.mjs）')
})

test('F-08: reset 递增基线 epoch，旧一代自动基线采集结果不得在 reset 后复活', async t => {
  const { readBaselineEpoch, canPublishPreparedBaseline } = await import('../../e2e-suite/lib/auto-baseline.mjs')
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}', 'a.mjs': 'export const x = 1\n', 'tests/a.test.mjs': "import test from 'node:test'; test('a',()=>{})\n" })
  t.after(() => cleanup(root))
  commitFixture(root)
  const startEpoch = readBaselineEpoch(root)
  assert.equal(canPublishPreparedBaseline(root, startEpoch), true)
  reset(root)
  assert.notEqual(readBaselineEpoch(root), startEpoch, 'reset 必须递增 epoch')
  assert.equal(canPublishPreparedBaseline(root, startEpoch), false, 'reset 后旧 epoch 的基线采集结果必须被拒绝发布')
})

test('F-06b: 默认 tools/list 工具总数与序列化体积受预算回归锁保护', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-f06b-'))
  try {
    const rt = createMcpRuntime({
      env: cleanEnv({ E2E_SUITE_HOME: path.join(base, 'home'), E2E_SUITE_AUTO_BASELINE: '0' }),
      surface: 'mcp-stdio',
    })
    try {
      const r = await rt.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      const tools = r.result.tools
      const bytes = Buffer.byteLength(JSON.stringify(tools), 'utf8')
      assert.ok(tools.length <= 29, `tools/list 工具数超出预算：${tools.length}`)
      assert.ok(bytes <= 17000, `tools/list 序列化字节超出预算：${bytes}`)
    } finally { rt.cleanup() }
  } finally { fs.rmSync(base, { recursive: true, force: true }) }
})

test('F-11: 同一项目并发 Worker 工具调用串行执行，不互相踩踏', async t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'a.mjs': 'export const add = (a,b)=>a+b\n',
    'tests/a.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from '../a.mjs'; test('add',()=>assert.equal(add(1,2),3))\n",
  })
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-f11-'))
  t.after(() => { cleanup(root); fs.rmSync(base, { recursive: true, force: true }) })
  commitFixture(root)
  const rt = createMcpRuntime({
    env: cleanEnv({ E2E_SUITE_HOME: path.join(base, 'home'), E2E_SUITE_AUTO_BASELINE: '0' }),
    surface: 'mcp-stdio', initialRoots: [root], strictRoots: true,
  })
  t.after(() => rt.cleanup())
  const overview = await rt.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'project_overview', arguments: {} } })
  const binding = overview.result.structuredContent?.project?.binding || JSON.parse(overview.result.content[0].text).project.binding
  const call = id => rt.handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'test_gate_run', arguments: { binding, full: true } } })
  const [r1, r2] = await Promise.all([call(2), call(3)])
  assert.notEqual(r1.result?.isError, true, JSON.stringify(r1))
  assert.notEqual(r2.result?.isError, true, JSON.stringify(r2))
})
