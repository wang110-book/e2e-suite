import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { diagnose, guardEnvironment, inspectTests } from '../../e2e-suite/lib/test-safety.mjs'
import { reviewExpectation } from '../../e2e-suite/lib/expectations.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'

const old = "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('old', () => { assert.equal(1, 1) })\n"
const check = { test:'double', behavior:'double the input', examples:[[[5],10],[[0],0]] }
const spec = { title:'add price',files:['price.mjs'], checks:[check],
  methods:[{id:'price.mjs#price',purpose:'price',output:'int',sideEffects:false,planned:true}] }
const impl='export function price(x) {\n  return x * 3\n}\n'
function setup(t) {
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}','price.mjs':'// price\n','tests/old.test.mjs':old})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const service=createProjectService('test71',{defaultView:'compact'})
  service.bind([root])
  const overview=service.call('project_overview')
  const call=(name,args={})=>service.call(name,{binding:overview.project.binding,...args})
  call('settings_update',{revision:overview.revision,operationId:randomUUID(),patch:{level:5,taskRepair:true,mode:'autonomous',repairLimit:3}})
  return {root,call,write:(file,text)=>fs.writeFileSync(path.join(root,file),text)}
}

test('开工样例自动补测，重复失败停止空转，唯一会话可续接修复',t=>{
  const {call,write,root}=setup(t)
  const start=call('task_start',spec)
  assert.equal(start.autoBackfill,true)
  write('price.mjs',impl)
  const verify=()=>call('task_verify',{view:'repair'})
  const red=verify()
  assert.equal(red.state,'repairable',JSON.stringify(red))
  assert.equal(fs.readdirSync(path.join(root,'tests')).length,2)
  const again=verify()
  const idle=verify()
  assert.equal(idle.executed,false,JSON.stringify(idle))
  assert.equal(idle.revision,again.revision)
  const patch={reason:'double the input',file:'price.mjs',before:'x * 3',after:'x * 2',view:'repair'}
  assert.throws(()=>call('task_repair',{...patch,id:start.id,revision:start.revision}))
  const fixed=call('task_repair',patch)
  assert.equal(fixed.state,'verified',JSON.stringify(fixed))
  assert.equal(fixed.next,'done')
  assert.throws(()=>call('task_repair',patch))
})

test('实现和手工断言同时写错，不能凭绿灯通过',t=>{
  const {call,write,root}=setup(t)
  call('task_start',spec)
  write('price.mjs',impl)
  write('tests/wrong.test.mjs',old.split("test('old'")[0]+"import {price} from '../price.mjs'\ntest('double',()=>{assert.equal(price(5),15)})\n")
  const r=call('task_verify',{view:'repair'})
  assert.equal(r.reason,'expectation-conflict',JSON.stringify(r))
  assert.equal(r.next,'review-expectation')
  commitFixture(root)
  assert.equal(runGate(root,{force:true,full:true}).reason,'expectation-conflict')
})

test('脏开工、无任务、多任务与入口变化均不隐式写入',t=>{
  const {call,write,root}=setup(t)
  write('price.mjs','// local')
  assert.throws(()=>call('task_start',spec),e=>e.details?.code==='dirty-start')
  assert.equal(call('task_verify').next,'no-open-task')
  write('price.mjs','// price\n')
  const first=call('task_start',spec)
  call('task_start',spec)
  assert.equal(call('task_get').next,'select-task')
  assert.throws(()=>call('task_repair',{file:'price.mjs',before:'price',after:'cost',reason:'change comment'}))
  write('package.json','{"scripts":{"test":"node -e \\"process.exit(0)\\""}}')
  assert.throws(()=>call('task_verify',{id:first.id,revision:first.revision}),e=>e.details?.code==='task-entry-changed')
  assert.equal(runGate(root,{force:true,full:true,entryChanged:true}).reason,'task-entry-changed')
})

test('隔离诊断、静态拦截和测试进程的 Git 写入保护', t=>{
  const {write,root}=setup(t)
  write('price.mjs',impl)
  const diag=diagnose(root,"import {price} from './price.mjs'; console.log(price(5))")
  assert.equal(diag.output.trim(),'15',JSON.stringify(diag))
  assert.equal(diagnose(root,"import fs from 'node:fs'; fs.writeFileSync('probe','x')").executed,false)
  write('tests/probe.test.mjs',"import fs from 'node:fs';fs.writeFileSync('.git/objects/oops','x')")
  assert.equal(runGate(root,{force:true,full:true}).reason,'unsafe-test-asset')
  const file=path.join(root,'.git','objects','oops')
  for(const [cmd,runner,args] of [
    [process.execPath,'node-test',['-e',"require('node:fs').promises.writeFile(process.argv[1],'x')",file]],
    ['python','pytest',['-c',"import sys;open(sys.argv[1],'w')",file]]
  ]) {
    assert.throws(()=>execFileSync(cmd,args,{cwd:root,env:guardEnvironment(root,runner,process.env),stdio:'pipe'}),/Git/)
    assert.equal(fs.existsSync(file),false)
  }
})


test('旧预期纠错只核准精确差异，不能删断言或退回旧错误',t=>{
  const {root,write}=setup(t)
  const file='tests/old.test.mjs'
  const verify=()=>runGate(root,{force:true,full:true})
  const origin=old.replace('1, 1','price(5), 15')+"import {price} from '../price.mjs'\n"
  write(file,origin)
  write('price.mjs',impl)
  commitFixture(root)
  assert.equal(runGate(root,{prepare:true}).decision,'pass')
  write(file,origin.replace('assert.equal(price(5), 15)','assert.ok(true)'))
  assert.throws(()=>reviewExpectation(root,{runId:verify().runId,file}),/仅支持/)
  write(file,origin.replace(', 15',', 10'))
  write('price.mjs',impl.replace('* 3','* 2'))
  const r=verify()
  assert.equal(r.reason,'assertion-review')
  const request={runId:r.runId,file}
  const {digest}=reviewExpectation(root,request)
  assert.throws(()=>reviewExpectation(root,{...request,digest,reason:'ok'}))
  reviewExpectation(root,{...request,digest,reason:'业务要求明确为数量的两倍'})
  assert.equal(verify().decision,'pass')
  write(file,origin)
  write('price.mjs',impl)
  assert.equal(verify().reason,'assertion-review')
})

test('test-safety 细化静态分析不误报本仓夹具且运行时守卫仅锁定目标仓库 .git', t => {
  assert.deepEqual(inspectTests(process.cwd()), [])

  // 1) 仍应拦截的危险写法（git-internal + temporary-probe）
  const badCases = [
    ['tests/direct.test.mjs', "import fs from 'node:fs'; fs.writeFileSync('.git/objects/oops', 'x')"],
    ['tests/var.test.mjs', "import fs from 'node:fs'; import path from 'node:path'; const p = path.join(process.cwd(), '.git', 'HEAD'); fs.readFileSync(p, 'utf8')"],
    ['tests/tpl.test.mjs', "import fs from 'node:fs'; const dir = '.'; fs.appendFileSync(`${dir}/.git/config`, 'x')"],
    ['tests/test_py_open.py', "open('.git/HEAD').read()"],
    ['tests/test_py_path.py', "from pathlib import Path\np = Path('.git') / 'HEAD'\np.read_text()"],
    ['tests/test_py_rmtree.py', "import shutil\nshutil.rmtree('.git')"],
  ]
  for (const [rel, code] of badCases) {
    const dir = tmpProject({ [rel]: code })
    t.after(() => cleanup(dir))
    assert.deepEqual(inspectTests(dir), [{ file: rel, kind: 'git-internal' }], rel)
  }
  {
    const dir = tmpProject({ 'tests/_tmp_probe.test.mjs': "export const ok = true\n" })
    t.after(() => cleanup(dir))
    assert.deepEqual(inspectTests(dir), [{ file: 'tests/_tmp_probe.test.mjs', kind: 'temporary-probe' }])
  }

  // 2) 不应误报的合法写法
  const safeCases = {
    'tests/exists.test.mjs': "import fs from 'node:fs'; import path from 'node:path'; const dir = '.'; fs.existsSync(path.join(dir, '.git'))",
    'tests/fixture.test.mjs': "import fs from 'node:fs'; const dir = tmpProject({ 'a/.git/config': '' }); fs.writeFileSync(path.join(dir, 'ok.txt'), '1')",
    'tests/gitignore.test.mjs': "import fs from 'node:fs'; fs.writeFileSync('.gitignore', 'node_modules/\\n')",
    'tests/embedded.test.mjs': "import fs from 'node:fs'; write('tests/x.test.mjs', \"import fs from 'node:fs';fs.writeFileSync('.git/HEAD','x')\")",
  }
  {
    const dir = tmpProject(safeCases)
    t.after(() => cleanup(dir))
    assert.deepEqual(inspectTests(dir), [])
  }

  // 3) 运行时守卫作用域：锁住目标仓库 .git、子目录访问父仓 .git、以及符号链接指向 .git；放行无关临时目录
  const repo = tmpProject({ 'sub/app.mjs': 'export const x = 1\n' })
  const other = tmpProject({ 'marker.txt': 'ok' })
  t.after(() => cleanup(repo))
  t.after(() => cleanup(other))
  commitFixture(repo)
  const sub = path.join(repo, 'sub')
  const parentGitFile = path.join(repo, '.git', 'objects', 'oops')
  const otherGitFile = path.join(other, '.git', 'config')
  const linkDir = path.join(other, 'git-link')
  // Create the junction and verify I/O in child processes so the test file itself only touches temp fixtures.
  execFileSync(process.execPath, ['-e', "require('node:fs').symlinkSync(require('node:path').join(process.argv[1],'.git'),process.argv[2],process.argv[3])", repo, linkDir, process.platform === 'win32' ? 'junction' : 'dir'], { stdio: 'pipe' })
  t.after(() => { try { fs.unlinkSync(linkDir) } catch {} })

  const nodeEnv = guardEnvironment(sub, 'node-test', process.env)
  assert.throws(
    () => execFileSync(process.execPath, ['-e', "require('node:fs').writeFileSync(process.argv[1],'x')", parentGitFile], { cwd: sub, env: nodeEnv, stdio: 'pipe' }),
    /Git/
  )
  assert.throws(
    () => execFileSync(process.execPath, ['-e', "require('node:fs').writeFileSync(process.argv[1],'x')", path.join(linkDir, 'objects', 'oops')], { cwd: sub, env: nodeEnv, stdio: 'pipe' }),
    /Git/
  )
  const nodeOut = execFileSync(process.execPath, ['-e', "const fs=require('node:fs'),p=require('node:path');fs.mkdirSync(p.dirname(process.argv[1]),{recursive:true});fs.writeFileSync(process.argv[1],'ok');process.stdout.write(fs.readFileSync(process.argv[1],'utf8'))", otherGitFile], { cwd: sub, env: nodeEnv, encoding: 'utf8' })
  assert.equal(nodeOut, 'ok')

  const pyEnv = guardEnvironment(sub, 'pytest', process.env)
  assert.throws(
    () => execFileSync('python', ['-c', "import sys;open(sys.argv[1],'w')", parentGitFile], { cwd: sub, env: pyEnv, stdio: 'pipe' }),
    /Git/
  )
  const pyOut = execFileSync('python', ['-c', "import sys,os;os.makedirs(os.path.dirname(sys.argv[1]),exist_ok=True);open(sys.argv[1],'w').write('pyok');sys.stdout.write(open(sys.argv[1]).read())", otherGitFile], { cwd: sub, env: pyEnv, encoding: 'utf8' })
  assert.equal(pyOut, 'pyok')
})
