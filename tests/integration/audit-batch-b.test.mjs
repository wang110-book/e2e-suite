import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {tmpProject,cleanup,commitFixture} from '../harness/project.mjs'
import {runGate} from '../../e2e-suite/lib/gate-core.mjs'
import {configureGateModel} from '../../e2e-suite/lib/gate-model.mjs'
import {appendRun,runDetail} from '../../e2e-suite/lib/project-store.mjs'
import {captureReviewSnapshot,suggestRunReview} from '../../e2e-suite/lib/qa-assistant.mjs'
import {proposeCandidate,verifyCandidate} from '../../e2e-suite/lib/l5-assets.mjs'

function setup(t) {
  const root=tmpProject({'a.mjs':'export default 1\n','package.json':'{"scripts":{"test":"node --test"}}',
    'notes.txt':'PRIVATE_NOTE','a.test.mjs':"import test from 'node:test'; test('ok',()=>{ /* REAL_CASE */ })"})
  t.after(()=>cleanup(root))
  commitFixture(root)
  configureGateModel(root,{enabled:true,baseUrl:'https://example.invalid/v1',model:'fixture',apiKey:'placeholder',dataScope:'diff-and-errors'})
  const prompts=[]
  const fetchImpl=async (_,init)=>{
    prompts.push(JSON.parse(init.body).messages.at(-1).content)
    return {ok:true,status:200,body:null,text:async()=>JSON.stringify({choices:[{message:{content:'{"verdict":"confirmed","note":"fixture"}'}}]})}
  }
  return {root,prompts,fetchImpl}
}

test('review snapshots bind HEAD and staged + unstaged changes without persisting patches',async t=>{
  const {root,fetchImpl,prompts}=setup(t)
  configureGateModel(root,{allowReviewDiff:true})
  const file=path.join(root,'a.mjs')
  fs.writeFileSync(file,'export default 2\n')
  execFileSync('git',['add','a.mjs'],{cwd:root,windowsHide:true})
  fs.writeFileSync(file,'export default 3\n')
  const r=runGate(root,{force:true,full:true})
  assert.equal(r.decision,'pass')
  assert.doesNotMatch(JSON.stringify(runDetail(root,r.runId)),/export default 3/)
  const suggestion=await suggestRunReview(root,r.runId,{fetchImpl})
  assert.deepEqual(suggestion.evidenceUsed,['git-diff'])
  assert.match(prompts[0],/-export default 1/)
  assert.match(prompts[0],/\+export default 3/)
  for(const n of [4,1]){
    fs.writeFileSync(file,'export default '+n+'\n')
    assert.equal((await suggestRunReview(root,r.runId,{fetchImpl})).ok,false)
  }
  assert.equal(prompts.length,1)
  assert.throws(()=>proposeCandidate(root,{kind:'regression-test',file:'a.test.mjs',testName:'new',content:'test()'}),/新文件/)
})

test('legacy scope never shares code, snippets require an unambiguous recorded test, budget is truthful',async t=>{
  const {root,fetchImpl,prompts}=setup(t)
  fs.writeFileSync(path.join(root,'a.mjs'),'export default 333\n')
  const run={decision:'block',reason:'strict-failures',testResult:'failed',module:'.',changedFiles:['a.mjs'],failing:['notes.txt','ok'],tail:'AssertionError: fixture'}
  const before=appendRun(root,null,run)
  await suggestRunReview(root,before.id,{fetchImpl})
  assert.doesNotMatch(prompts[0],/PRIVATE_NOTE|REAL_CASE|export default/)
  configureGateModel(root,{allowReviewTests:true})
  const snap=captureReviewSnapshot(root,root,run.changedFiles)
  const record=appendRun(root,null,{...run,reviewSnapshot:snap})
  await suggestRunReview(root,record.id,{fetchImpl})
  assert.match(prompts.at(-1),/REAL_CASE/)
  assert.doesNotMatch(prompts.at(-1),/PRIVATE_NOTE|export default/)
  fs.writeFileSync(path.join(root,'a.test.mjs'),"test('ok',()=>{ /* LATER */ })")
  await suggestRunReview(root,record.id,{fetchImpl})
  assert.doesNotMatch(prompts.at(-1),/LATER/)
  configureGateModel(root,{allowReviewDiff:true,maxInputChars:500})
  const big=appendRun(root,null,{...run,decision:'pass',testResult:'passed',reason:'green',messages:['x'.repeat(650)],
    reviewSnapshot:captureReviewSnapshot(root,root,run.changedFiles)})
  const n=prompts.length
  const r=await suggestRunReview(root,big.id,{fetchImpl})
  if(r.ok) {
    assert.match(prompts.at(-1),/\+export default 333/)
    assert.ok(prompts.at(-1).length<=500)
    assert.deepEqual(r.evidenceUsed,['git-diff'])
  } else assert.equal(prompts.length,n)
})

test('L5 cannot replace a test existing only in the defect revision',t=>{
  const {root}=setup(t)
  const bugCommit=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8',windowsHide:true}).trim()
  fs.unlinkSync(path.join(root,'a.test.mjs'))
  const fixedCommit=commitFixture(root)
  const {candidate}=proposeCandidate(root,{kind:'regression-test',file:'a.test.mjs',testName:'new',
    content:"import test from 'node:test';test('new',()=>{})",bugCommit,fixedCommit})
  const {verification}=verifyCandidate(root,candidate.id)
  assert.equal(verification.reason,'existing-regression-target')
  assert.equal(fs.existsSync(path.join(root,'a.test.mjs')),false)
})

test('untracked and cross-module changes are never attributed to another run',async t=>{
  const {root,fetchImpl,prompts}=setup(t)
  configureGateModel(root,{allowReviewDiff:true})
  const mod=path.join(root,'sub')
  fs.mkdirSync(mod)
  fs.writeFileSync(path.join(mod,'a.mjs'),'export default 1\n')
  commitFixture(root)
  fs.writeFileSync(path.join(root,'a.mjs'),'export default 456\n')
  fs.writeFileSync(path.join(mod,'a.mjs'),'export default 789\n')
  const run={decision:'pass',reason:'green',testResult:'passed',module:'sub',changedFiles:['a.mjs']}
  const snap=captureReviewSnapshot(root,mod,run.changedFiles)
  const verify=r=>suggestRunReview(root,appendRun(root,null,r).id,{fetchImpl})
  assert.equal((await verify({...run,reviewSnapshot:snap})).ok,true)
  assert.match(prompts[0],/default 789/)
  assert.doesNotMatch(prompts[0],/default 456/)
  assert.equal((await verify({...run,module:'.',reviewSnapshot:snap})).ok,false)
  fs.writeFileSync(path.join(mod,'new.mjs'),'export default 111\n')
  run.changedFiles.push('new.mjs')
  assert.equal((await verify({...run,reviewSnapshot:captureReviewSnapshot(root,mod,run.changedFiles)})).ok,false)
  assert.equal(prompts.length,1)
})
