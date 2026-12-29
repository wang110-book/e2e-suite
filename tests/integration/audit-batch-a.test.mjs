import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {tmpProject, cleanup, commitFixture} from '../harness/project.mjs'
import {completeDevSource} from '../harness/dev-source.mjs'
import {applyPreparedUpdate,preparePluginUpdate} from '../../e2e-suite/lib/plugin-update-service.mjs'
import {applyChannelUpdate} from '../../e2e-suite/lib/plugin-update.mjs'
import {runGate,markEdit,status} from '../../e2e-suite/lib/gate-core.mjs'
import {changeSettings,settingsFor,runDetail,listRuns} from '../../e2e-suite/lib/project-store.mjs'

function setup(t) {
  const root=tmpProject({'package.json':'{"scripts":{"test":"node --test"}}','price.mjs':'export default 1',
    'price.test.mjs':"import test from 'node:test';import assert from 'node:assert/strict';import n from './price.mjs';test('A',()=>assert.equal(n,1));test('B',()=>{})"})
  t.after(()=>cleanup(root))
  commitFixture(root)
  changeSettings(root,null,{revision:settingsFor(root,null).revision,operationId:'strict',patch:{gateMode:'strict',autoBaseline:false}})
  assert.equal(runGate(root,{prepare:true}).reason,'green')
  fs.writeFileSync(path.join(root,'price.mjs'),'export default 2')
  markEdit(root,'price.mjs')
  return root
}
function stop(root) {
  const proc=spawnSync(process.execPath,[fileURLToPath(new URL('../../e2e-suite/hooks/gate-hook.mjs',import.meta.url))],{
    cwd:root,env:{...process.env,ZCODE_PROJECT_DIR:root},input:JSON.stringify({hook_event_name:'Stop',cwd:root}),encoding:'utf8',windowsHide:true})
  assert.equal(proc.status,2,proc.stderr)
  return runDetail(root,listRuns(root).items[0].id)
}

test('strict Stop blocks a new failure even when a protected case is skipped',t=>{
  const root=setup(t)
  const file=path.join(root,'price.test.mjs')
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace("test('B'","test.skip('B'"))
  const r=stop(root)
  assert.equal(r.testResult,'failed')
  assert.deepEqual(r.fresh,['A'])
  assert.deepEqual(r.missingCases,['B'])
  assert.equal(stop(root).decision,'block')
  fs.writeFileSync(path.join(root,'price.mjs'),'export default 1')
  assert.equal(runGate(root).decision,'unevaluated')
})
test('clean status cannot discharge an unverified committed edit',t=>{
  const root=setup(t)
  commitFixture(root)
  assert.deepEqual(status(root).dirty,[])
  assert.equal(stop(root).reason,'strict-failures')
  fs.writeFileSync(path.join(root,'price.mjs'),'export default 1 // repaired')
  markEdit(root,'price.mjs')
  commitFixture(root)
  assert.equal(runGate(root).reason,'green')
  assert.equal(runGate(root).reason,'clean-turn')
})
function install(t) {
  const dir=tmpProject()
  t.after(()=>cleanup(dir))
  const pluginRoot=path.join(dir,'inst'),devSourceDir=path.join(dir,'src')
  fs.mkdirSync(pluginRoot)
  fs.mkdirSync(devSourceDir)
  fs.writeFileSync(path.join(pluginRoot,'plugin.json'),JSON.stringify({name:'e2e-suite-dev',version:'1.0.0'}))
  fs.writeFileSync(path.join(pluginRoot,'.e2e-suite-channel.json'),JSON.stringify({channel:'dev',devSourceDir}))
  return {channel:'dev',pluginRoot,devSourceDir}
}
function descriptor(src) {
  fs.mkdirSync(path.join(src,'.antigravity-plugin'))
  fs.writeFileSync(path.join(src,'.antigravity-plugin/plugin.json'),JSON.stringify({name:'e2e-suite',version:'1.1.0'}))
}
test('dev refuses empty/incomplete sources and stale target before mutation',async t=>{
  const opts=install(t),src=opts.devSourceDir
  for (const partial of [false,true]) {
    if(partial) descriptor(src)
    assert.equal((await preparePluginUpdate(opts)).ok,false)
    assert.equal((await applyChannelUpdate(opts)).reason,'invalid-dev-source')
  }
  completeDevSource(src)
  const plan=await preparePluginUpdate(opts)
  assert.ok(plan.planToken)
  const file=path.join(opts.pluginRoot,'plugin.json')
  const edited=JSON.stringify({name:'e2e-suite-dev',version:'1.0.1'})
  fs.writeFileSync(file,edited)
  assert.equal((await applyPreparedUpdate({token:plan.planToken})).reason,'plan-stale')
  assert.equal(fs.readFileSync(file,'utf8'),edited)
  assert.equal(fs.existsSync(path.join(opts.pluginRoot,'lib')),false)
})
test('partial rollback reports the affected file and retains its backup',async t=>{
  const opts=install(t), src=opts.devSourceDir
  descriptor(src)
  completeDevSource(src)
  const core=path.join(opts.pluginRoot,'lib','gate-core.mjs')
  fs.mkdirSync(path.dirname(core))
  fs.writeFileSync(core,'old')
  const rename=fs.renameSync
  let wrote=false
  const mock=t.mock.method(fs,'renameSync',(from,to)=>{
    if(to===core && wrote) throw Error('restore failure')
    if(to===core) wrote=true
    if(to.endsWith('.e2e-suite-installed-manifest.json')) throw Error('write failure')
    return rename(from,to)
  })
  const result=await applyChannelUpdate(opts)
  mock.mock.restore()
  assert.equal(result.rolledBack,false,JSON.stringify(result))
  assert.equal(result.rollbackErrors[0].path,'lib/gate-core.mjs')
  assert.equal(fs.readFileSync(path.join(result.backupDir,'lib/gate-core.mjs'),'utf8'),'old')
  fs.rmSync(result.backupDir,{recursive:true,force:true})
})
