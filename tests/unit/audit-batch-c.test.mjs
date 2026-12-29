import {test} from 'node:test'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
import {tmpProject, cleanup} from '../harness/project.mjs'
import {configureGateModel} from '../../e2e-suite/lib/gate-model.mjs'
import {maybeAutoReviewRun,bulkReviewUnreviewed} from '../../e2e-suite/lib/qa-assistant.mjs'
import {appendRun,qualitySummary,listRuns,reviewRun,runDetail,settingsFor,changeSettings,
  writeRunningProgress,readRunningProgress,clearRunningProgress} from '../../e2e-suite/lib/project-store.mjs'

test('independent auto review requires real evidence and an unchanged manual confirmation locks it',async t=>{
  const root=tmpProject()
  t.after(()=>cleanup(root))
  changeSettings(root,null,{scope:'project',revision:settingsFor(root).revision,operationId:randomUUID(),patch:{gateMode:'strict'}})
  configureGateModel(root,{enabled:true,baseUrl:'https://example.invalid/v1',model:'fixture',apiKey:'fixture'})
  let calls=0
  const fetchImpl=async()=>{ calls++; return {ok:true,status:200,body:null,
    text:async()=>JSON.stringify({choices:[{message:{content:'{"verdict":"false-block","note":"manual check"}'}}]})} }
  const blocked={decision:'block',testResult:'failed',reason:'strict-failures',failing:['A']}
  for (let i=0;i<3;i++) appendRun(root,null,blocked)
  const blank=appendRun(root,null,{decision:'block',testResult:'not-run',reason:'unsafe-test-asset'})
  assert.equal((await maybeAutoReviewRun(root,blank.id,{fetchImpl})).applied,false)
  const run=appendRun(root,null,{...blocked,tail:'AssertionError: fixture'})
  assert.equal((await maybeAutoReviewRun(root,run.id,{fetchImpl})).applied,true)
  const summary=()=>qualitySummary(listRuns(root))
  assert.equal(summary().modelReviewed,1)
  assert.equal(summary().modelFalseBlocks,1)
  assert.equal(summary().falseBlockRate,null)
  assert.equal(summary().unreviewed,4)
  assert.equal((await bulkReviewUnreviewed(root,{fetchImpl})).remaining,4)
  assert.equal(calls,1)
  const received=reviewRun(root,run.id,'false-block','manual check')
  assert.equal(received.overridden.source,'gate-model')
  assert.deepEqual(runDetail(root,run.id).review,received)
  assert.deepEqual(reviewRun(root,run.id,'false-block','manual check'),received)
  assert.throws(()=>reviewRun(root,run.id,'confirmed','later'),/已有复核/)
  assert.equal(summary().modelReviewed,0)
  assert.equal(summary().reviewed,1)
  assert.equal(summary().falseBlockRate,1)
})

test('progress cleanup is scoped to its owner across independent workers',t=>{
  const root=tmpProject()
  t.after(()=>cleanup(root))
  const a=randomUUID(), b=randomUUID()
  for(const id of [a,b]) writeRunningProgress(root,{active:true,cancellable:true},id)
  assert.equal(readRunningProgress(root).cancellable,false)
  assert.equal(readRunningProgress(root,a).progressId,a)
  clearRunningProgress(root,a)
  assert.equal(readRunningProgress(root,a),null)
  assert.equal(readRunningProgress(root,b).progressId,b)
  clearRunningProgress(root,b)
  assert.equal(readRunningProgress(root),null)
})
