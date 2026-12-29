import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { listRuns } from '../../e2e-suite/lib/project-store.mjs'
import { stateFor } from '../../e2e-suite/lib/gate-core.mjs'

const plugin = process.env.TEST_ANTIGRAVITY_PLUGIN || fileURLToPath(new URL('../../e2e-suite/',import.meta.url))
const hooks = JSON.parse(fs.readFileSync(path.join(plugin,'hooks.json'),'utf8'))['e2e-suite']
const session = 'e3d50d70-90db-4d58-b76a-d30f2809106b'
const fixture = t => {
  const root = tmpProject({
    'package.json':'{"scripts":{"test":"node --test"}}',
    '价格.mjs':'export default 9',
    'price.test.mjs':"import test from 'node:test';import assert from 'node:assert/strict';import price from './价格.mjs';test('private-case-name',()=>assert.equal(price,9))",
  })
  t.after(()=>cleanup(root))
  return root
}
function dispatch(root,event,extra={},env={}) {
  const handler = event==='Stop' ? hooks.Stop[0] : hooks.PostToolUse.find(group=>new RegExp(group.matcher).test(extra.toolCall.name)).hooks[0]
  const [cmd,script]=handler.command.split(' ')
  assert.equal(cmd,'node')
  const params = {conversationId:session,rootConversationId:session,cwd:root,workspacePaths:[root],
    hookEventName:event,executionNum:0,continuationActive:false,fullyIdle:true,terminationReason:'NO_TOOL_CALL',...extra}
  const r = spawnSync(process.execPath,[script],{
    cwd:plugin,encoding:'utf8',input:JSON.stringify(params),windowsHide:true,
    env:{...process.env,TEST_GATE_SKIP:'0',TEST_GATE_GIT_CHECK:'0',...env},
  })
  assert.equal(r.status,0,r.stderr)
  return {response:JSON.parse(r.stdout),stderr:r.stderr}
}
const edit = (root,extra={}) => dispatch(root,'PostToolUse',{toolCall:{name:'edit_file',args:{Path:'价格.mjs'}},...extra})
const stop = (root,...args) => dispatch(root,'Stop',...args)
const runs = root => listRuns(root,{session}).items

test('反重力原生事件：实跑通过 → 回归要求继续 → 复验不循环 → 修复通过', t=>{
  const root=fixture(t)
  assert.deepEqual(edit(root).response,{})
  assert.equal(runs(root).length,0)
  assert.equal(stop(root).response.decision,'stop')
  assert.equal(runs(root)[0].trigger,'stop')
  assert.equal(runs(root)[0].testResult,'passed')
  stop(root)
  assert.equal(runs(root).length,1)
  fs.writeFileSync(path.join(root,'价格.mjs'),'export default 8')
  edit(root,{toolCall:{name:'write_file',args:{Path:path.join(root,'价格.mjs')}}})
  const first=stop(root).response
  assert.equal(first.decision,'continue')
  assert.equal(runs(root)[0].decision,'block')
  assert.ok(first.reason.includes(runs(root)[0].id))
  assert.doesNotMatch(first.reason,/private-case-name/)
  assert.equal(stop(root,{continuationActive:true,executionNum:1}).response.decision,'stop')
  assert.equal(runs(root)[0].decision,'block')
  fs.writeFileSync(path.join(root,'价格.mjs'),'export default 9')
  edit(root)
  assert.equal(stop(root,{executionNum:1}).response.decision,'stop')
  assert.equal(runs(root)[0].testResult,'passed')
})

test('反重力只处理挂载目录，跳过失败写入、取消、后台任务及子会话收工', t=>{
  const a=fixture(t), b=fixture(t)
  const marked = root => fs.existsSync(stateFor(root).markerPath)
  edit(a,{error:'failed'})
  edit(a,{toolCall:{name:'edit_file',args:{Path:path.join(b,'价格.mjs')}}})
  assert.ok(!marked(a) && !marked(b))
  const multi={workspacePaths:[a,b,a]}
  edit(a,{...multi,conversationId:'child',toolCall:{name:'replace_file_content',args:{TargetFile:path.join(b,'价格.mjs')}}})
  assert.ok(!marked(a) && marked(b))
  for(const opt of [{fullyIdle:false},{conversationId:'child'},{terminationReason:'USER_CANCELED'},
    {terminationReason:'ERROR'},{terminationReason:'MAX_INVOCATIONS'},{workspacePaths:[]},{error:'failure'}]) {
    assert.equal(stop(a,{...multi,...opt}).response.decision,'stop')
  }
  assert.equal(runs(b).length,0)
  stop(a,multi)
  assert.equal(runs(b).length,1)
  assert.equal(runs(a).length,0)
})

test('反重力命令行改动通过 Git 检出，主动跳过仍生效且收工钩子常开',t=>{
  const root=fixture(t)
  commitFixture(root)
  fs.writeFileSync(path.join(root,'价格.mjs'),'export default 9 // changed')
  stop(root,{}, {TEST_GATE_GIT_CHECK:'1'})
  assert.equal(runs(root)[0].testResult,'passed')
  edit(root)
  stop(root,{}, {TEST_GATE_SKIP:'1'})
  assert.equal(fs.existsSync(stateFor(root).markerPath),false)
  fs.mkdirSync(path.join(root,'.e2e-suite'))
  fs.writeFileSync(path.join(root,'.e2e-suite','config.json'),'{"schemaVersion":1,"autonomy":{"level":0}}')
  edit(root)
  const on=stop(root,{}, {TEST_GATE_GIT_CHECK:'1'})
  assert.equal(on.response.decision,'stop')
  assert.equal(runs(root).length,2)
})

test('反重力未验证时提示并放行，不伪报测试通过',t=>{
  const root=fixture(t)
  fs.unlinkSync(path.join(root,'price.test.mjs'))
  edit(root)
  const r=stop(root)
  assert.equal(r.response.decision,'stop')
  assert.match(r.stderr,/未完成/)
  assert.equal(runs(root)[0].decision,'unevaluated')

  const root2=fixture(t)
  fs.mkdirSync(path.join(root2,'.e2e-suite'))
  fs.writeFileSync(path.join(root2,'.e2e-suite','config.json'),'{"schemaVersion":1,"gate":{"profile":"strict"}}')
  fs.unlinkSync(path.join(root2,'package.json'))
  edit(root2)
  const r2=stop(root2)
  assert.equal(r2.response.decision,'stop')
  assert.match(r2.stderr,/未完成/)
  assert.equal(runs(root2)[0].decision,'unevaluated')
})
