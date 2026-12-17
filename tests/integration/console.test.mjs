import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { cleanup, tmpProject } from '../harness/project.mjs'
import { createProjectService, resourceUri } from '../../e2e-suite/mcp/project.mjs'
import { runGate, stateFor } from '../../e2e-suite/lib/gate-core.mjs'

test('任务侧栏兼容计划方法尚无调用方的记录，切换项目后清除旧内容', () => {
  const html = fs.readFileSync(new URL('../../e2e-suite/mcp/project.html', import.meta.url), 'utf8')
  const node = (tag, text) => ({ tag, text, children: [],
    append(...items) { this.children.push(...items) },
    replaceChildren(...items) { this.children = items } })
  const view = node('div')
  const code = html.slice(html.indexOf('function taskInfo('), html.indexOf('function populate('))
  const render = new Function('$','el','stat','when','decisions',code + ';return taskInfo')(
    id => id === 'taskInfo' ? view : node('button'), node, node, String, {pass:'通过'})
  const method = { id:'price.mjs#wrap', purpose:'包装费', planned:true, status:'planned' }
  const task = { state:'planned', reason:'awaiting-verification', limit:2, files:['price.mjs'],
    methods:[method], checks:[], history:[], protectedCases:[], commit:'test' }
  render(task)
  assert.match(JSON.stringify(view), /计划中/)
  assert.match(JSON.stringify(view), /未识别/)
  render({...task,methods:[{...method,status:'verified',callers:['tests/wrap.test.mjs']}]})
  assert.match(JSON.stringify(view), /tests\/wrap.test.mjs/)
  const item={decision:'pass',regressions:[],related:[],unrelated:[],missing:[]}
  render({...task,history:[{...item,correction:{file:'a',reason:'编码',decode:['/args/0']}},
    {...item,correction:{file:'b',reason:'重新核对',source:'abc',changed:[5]}}]})
  assert.match(JSON.stringify(view),/按开工规则纠正/)
  assert.match(JSON.stringify(view),/解码位置/)
  render(null)
  assert.doesNotMatch(JSON.stringify(view), /price.mjs/)
})

test('项目预览：同名项目隔离，两条会话共享项目偏好，换根时旧绑定失效', () => {
  const dir = tmpProject({ 'a/project/.keep': '', 'b/project/.keep': '' })
  const a = path.join(dir, 'a', 'project')
  const b = path.join(dir, 'b', 'project')
  try {
    const first = createProjectService()
    const second = createProjectService()
    assert.deepEqual(first.call('project_overview').projects, [])
    first.bind([a, b])
    const [one, two] = first.call('project_overview').projects
    assert.equal(one.name, two.name)
    second.bind([a])
    const stale = second.call('project_overview')
    const saved = first.call('project_settings', { binding: one.binding, revision: 0, autoRepair: true })
    assert.equal(saved.autoRepair, true)
    assert.equal(first.call('project_overview', { binding: two.binding }).autoRepair, false)
    assert.equal(second.call('project_overview').autoRepair, true)
    assert.throws(() => second.call('project_settings',
      { binding: stale.project.binding, revision: stale.revision, autoRepair: false }), /已变化/)
    first.bind([b])
    assert.throws(() => first.call('project_settings', { binding: one.binding, revision: 1, autoRepair: false }), /已失效/)
    assert.throws(() => first.call('project_overview', { project_root: a }), /工作区绑定/)
    assert.equal(first.call('project_overview').project.binding === one.binding, false)
  } finally {
    cleanup(a)
    cleanup(b)
    cleanup(dir)
  }
})

test('MCP：文本工具和 UI 资源可读取真实运行状态，根目录更新清除旧关联', () => {
  const parent = tmpProject({ 'project/.keep': '' })
  const dir = path.join(parent, 'project')
  const alias = path.join(parent, 'workspace-alias')
  try {
    fs.symlinkSync(dir, alias, process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(stateFor(alias).stateDir, stateFor(dir).stateDir)
    const run = runGate(alias, { force: true, plan: { runner: 'mock', test: { cmd: process.execPath, args: ['-e', ''] } } })
    assert.equal(run.reason, 'green')
    const req = (id, method, params) => ({ jsonrpc: '2.0', id, method, params })
    const root = { uri: pathToFileURL(dir).href }
    const messages = [
      req(1, 'initialize', { capabilities: { roots: { listChanged: true } } }),
      req(undefined, 'notifications/initialized'),
      { jsonrpc: '2.0', id: 'roots-1', result: { roots: [root] } },
      req(2, 'tools/list'),
      req(3, 'tools/call', { name: 'project_overview' }),
      { jsonrpc:'2.0', id:'roots-1', result:{roots:[]} },
      req(6, 'tools/call', { name: 'project_overview', arguments: { view:'full' } }),
      req(4, 'resources/read', { uri: resourceUri }),
      req(undefined, 'notifications/roots/list_changed'),
      { jsonrpc: '2.0', id: 'roots-1', result: { roots: [root] } },
      req(5, 'tools/call', { name: 'project_overview' }),
    ]
    const p = spawnSync(process.execPath, [fileURLToPath(new URL('../../e2e-suite/mcp/server.mjs', import.meta.url))], {
      input: messages.map(x => JSON.stringify(x)).join('\n') + '\n', encoding: 'utf8',
    })
    assert.equal(p.status, 0, p.stderr)
    const outs = p.stdout.trim().split('\n').map(line => JSON.parse(line))
    const result = id => outs.find(p => p.id === id)?.result
    assert.ok(result(1).capabilities.resources)
    assert.equal(result(2).tools.find(t => t.name === 'project_overview')._meta.ui.resourceUri, resourceUri)
    const taskTools = result(2).tools.filter(t => t.name.startsWith('task_'))
    assert.deepEqual(taskTools.map(t => t.name).sort(),
      ['task_assets', 'task_backfill', 'task_characterize', 'task_correct_test', 'task_get', 'task_probe', 'task_repair', 'task_start', 'task_verify'])
    assert.ok(taskTools.every(t => t.inputSchema.required.includes('binding') === !t.annotations.readOnlyHint))
    assert.equal(taskTools.find(t => t.name === 'task_repair').annotations.readOnlyHint, false)
    const probe = taskTools.find(t => t.name === 'task_probe')
    assert.equal(probe.annotations.readOnlyHint, false)
    assert.equal(probe.inputSchema.properties.limit.maximum, 8)
    assert.ok(taskTools.find(t => t.name === 'task_backfill').inputSchema.properties.matrix.properties.exhaustive)
    assert.equal(result(3).structuredContent.lastRun?.reason, 'green', '工作区路径别名应共享最近运行记录')
    assert.deepEqual(JSON.parse(result(3).content[0].text), result(3).structuredContent)
    assert.ok(result(3).structuredContent.etag)
    assert.equal(result(3).structuredContent.layers, undefined)
    assert.ok(result(6).structuredContent.layers)
    assert.equal(result(6).structuredContent.project.binding, result(3).structuredContent.project.binding)
    assert.ok(result(3).content[0].text.length < result(6).content[0].text.length)
    assert.match(result(4).contents[0].text, /ui\/initialize/)
    assert.equal(result(4).contents[0].mimeType, 'text/html;profile=mcp-app')
    assert.equal(outs.filter(p => p.method === 'roots/list').length, 2)
    assert.deepEqual(result(5).structuredContent.projects, [])
  } finally {
    if (fs.existsSync(alias)) fs.unlinkSync(alias)
    cleanup(dir)
    cleanup(parent)
  }
})
