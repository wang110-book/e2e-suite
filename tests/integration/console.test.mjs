import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { cleanup, tmpProject } from '../harness/project.mjs'
import { createProjectService, resourceUri } from '../../e2e-suite/mcp/project.mjs'
import { pickFolder } from '../../e2e-suite/mcp/folder-picker.mjs'
import { recentChoices, recentFolders } from '../../e2e-suite/mcp/antigravity-projects.mjs'
import { runGate, stateFor } from '../../e2e-suite/lib/gate-core.mjs'

test('反重力只列有效本地目录，重复项目合并，选择只能使用当前列表签发的标识', t => {
  const dir = tmpProject({'配置/bad.json':'{','项目 1/.keep':'','项目 2/.keep':''})
  t.after(()=>cleanup(dir))
  const folder = path.join(dir,'配置')
  const file = path.join(folder,'projects.json')
  const one = fs.realpathSync.native(path.join(dir,'项目 1'))
  const two = fs.realpathSync.native(path.join(dir,'项目 2'))
  const gitFolder = {folderUri:pathToFileURL(one).href}
  const resources = [{gitFolder},{gitFolder},{folder:{folderUri:pathToFileURL(two).href}},
    {gitFolder:{folderUri:'https://example.com'}},{gitFolder:{folderUri:'file://remote/share/project'}},
    {gitFolder:{folderUri:pathToFileURL(path.join(dir,'失效')).href}}]
  fs.writeFileSync(file,JSON.stringify({projectResources:{resources}}))
  const list = recentChoices(()=>recentFolders(folder))
  assert.deepEqual(list.list([]).map(p=>p.root),[one,two])
  const [item] = list.list([two])
  assert.throws(()=>list.select(one),/路径已变化/)
  assert.equal(list.select(item.choice),one)
  assert.throws(()=>list.select(item.choice),/路径已变化/)
  const stale = list.list([])[0]
  fs.unlinkSync(file)
  assert.throws(()=>list.select(stale.choice),/路径已变化/)
})

test('面板运行一次返回同一份结果与历史，普通工具保持原结构', t=>{
  const root = tmpProject({'package.json':'{"scripts":{"test":"node --test"}}',
    'ok.test.mjs':"import test from 'node:test'; test('ok',()=>{})"})
  t.after(()=>cleanup(root))
  const service=createProjectService()
  service.bind([root])
  const {binding}=service.call('project_overview',{view:'projects'}).projects[0]
  const result=service.call('project_run',{binding,view:'panel'})
  assert.equal(result.testResult,'passed')
  assert.ok(result.runId)
  assert.equal(result.page.lastRun.id,result.runId)
  assert.equal(result.page.runs.items.length,1)
  assert.equal(result.page.timeline[0].id,result.runId)
  assert.equal(result.page.timeline[0].decision,'pass')
  assert.equal(service.call('project_overview',{view:'compact'}).timeline,undefined)
  assert.throws(()=>service.call('runs_list',{binding,unreviewed:'yes'}),/布尔值/)
  assert.deepEqual(service.call('runs_list',{binding,unreviewed:true}).items,[])
  fs.writeFileSync(path.join(root,'ok.test.mjs'),"import test from 'node:test';test('ok',()=>{throw Error('fail')})")
  const red = service.call('project_run',{binding,view:'panel'})
  assert.equal(red.page.quality.unreviewed,1)
  assert.deepEqual(service.call('runs_list',{binding,unreviewed:true}).items.map(r=>r.id),[red.runId])
  service.call('run_review',{binding,id:red.runId,verdict:'confirmed'})
  assert.deepEqual(service.call('runs_list',{binding,unreviewed:true}).items,[])
  assert.equal(result.page.project.binding,binding)
  assert.equal(result.policy.budgetMs,1200000)
  assert.equal(service.call('project_overview',{view:'compact'}).page,undefined)
})

test('首屏列出单根与直接子项目，浏览不切换默认项目，换根后子项目也失效', t => {
  const dir = tmpProject({
    '工作区/应用/package.json':'{}', '工作区/工具/应用/pytest.ini':'',
    '工作区/node_modules/package.json':'{}','工作区/.git/config':'','外部/package.json':'{}',
  })
  const root = path.join(dir,'工作区')
  const external = path.join(dir,'外部')
  const alias = path.join(root,'链接')
  t.after(()=>cleanup(dir))
  fs.symlinkSync(external,alias,process.platform==='win32'?'junction':'dir')
  const service = createProjectService()
  const list = (view,binding) => service.call('project_overview',{view,binding})
  service.bind([root,root])
  const {projects,candidates} = list('projects')
  assert.deepEqual(projects.map(p=>p.root),[root])
  assert.deepEqual(candidates.map(p=>p.root),[path.join(root,'应用')])
  assert.equal(list('projects').candidates[0].binding,candidates[0].binding)
  for (const name of ['模型.sln','插件.csproj','requirements.txt']) {
    const file = path.join(root,'工具',name)
    fs.writeFileSync(file,'')
    assert.ok(list('projects').candidates.some(p=>p.name==='工具'),name)
    fs.unlinkSync(file)
  }
  const items = list('folders',projects[0].binding).folders
  assert.deepEqual(items.map(p=>p.name).sort(),['工具','应用'].sort())
  const tools = items.find(p=>p.name==='工具')
  const [app] = list('folders',tools.binding).folders
  assert.equal(list('full',app.binding).project.root,path.join(root,'工具','应用'))
  assert.equal(list('full').project.root,root)
  assert.throws(()=>list('folders',external),/绑定/)
  fs.renameSync(path.join(root,'工具'),path.join(root,'原工具'))
  fs.symlinkSync(external,path.join(root,'工具'),process.platform==='win32'?'junction':'dir')
  assert.throws(()=>list('folders',tools.binding),/变化/)
  service.bind([external])
  assert.throws(()=>list('full',app.binding),/绑定/)
})

test('客户端刷新目录时等候最新 roots，反重力识别扩展，拒绝绕过工作区', () => {
  const root = tmpProject({'空项目/.keep':''})
  try {
    const extensions = {'com.google.antigravity/ui':{entrypoints:['global']},'io.modelcontextprotocol/ui':{}}
    const request = (id,method,params) => ({jsonrpc:'2.0',id,method,params})
    const call = (id,name,args) => request(id,'tools/call',{name,arguments:args})
    const messages = [
      request(1,'initialize',{capabilities:{extensions,roots:{listChanged:true}}}),
      request(undefined,'notifications/initialized'),
      call(2,'project_overview',{view:'projects'}),
      {id:'roots-1',result:{roots:[{uri:pathToFileURL(root).href}]}},
      call(3,'project_overview',{view:'projects',refresh:true}),
      {id:'roots-2',result:{roots:[]}},
      call(4,'project_pick_folder',{}),
      request(5,'initialize',{capabilities:{extensions}}),
      request(6,'tools/list'),
      call(7,'project_pick_folder',{path:root}),
      call(8,'project_overview',{view:'projects'}),
    ]
    const env = { ...process.env, E2E_SUITE_FOLDER_PICKER:'1', E2E_SUITE_HOST:'antigravity', E2E_SUITE_RECENT_PROJECTS:'1' }
    for (const key of ['CI','SSH_CONNECTION','CODESPACES','REMOTE_CONTAINERS','ZCODE_PROJECT_DIR','CLAUDE_PROJECT_DIR']) delete env[key]
    const p = spawnSync(process.execPath,[fileURLToPath(new URL('../../e2e-suite/mcp/server.mjs',import.meta.url))],
      {env,encoding:'utf8',input:messages.map(x=>JSON.stringify(x)).join('\n')+'\n'})
    assert.equal(p.status,0,p.stderr)
    const replies = p.stdout.trim().split('\n').map(line=>JSON.parse(line))
    const result = id => replies.find(m=>m.id===id).result
    const page = result(2).structuredContent
    assert.equal(page.host.host,'antigravity')
    assert.equal(page.host.surfaces.rootsBinding,true)
    assert.equal(page.host.surfaces.stopHook,true)
    assert.equal(page.projects[0].root,fs.realpathSync.native(root))
    assert.equal(page.canPick,false)
    assert.equal(page.canListRecent,false)
    assert.deepEqual(result(3).structuredContent.projects,[])
    assert.equal(result(4).isError,true)
    assert.deepEqual(result(6).tools.find(t=>t.name==='project_pick_folder')._meta.ui.visibility,['app'])
    assert.equal(result(7).isError,true)
    assert.equal(result(8).structuredContent.canPick,true)
    assert.equal(result(8).structuredContent.canListRecent,true)
    assert.equal(result(8).structuredContent.recent,undefined)
    assert.deepEqual(result(6).tools.find(t=>t.name==='project_recent')._meta.ui.visibility,['app'])
  } finally { cleanup(root) }
})

test('目录选择器取消不授权，接受带空格的中文目录，命令中没有项目路径',async t=>{
  const root = tmpProject({'示例 项目/.keep':''})
  t.after(()=>cleanup(root))
  const folder = path.join(root,'示例 项目')
  for (const platform of ['win32','darwin','linux']) {
    assert.equal(await pickFolder(async()=>({stdout:''}),platform),null)
    const actual = await pickFolder(async(program,args)=>{
      assert.ok(!args.join(' ').includes(folder))
      return {stdout:folder+'\n'}
    },platform)
    assert.equal(actual,fs.realpathSync.native(folder))
  }
})

test('任务侧栏兼容计划方法尚无调用方的记录，切换项目后清除旧内容', () => {
  const html = fs.readFileSync(new URL('../../e2e-suite/mcp/project.html', import.meta.url), 'utf8')
  const node = (tag, text) => ({ tag, text, children: [],
    append(...items) { this.children.push(...items) },
    replaceChildren(...items) { this.children = items } })
  const view = node('div')
  const code = html.slice(html.indexOf('function pill('),html.indexOf('function icon(')) +
    html.slice(html.indexOf('function taskInfo('), html.indexOf('function populate('))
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
  render({...task,state:'completed-with-history',reason:'unrelated-failures'})
  assert.match(JSON.stringify(view),/本次检查通过，仍有历史失败/)
  assert.equal(view.children[0].children[0].children[0].className,'pill pill-warn')
  render({...task,state:'pending',reason:'historical-dependency',assessment:{dependencies:['stock']}})
  assert.match(JSON.stringify(view),/存在关联风险，待复核/)
  assert.match(JSON.stringify(view),/可能影响当前需求/)
  render({...task,state:'pending',reason:'boundary-review',assessment:{boundaryGaps:[{method:'price.mjs#wrap',detail:'x 负数边界'}]}})
  assert.match(JSON.stringify(view),/存在未覆盖边界，待复核/)
  assert.match(JSON.stringify(view),/未覆盖边界/)
  assert.match(JSON.stringify(view),/wrap：x 负数边界/)
  render(null)
  assert.doesNotMatch(JSON.stringify(view), /price.mjs/)
})

test('项目预览：同名项目隔离，两条会话共享项目设置，换根时旧绑定失效', () => {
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
    const saved = first.call('settings_update', { binding: one.binding, scope: 'project', revision: first.call('project_overview', { binding: one.binding }).revision, operationId: 'op-1', patch: { gateMode: 'strict' } })
    assert.equal(saved.values.gateMode, 'strict')
    assert.equal(first.call('project_overview', { binding: two.binding }).values.gateMode, 'smart')
    assert.equal(second.call('project_overview').values.gateMode, 'strict')
    assert.throws(() => second.call('settings_update',
      { binding: stale.project.binding, scope: 'project', revision: stale.revision, operationId: 'op-2', patch: { gateMode: 'standard' } }), /已变化/)
    first.bind([b])
    assert.throws(() => first.call('settings_update', { binding: one.binding, scope: 'project', revision: saved.revision, operationId: 'op-3', patch: { gateMode: 'standard' } }), /已失效/)
    assert.throws(() => first.call('project_overview', { project_root: a }), /工作区绑定/)
    assert.equal(first.call('project_overview').project.binding === one.binding, false)
  } finally {
    cleanup(a)
    cleanup(b)
    cleanup(dir)
  }
})

test('控制面板 UI 契约：包含三模式切换器且移除 L0-L5/scopeBar/toolPacks/designGoals/l5/driftDialog', () => {
  const html = fs.readFileSync(path.resolve('e2e-suite/mcp/project.html'), 'utf8')
  assert.ok(html.includes('id="modeBar"'), '应包含 #modeBar')
  assert.ok(html.includes('智能模式') && html.includes('标准模式') && html.includes('严格模式'))
  for (const gone of ['id="levelBar"', 'id="scopeBar"', 'id="toolPacksBox"', 'id="designGoalsBox"', 'id="l5PipelineBox"', 'id="driftDialog"']) {
    assert.equal(html.includes(gone), false, `不应再包含 ${gone}`)
  }
})

test('MCP：文本工具和 UI 资源可读取真实运行状态，根目录更新清除旧关联', () => {
  const parent = tmpProject({ 'project/.keep': '' })
  const dir = path.join(parent, 'project')
  const alias = path.join(parent, 'workspace-alias')
  try {
    fs.symlinkSync(dir, alias, process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(stateFor(alias).stateDir, stateFor(dir).stateDir)
    const run = runGate(alias, { force: true, plan: { runner: 'mock', test: { cmd: process.execPath, args: ['-e', 'console.log("TAP version 13\\nok 1 - smoke\\n1..1")'] } } })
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
      ['task_assets', 'task_get', 'task_start', 'task_verify'])
    assert.ok(taskTools.every(t => t.inputSchema.required.includes('binding') === !t.annotations.readOnlyHint))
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

test('project_overview full 包含 gateStatus 与 family，compact 保持精简', t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'ok.test.mjs': "import test from 'node:test'; test('ok',()=>{})",
  })
  t.after(() => cleanup(root))
  const st = stateFor(root)
  fs.mkdirSync(st.stateDir, { recursive: true })
  fs.writeFileSync(st.markerPath, 'src/service.js\nwebui/index.html\n')
  fs.writeFileSync(st.quarantinePath, JSON.stringify({ 'flaky.test.mjs': { flakyHits: 2, greenStreak: 0, quarantinedAt: '2026-12-20T00:00:00.000Z' } }))
  const service = createProjectService()
  service.bind([root])
  const { binding } = service.call('project_overview', { view: 'projects' }).projects[0]
  const full = service.call('project_overview', { binding, view: 'full' })
  assert.ok(full.gateStatus)
  assert.deepEqual(full.gateStatus.dirty, ['src/service.js', 'webui/index.html'])
  assert.equal(full.gateStatus.changeSurface?.jointE2eSuggested, true)
  assert.ok(full.gateStatus.quarantine?.['flaky.test.mjs'])
  assert.ok(Array.isArray(full.gateStatus.logTail))
  assert.ok(full.family)
  assert.ok(Array.isArray(full.family.plan))
  assert.ok(Array.isArray(full.family.members))
  assert.ok(Array.isArray(full.family.conflicts))
  const compact = service.call('project_overview', { binding, view: 'compact' })
  assert.equal(compact.gateStatus, undefined)
  assert.equal(compact.family, undefined)
})

test('project_reset 仅在支持 MCP Apps UI 时暴露并可用，按 binding 重置门禁缓存', t => {
  const dir = tmpProject({
    'a/package.json': '{"scripts":{"test":"node --test"}}',
    'a/ok.test.mjs': "import test from 'node:test'; test('ok',()=>{})",
    'b/package.json': '{"scripts":{"test":"node --test"}}',
  })
  t.after(() => cleanup(dir))
  const a = path.join(dir, 'a')
  const b = path.join(dir, 'b')
  const st = stateFor(a)
  fs.mkdirSync(st.stateDir, { recursive: true })
  fs.writeFileSync(st.markerPath, 'index.js\n')
  fs.writeFileSync(st.quarantinePath, JSON.stringify({ 't': { flakyHits: 2, greenStreak: 0 } }))
  const service = createProjectService()
  service.bind([a])
  const binding = service.call('project_overview', { view: 'projects' }).projects[0].binding
  assert.equal(service.call('project_overview', { view: 'projects' }).projects[0].workspaceBound, true)
  const sub = service.call('project_overview', { binding, view: 'folders' })
  assert.ok(Array.isArray(sub.folders))
  service.bind([a], { workspaceBound: false })
  const pickedBinding = service.call('project_overview', { view: 'projects' }).projects[0].binding
  assert.equal(service.call('project_overview', { view: 'projects' }).projects[0].workspaceBound, false)
  const res = service.call('project_reset', { binding: pickedBinding })
  assert.ok(res.removed.includes('marker'))
  assert.ok(res.removed.includes('quarantine'))
  assert.equal(res.page.project.binding, pickedBinding)
  assert.deepEqual(res.page.gateStatus.dirty, [])
  assert.equal(res.page.gateStatus.quarantine, null)
  service.bind([b])
  assert.throws(() => service.call('project_reset', { binding: pickedBinding }), /绑定/)

  const env = { ...process.env }
  for (const key of ['CI','SSH_CONNECTION','CODESPACES','REMOTE_CONTAINERS','ZCODE_PROJECT_DIR','CLAUDE_PROJECT_DIR']) delete env[key]
  // Non-UI (CLI) client: project_reset is omitted and refused if invoked directly
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('../../e2e-suite/mcp/server.mjs', import.meta.url))], {
    env,
    input: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: {} } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'project_reset', arguments: { binding: pickedBinding } } },
    ].map(x => JSON.stringify(x)).join('\n') + '\n',
    encoding: 'utf8',
  })
  assert.equal(cli.status, 0, cli.stderr)
  const cliOuts = cli.stdout.trim().split('\n').map(l => JSON.parse(l))
  assert.equal(cliOuts.find(x => x.id === 2).result.tools.find(x => x.name === 'project_reset'), undefined)
  assert.equal(cliOuts.find(x => x.id === 3).result.isError, true)

  // UI client advertising io.modelcontextprotocol/ui: project_reset is exposed as app-only
  const ui = spawnSync(process.execPath, [fileURLToPath(new URL('../../e2e-suite/mcp/server.mjs', import.meta.url))], {
    env,
    input: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ].map(x => JSON.stringify(x)).join('\n') + '\n',
    encoding: 'utf8',
  })
  assert.equal(ui.status, 0, ui.stderr)
  const tool = JSON.parse(ui.stdout.trim().split('\n')[1]).result.tools.find(x => x.name === 'project_reset')
  assert.ok(tool)
  assert.deepEqual(tool._meta?.ui?.visibility, ['app'])
})
