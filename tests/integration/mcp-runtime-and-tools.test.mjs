import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { createProjectService, projectTools } from '../../e2e-suite/mcp/project.mjs'
import { createMcpRuntime } from '../../e2e-suite/mcp/runtime.mjs'
import { appendRun, projectDir, publishProtection, resetProtection } from '../../e2e-suite/lib/project-store.mjs'

const REPO = path.resolve(import.meta.dirname, '..', '..')
const SERVER_PATH = path.resolve('e2e-suite/mcp/server.mjs')
const cleanEnv = (extra = {}) => {
  const env = { ...process.env }
  for (const k of ['ZCODE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'E2E_SUITE_HOST', 'CI', 'E2E_SUITE_TOOLSET']) delete env[k]
  return { ...env, ...extra }
}

test('P1-01: modules_manage baseline_detail accepts id, gate_model accepts maxInputChars, projectTools stays under 13500 bytes', t => {
  assert.equal(projectTools.length, 15)
  assert.ok(Buffer.byteLength(JSON.stringify(projectTools), 'utf8') < 13500, 'projectTools 字节预算超限')

  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  const commit = commitFixture(root)
  publishProtection(root, { commit, runner: 'node-test', cases: ['a'], failing: [], total: 1, skipped: 0 })
  resetProtection(root)
  const svc = createProjectService('s-p1-01', { defaultView: 'full' })
  svc.bind([root])
  const binding = svc.call('project_overview').project.binding
  const { history } = svc.call('modules_manage', { binding, action: 'baseline_history' })
  assert.equal(history.length, 1)
  const { detail } = svc.call('modules_manage', { binding, action: 'baseline_detail', id: history[0].historyId })
  assert.equal(detail.isCurrent, false)
  assert.equal(detail.historyId, history[0].historyId)

  const gm = svc.call('gate_model', { binding, action: 'configure', scope: 'project', maxInputChars: 32000 })
  assert.equal(gm.maxInputChars, 32000)
})

test('P1-04: test_case_detail rejects .env and symlinks outside root and redacts secrets; HTTP blocks updater & global writes', async t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    '.env': 'DB_PASSWORD=TOP_SECRET\n',
    'tests/sample.test.mjs': "import test from 'node:test'\ntest('t', () => { const token = 'ghp_1234567890abcdefghij12345' })\n",
  })
  const outside = path.join(os.tmpdir(), 'outside-' + Date.now() + '.txt')
  fs.writeFileSync(outside, 'OUTSIDE')
  t.after(() => { try { fs.unlinkSync(outside) } catch {} cleanup(root) })

  const svc = createProjectService('s-p1-04', { defaultView: 'full' })
  svc.bind([root])
  const binding = svc.call('project_overview').project.binding
  assert.throws(() => svc.call('modules_manage', { binding, action: 'test_case_detail', file: '.env', name: 'DB_PASSWORD' }), /测试文件/)
  const ok = svc.call('modules_manage', { binding, action: 'test_case_detail', file: 'tests/sample.test.mjs', name: 't' })
  assert.doesNotMatch(ok.snippet, /ghp_1234567890abcdefghij12345/)

  try {
    fs.symlinkSync(outside, path.join(root, 'tests/escape.test.mjs'))
    assert.throws(() => svc.call('modules_manage', { binding, action: 'test_case_detail', file: 'tests/escape.test.mjs', name: 'x' }), /符号链接/)
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e
  }

  const httpSvc = createProjectService('s-http-mod', { defaultView: 'full', hostOptions: { surface: 'mcp-http' } })
  httpSvc.bind([root])
  const hb = httpSvc.call('project_overview').project.binding
  for (const args of [
    { action: 'check_update', channel: 'stable' },
    { action: 'apply_update', planToken: 'x.y' },
    { action: 'channel_info' },
    { action: 'skill_import', scope: 'global', name: 'evil', content: '# hi' },
  ]) {
    assert.throws(() => httpSvc.call('modules_manage', { binding: hb, ...args }), /HTTP/)
  }
})

test('MCP runtime: tools/list and callTool stay consistent for Antigravity, daily toolset, and restricted hosts', async t => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-mcp-smoke-'))
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }))
  const NOT_ENABLED = /未在当前目录或宿主中启用/
  const initMsg = (id, params) => ({ jsonrpc: '2.0', id, method: 'initialize', params })
  const listMsg = id => ({ jsonrpc: '2.0', id, method: 'tools/list' })
  const callMsg = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const textOf = res => res?.result?.content?.[0]?.text || ''

  // 1. Antigravity (no roots, full toolset)
  {
    const rt = createMcpRuntime({
      env: { E2E_SUITE_HOST: 'antigravity', E2E_SUITE_FOLDER_PICKER: '1', E2E_SUITE_RECENT_PROJECTS: '1' },
      surface: 'mcp-stdio',
    })
    try {
      await rt.handleMessage(initMsg(1, {
        clientInfo: { name: 'Antigravity' },
        capabilities: { extensions: { 'com.google.antigravity/ui': {}, 'io.modelcontextprotocol/ui': {} } },
      }))
      const listed = (await rt.handleMessage(listMsg(2))).result.tools.map(t => t.name)
      assert.ok(listed.includes('project_recent'), 'Antigravity tools/list must include project_recent')
      assert.ok(listed.includes('project_pick_folder'), 'Antigravity tools/list must include project_pick_folder')

      const recentRes = await rt.handleMessage(callMsg(3, 'project_recent', {}))
      assert.equal(recentRes.result.isError, false, textOf(recentRes))
      assert.ok(Array.isArray(recentRes.result.structuredContent?.recent))

      const pickRes = await rt.handleMessage(callMsg(4, 'project_pick_folder', { choice: 'non-existent-choice' }))
      assert.equal(pickRes.result.isError, true)
      assert.doesNotMatch(textOf(pickRes), NOT_ENABLED)
      assert.match(textOf(pickRes), /项目路径已变化，请刷新项目列表/)

      let seq = 10
      for (const name of listed) {
        if (name === 'project_pick_folder') continue // empty args would open a native OS folder dialog
        const toolArgs = ['test_gate_run', 'test_gate_status', 'test_gate_reset'].includes(name) ? { project_root: emptyDir } : {}
        const res = await rt.handleMessage(callMsg(seq++, name, toolArgs))
        assert.doesNotMatch(textOf(res), NOT_ENABLED, `Listed tool ${name} must not be rejected as disabled`)
      }
    } finally {
      rt.cleanup()
    }
  }

  // 2. Antigravity (E2E_SUITE_TOOLSET=daily, no roots)
  {
    const rt = createMcpRuntime({
      env: { E2E_SUITE_HOST: 'antigravity', E2E_SUITE_FOLDER_PICKER: '1', E2E_SUITE_RECENT_PROJECTS: '1', E2E_SUITE_TOOLSET: 'daily' },
      surface: 'mcp-stdio',
    })
    try {
      await rt.handleMessage(initMsg(1, {
        clientInfo: { name: 'Antigravity' },
        capabilities: { extensions: { 'com.google.antigravity/ui': {}, 'io.modelcontextprotocol/ui': {} } },
      }))
      const listed = (await rt.handleMessage(listMsg(2))).result.tools.map(t => t.name)
      assert.ok(listed.includes('project_recent'))
      assert.ok(listed.includes('project_pick_folder'))
      assert.equal(listed.includes('modules_manage'), false)

      const recentRes = await rt.handleMessage(callMsg(3, 'project_recent', {}))
      assert.equal(recentRes.result.isError, false, textOf(recentRes))
      const pickRes = await rt.handleMessage(callMsg(4, 'project_pick_folder', { choice: 'non-existent-choice' }))
      assert.doesNotMatch(textOf(pickRes), NOT_ENABLED)
      assert.match(textOf(pickRes), /项目路径已变化，请刷新项目列表/)

      const modRes = await rt.handleMessage(callMsg(5, 'modules_manage', { action: 'get' }))
      assert.equal(modRes.result.isError, true)
      assert.match(textOf(modRes), NOT_ENABLED)
    } finally {
      rt.cleanup()
    }
  }

  // 3. Restricted hosts: mcp-http strictRoots, client with roots, and ZCODE_PROJECT_DIR set
  const restrictedCases = [
    {
      label: 'mcp-http strictRoots',
      opts: { env: { E2E_SUITE_HOST: 'antigravity', E2E_SUITE_FOLDER_PICKER: '1', E2E_SUITE_RECENT_PROJECTS: '1' }, surface: 'mcp-http', strictRoots: true, initialRoots: [os.tmpdir()] },
      caps: { extensions: { 'com.google.antigravity/ui': {}, 'io.modelcontextprotocol/ui': {} } },
    },
    {
      label: 'antigravity with roots',
      opts: { env: { E2E_SUITE_HOST: 'antigravity', E2E_SUITE_FOLDER_PICKER: '1', E2E_SUITE_RECENT_PROJECTS: '1' }, surface: 'mcp-stdio' },
      caps: { roots: { listChanged: true }, extensions: { 'com.google.antigravity/ui': {}, 'io.modelcontextprotocol/ui': {} } },
    },
    {
      label: 'ZCODE_PROJECT_DIR set',
      opts: { env: { E2E_SUITE_HOST: 'antigravity', E2E_SUITE_FOLDER_PICKER: '1', E2E_SUITE_RECENT_PROJECTS: '1', ZCODE_PROJECT_DIR: os.tmpdir() }, surface: 'mcp-stdio' },
      caps: { extensions: { 'com.google.antigravity/ui': {}, 'io.modelcontextprotocol/ui': {} } },
    },
  ]
  for (const rc of restrictedCases) {
    const rt = createMcpRuntime(rc.opts)
    try {
      await rt.handleMessage(initMsg(1, { clientInfo: { name: 'Antigravity' }, capabilities: rc.caps }))
      const listed = (await rt.handleMessage(listMsg(2))).result.tools.map(t => t.name)
      assert.equal(listed.includes('project_recent'), false, `${rc.label}: must not list project_recent`)
      assert.equal(listed.includes('project_pick_folder'), false, `${rc.label}: must not list project_pick_folder`)
      const r1 = await rt.handleMessage(callMsg(3, 'project_recent', {}))
      assert.equal(r1.result.isError, true, `${rc.label}: project_recent must fail`)
      assert.match(textOf(r1), NOT_ENABLED, rc.label)
      const r2 = await rt.handleMessage(callMsg(4, 'project_pick_folder', {}))
      assert.equal(r2.result.isError, true, `${rc.label}: project_pick_folder must fail`)
      assert.match(textOf(r2), NOT_ENABLED, rc.label)
    } finally {
      rt.cleanup()
    }
  }
})

test('__global__ update works without project bound (stdio only), and project.html has single proposal form', async t => {
  // __global__ modules_manage without any project bound
  const stdioSvc = createProjectService(undefined, { hostOptions: { surface: 'mcp-stdio' } })
  stdioSvc.bind([])
  const info = await stdioSvc.call('modules_manage', { binding: '__global__', action: 'channel_info' })
  assert.equal(info.channel, 'stable')
  const httpSvc = createProjectService(undefined, { hostOptions: { surface: 'mcp-http' } })
  httpSvc.bind([])
  await assert.rejects(() => Promise.resolve().then(() => httpSvc.call('modules_manage', { binding: '__global__', action: 'channel_info' })), /远程 HTTP/)

  // Single proposal form & collapsible grouped failure inspector in project.html
  const html = fs.readFileSync(path.join(REPO, 'e2e-suite/mcp/project.html'), 'utf8')
  assert.equal(html.includes('id="proposal"'), false, 'L5 提案弹窗已移除')
  assert.match(html, /fBox\.className = 'failure-box'/, 'failure-box 应保持存在')
  assert.match(html, /el\('details'\);\s*fBox\.className = 'failure-box'/, 'failure-box 应为可折叠 <details>')
  assert.match(html, /failure-group/, '应有分类折叠 failure-group')
  assert.match(html, /meta-grid/, '应有紧凑属性网格 meta-grid')
  assert.match(html, /scroll-list/, '长列表应限制高度并滚动')
  assert.equal(html.includes('id="taskFoldBox"'), false, 'taskFoldBox 已从前端移除')
  assert.equal(html.includes('id="custom"'), false, '单次设置按钮已从总览移除')
  assert.match(html, /id="cancelRun"/, '应有一键停止按钮 #cancelRun')
  assert.match(html, /class="dialog-head"/, '弹窗应使用固定右上角关闭按钮 .dialog-head/.dialog-close')
  assert.match(html, /class="dialog-close"/, '弹窗应使用 .dialog-close 图标按钮')
  assert.match(html, /const totalSec = Math\.round\(ms \/ 1000\)/, 'formatDuration 应先四舍五入总秒数防止 9 分 60 秒')
})

test('live progress, one-click cancel_run, dynamic testCaseDetail, and green-run review confirmed option', async t => {
  const { appendRun, reviewRun, writeRunningProgress, readRunningProgress, clearRunningProgress } = await import('../../e2e-suite/lib/project-store.mjs')
  const { suggestRunReview } = await import('../../e2e-suite/lib/qa-assistant.mjs')
  const { testCaseDetail, listTestCases } = await import('../../e2e-suite/mcp/project.mjs')

  // 1. Dynamic testCaseDetail resolves template-literal & string-concatenated case names (no 文件路径无效)
  const detail = testCaseDetail(REPO, '', 'Node planned method rejects comment-only after a full successful task run')
  assert.equal(detail.file, 'tests/integration/method-evidence.test.mjs')
  assert.ok(detail.startLine >= 1)
  assert.ok(detail.snippet.includes('Node planned method rejects'))
  const all = listTestCases(REPO)
  // Acorn AST eliminates false-positive test(...) matches inside fixture strings.
  assert.ok(all.filter(x => x.file).length >= 200, `expected >= 200 resolved cases, got ${all.filter(x => x.file).length}`)

  // 2. Green run review allows 'confirmed' & suggestRunReview defaults to 'confirmed' (never 'missed')
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/slow.test.mjs': "import test from 'node:test'; test('slow', () => new Promise(r => setTimeout(r, 15000)))\n",
  })
  t.after(() => cleanup(root))
  const greenRun = appendRun(root, null, { decision: 'pass', reason: 'green', testResult: 'passed', scope: 'full', durationMs: 120, runner: 'node-test', module: '.' })
  const sug = await suggestRunReview(root, greenRun.id, { preferModel: false })
  assert.equal(sug.verdict, 'confirmed')
  assert.doesNotMatch(sug.note, /失败摘要/)
  const rv = reviewRun(root, greenRun.id, 'confirmed', '确认结果正常')
  assert.equal(rv.verdict, 'confirmed')

  // 3. readRunningProgress parses streaming case-reporter JSONL
  const cf = path.join(root, 'live.cases.jsonl')
  fs.writeFileSync(cf, JSON.stringify({ file: path.join(root, 'tests/a.test.mjs'), name: 'a', outcome: 'passed' }) + '\n' +
    JSON.stringify({ file: path.join(root, 'tests/b.test.mjs'), name: 'b', outcome: 'failing' }) + '\n{"trunc')
  writeRunningProgress(root, { active: true, startedAt: new Date().toISOString(), runner: 'node-test', scope: 'full', expectedTotal: 4, casesFile: cf, cancellable: true })
  const prog = readRunningProgress(root)
  assert.equal(prog.active, true)
  assert.equal(prog.completed, 2)
  assert.equal(prog.passed, 1)
  assert.equal(prog.failed, 1)
  assert.equal(prog.total, 4)
  assert.equal(prog.percent, 50)
  assert.equal(prog.currentFile, 'b.test.mjs')
  clearRunningProgress(root)
  assert.equal(readRunningProgress(root), null)

  // 4. One-click cancel_run kills a running forked test process cleanly
  const rt = createMcpRuntime({
    env: { E2E_SUITE_HOST: 'antigravity', E2E_SUITE_FOLDER_PICKER: '0' },
    surface: 'mcp-stdio',
    strictRoots: true,
    initialRoots: [root],
  })
  try {
    await rt.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'Antigravity' }, capabilities: { extensions: { 'com.google.antigravity/ui': {}, 'io.modelcontextprotocol/ui': {} } } } })
    const ov = await rt.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'project_overview', arguments: { view: 'projects' } } })
    const binding = ov.result.structuredContent.projects[0].binding
    const runPromise = rt.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'project_run', arguments: { binding } } })
    await new Promise(r => setTimeout(r, 600))
    const control = (action,id)=>rt.handleMessage({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'modules_manage',arguments:{binding,action,id}}})
    const { progress } = (await control('run_progress')).result.structuredContent
    assert.ok(progress.progressId)
    assert.equal((await control('cancel_run','stale')).result.structuredContent.cancelled,false)
    assert.equal((await control('cancel_run')).result.structuredContent.cancelled,false)
    const cancelRes = await control('cancel_run',progress.progressId)
    assert.equal(cancelRes.result.isError, false)
    assert.equal(cancelRes.result.structuredContent.cancelled, true)
    const runRes = await runPromise
    assert.equal(runRes.result.isError, false)
    assert.equal(runRes.result.structuredContent.cancelled, true)
  } finally {
    rt.cleanup()
  }
})

test('project_overview full 在损坏 L5/protection/model 文件时仍可返回降级信息', t => {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  t.after(() => cleanup(root))
  const pdir = projectDir(root)
  fs.mkdirSync(path.join(pdir, 'l5'), { recursive: true })
  fs.writeFileSync(path.join(pdir, 'protection.json'), '{bad')
  fs.writeFileSync(path.join(pdir, 'l5', 'defects.json'), '{bad')
  fs.writeFileSync(path.join(pdir, 'gate-model.json'), '{bad')

  const svc = createProjectService()
  svc.bind([root])
  const ov = svc.call('project_overview', { view: 'full' })
  assert.ok(ov.project)
  assert.equal(ov.protection, null)
  assert.equal(ov.gateModel, null)
  assert.match(ov.message, /保护基线读取失败/)
})

test('MCP server 异步 Worker 执行慢测试期间仍立即响应 ping', async t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'slow.test.mjs': "import test from 'node:test'; test('slow', async () => { await new Promise(r => setTimeout(r, 800)) })\n",
  })
  t.after(() => cleanup(root))
  const env = { ...process.env, E2E_SUITE_HOME: path.dirname(path.dirname(projectDir(root))) }
  const child = spawn(process.execPath, [SERVER_PATH], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map()
  createInterface({ input: child.stdout }).on('line', line => {
    const m = JSON.parse(line)
    if (m.method === 'roots/list') {
      return child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { roots: [{ uri: pathToFileURL(root).href }] } }) + '\n')
    }
    const done = pending.get(m.id)
    if (done) { pending.delete(m.id); done(m) }
  })
  const call = (id, method, params) => new Promise(resolve => {
    pending.set(id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  try {
    await call(1, 'initialize', { capabilities: { roots: { listChanged: true } } })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    const ov = await call(2, 'tools/call', { name: 'project_overview', arguments: { view: 'projects' } })
    const binding = ov.result.structuredContent.projects[0].binding
    const runPromise = call(3, 'tools/call', { name: 'project_run', arguments: { binding } })
    const pingStart = Date.now()
    const pingRes = await call(4, 'ping', {})
    const pingElapsed = Date.now() - pingStart
    assert.deepEqual(pingRes.result, {})
    assert.ok(pingElapsed < 400, `ping blocked for ${pingElapsed}ms`)
    const runRes = await runPromise
    assert.equal(runRes.result.isError, false)
  } finally {
    child.stdin.end()
    child.kill()
  }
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

test('MCP 层支持 reason 过滤运行记录与 qa_assist 复核建议/原因汇总入口', async t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/a.test.mjs': "import test from 'node:test'; test('a', () => {})\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const service = createProjectService('sess-r', { defaultView: 'full' })
  service.bind([root])
  const overview = service.call('project_overview')
  const binding = overview.project.binding

  // 造几条不同 reason 的运行记录
  appendRun(root, 'sess-r', { decision: 'unevaluated', reason: 'test-timeout', testResult: 'unknown', scope: 'full', module: '.', runner: 'node-test' })
  appendRun(root, 'sess-r', { decision: 'unevaluated', reason: 'test-timeout', testResult: 'unknown', scope: 'full', module: '.', runner: 'node-test' })
  appendRun(root, 'sess-r', { decision: 'block', reason: 'frozen-test', testResult: 'passed', scope: 'full', module: '.', runner: 'node-test' })

  const timeoutRuns = service.call('runs_list', { binding, reason: 'test-timeout' })
  assert.equal(timeoutRuns.items.length, 2, JSON.stringify(timeoutRuns))

  const ov2 = service.call('project_overview')
  assert.ok(Array.isArray(ov2.reasonBreakdown), 'project_overview 应提供 reasonBreakdown')
  const timeoutGroup = ov2.reasonBreakdown.find(g => g.reason === 'test-timeout')
  assert.ok(timeoutGroup && timeoutGroup.count === 2, JSON.stringify(ov2.reasonBreakdown))

  // qa_assist 汇总原因：模型未开启时返回本地分组与降级说明，不报错
  const summary = await service.call('qa_assist', { binding, action: 'summarize_runs' })
  assert.ok(summary && (summary.summary || Array.isArray(summary.groups)), JSON.stringify(summary))
})

test('MCP projectTools 精简后体积低于 13.5 KiB 且保留全部 15 个只读核心工具与绑定约束', () => {
  assert.equal(projectTools.length, 15)
  const bytes = Buffer.byteLength(JSON.stringify(projectTools))
  assert.ok(bytes < 13500, `expected < 13500 bytes, got ${bytes}`)
  for (const t of projectTools) {
    if (t.inputSchema.properties.binding) {
      assert.equal(t.inputSchema.required.includes('binding'), !t.annotations.readOnlyHint, t.name)
    }
  }
})
