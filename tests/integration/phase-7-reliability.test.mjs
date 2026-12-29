import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'
import { checkEvidence } from '../../e2e-suite/lib/evidence.mjs'
import { runDetail } from '../../e2e-suite/lib/project-store.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { configureGateModel, gateModelConfig } from '../../e2e-suite/lib/gate-model.mjs'
import { diagnoseFailure, getQaStatus, reviewSkillImport } from '../../e2e-suite/lib/qa-assistant.mjs'
import { createMcpRuntime } from '../../e2e-suite/mcp/runtime.mjs'

const pre = "import test from 'node:test';import assert from 'node:assert/strict';\n"
const priceTest = pre+"import {price} from './price.mjs'\ntest('price',()=>assert.equal(price(),50))\n"
function fixture(t,extra={}) {
  const root = tmpProject({
    'package.json':'{"scripts":{"test":"node --test"}}',
    'price.mjs':'export function price(){return 50}\n',
    'price.test.mjs':priceTest,
    'other.test.mjs':pre+"test('other',()=>assert.ok(true))\n",...extra,
  })
  t.after(()=>cleanup(root))
  const head = commitFixture(root)
  return {root,head,write:(f,s)=>fs.writeFileSync(path.join(root,f),s)}
}
const model={enabled:true,authMode:'authorized-host',model:'mock',baseUrl:'https://example.invalid/v1'}

test('missing summaries, zero and skipped suites cannot establish a green history',t=>{
  const {root}=fixture(t,{'package.json':JSON.stringify({scripts:{test:'node -e "console.log(123)"'}})})
  for (const runner of ['dotnet','generic','cargo','gotest','mocha','make','unit_tests_ex']) {
    assert.equal(checkEvidence(root,runner,{status:0},'',[]).issue,'missing-test-summary')
  }
  assert.equal(checkEvidence(root,'cargo',{status:0},'test result: ok. 0 passed; 0 failed; 2 ignored',[]).issue,'no-tests-executed')
  assert.equal(checkEvidence(root,'mocha',{status:0},'  2 passing (10ms)',[]).evidence.total,2)
  const out=runGate(root,{ci:true})
  assert.equal(out.decision,'unevaluated')
  assert.equal(out.testResult,'unknown')
})

test('affected checks reject weakened assertions and record changed files',t=>{
  const {root,write}=fixture(t)
  assert.equal(runGate(root,{prepare:true}).decision,'pass')
  write('price.mjs','export function price(){return 99}\n')
  const out=runGate(root,{force:true,full:true})
  assert.equal(out.decision,'block')
  assert.deepEqual(out.changedFiles,['price.mjs'])
  assert.ok(runDetail(root,out.runId).tail)
  write('price.test.mjs',priceTest.replace('assert.equal(price(),50)','assert.ok(true)'))
  const weak=runGate(root,{force:true,full:true})
  assert.equal(weak.reason,'assertion-review')
  assert.equal(weak.decision,'unevaluated')
})

test('model diagnostics redact secrets and respect gate model enabled switch',async t=>{
  const {root,write}=fixture(t)
  write('price.mjs','export function price(){return 123} // DIFF_MARKER')
  const run=runGate(root,{force:true,full:true})
  configureGateModel(root,model)
  const requests=[]
  const fetchImpl=async (_,options)=>{
    requests.push(options.body)
    return new Response(JSON.stringify({choices:[{message:{content:'{}'}}]}))
  }
  const skill={name:'helper',content:'# SKILL_MARKER',fetchImpl}
  await diagnoseFailure(root,run.runId,{fetchImpl})
  await reviewSkillImport(root,skill)
  assert.equal(requests.length,2)
  assert.match(requests[1],/SKILL_MARKER/)
  configureGateModel(root,{enabled:false})
  await reviewSkillImport(root,skill)
  await diagnoseFailure(root,run.runId,{fetchImpl})
  assert.equal(requests.length,2)
})

test('one daily slot across simultaneous MCP workers, counted at the provider',async t=>{
  const {root}=fixture(t)
  let requests=0
  const server=http.createServer((req,res)=>{
    req.resume()
    requests++
    setTimeout(()=>res.end(JSON.stringify({choices:[{message:{content:'{}'}}]})),300)
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const rt=createMcpRuntime({initialRoots:[root],chatgptMode:true})
  t.after(()=>{rt.cleanup();server.close()})
  configureGateModel(root,{...model,baseUrl:'http://127.0.0.1:'+server.address().port,maxCallsPerDay:1})
  let id=0
  async function call(name,args){
    const response=await rt.handleMessage({jsonrpc:'2.0',method:'tools/call',id:++id,params:{name,arguments:args}})
    assert.equal(response.result.isError,false,JSON.stringify(response.result.content))
    return response.result.structuredContent
  }
  const {project}=await call('project_overview',{view:'full'})
  await Promise.all(['first','second'].map(name=>call('modules_manage',{binding:project.binding,action:'skill_review',name,content:'# Sample'})))
  assert.equal(requests,1)
  assert.equal(gateModelConfig(root).callsToday,1)
})

test('healthy runs stay local; failure diagnosis is asynchronous, bounded and tied to the run',async t=>{
  const {root,write}=fixture(t)
  const requests=[]
  const server=http.createServer((req,res)=>{
    let body=''
    req.on('data',chunk=>{body+=chunk})
    req.on('end',()=>{
      requests.push(body)
      const content=JSON.stringify({summary:'price mismatch',rootCause:'price',suspectFiles:['price.mjs'],suggestedFixHint:'check'})
      res.end(JSON.stringify({choices:[{message:{content}}]}))
    })
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  configureGateModel(root,{...model,baseUrl:'http://127.0.0.1:'+server.address().port,maxCallsPerDay:1})
  assert.equal(runGate(root,{force:true,full:true}).decision,'pass')
  assert.equal(getQaStatus(root).lastAutomation,null)
  write('price.mjs','export function price(){throw Error("token=SECRET_MARKER")} // SOURCE_MARKER')
  const failed=runGate(root,{force:true,full:true})
  assert.equal(failed.decision,'block')
  assert.doesNotMatch(runDetail(root,failed.runId).tail,/SECRET_MARKER/)
  const deadline=Date.now()+30000
  while (getQaStatus(root).lastAutomation?.status==='pending' && Date.now()<deadline) {
    await new Promise(resolve=>setTimeout(resolve,100))
  }
  const qa=getQaStatus(root)
  assert.equal(qa.lastAutomation?.runId,failed.runId)
  assert.equal(qa.lastAutomation.status,'completed')
  assert.equal(qa.recentDiagnoses[0].source,'model')
  assert.equal(requests.length,1)
  assert.doesNotMatch(requests[0],/SECRET_MARKER|SOURCE_MARKER/)
  assert.equal(runDetail(root,failed.runId).decision,'block')
})

test('recovery guidance includes protected file, temp probe removal, and no-open-task hint',t=>{
  const {root,write}=fixture(t)
  const envHome=fs.mkdtempSync(path.join(os.tmpdir(),'e2e-p7-home-'))
  const prev=process.env.E2E_SUITE_HOME
  process.env.E2E_SUITE_HOME=envHome
  t.after(()=>{
    if(prev===undefined)delete process.env.E2E_SUITE_HOME;else process.env.E2E_SUITE_HOME=prev
    fs.rmSync(envHome,{recursive:true,force:true})
  })
  const svc=createProjectService('opt-guide',{defaultView:'compact'})
  svc.bind([root])
  const ov=svc.call('project_overview')
  const noTask=svc.call('task_get',{view:'compact'})
  assert.equal(noTask.next,'no-open-task')
  assert.match(noTask.hint,/project_run|task_start/)
  assert.equal(runGate(root,{prepare:true}).decision,'pass')
  svc.call('settings_update',{binding:ov.project.binding,revision:ov.revision,operationId:'prep',patch:{gateMode:'smart'}})

  // 1) frozen-test includes exact protected file path & nextAction
  write('price.mjs','export function price(){return 50}\nexport function twice(){return 100}\n')
  write('price.test.mjs',priceTest+'\n// modified')
  const frozen=runGate(root,{workspace:root,session:'opt-guide',delivery:true})
  assert.equal(frozen.reason,'frozen-test')
  assert.equal(frozen.protectedFile,'price.test.mjs')
  assert.equal(frozen.nextAction?.action,'restore-protected-test')
  assert.match(frozen.messages[0],/price\.test\.mjs/)

  // 2) tests/_tmp_probe.mjs triggers temp-probe removal/rename hint
  write('price.test.mjs',priceTest)
  commitFixture(root)
  fs.mkdirSync(path.join(root,'tests'),{recursive:true})
  write('tests/_tmp_probe.mjs',pre+"test('probe',()=>assert.ok(true))\n")
  const undisc=runGate(root,{force:true,full:true})
  assert.equal(undisc.reason,'tests-not-discovered')
  assert.equal(undisc.nextAction?.action,'remove-or-rename-temp-tests')
  assert.match(undisc.messages[0],/删除或移出/)
})

test('Stop hook blocks fake-green scripts in strict mode, but warns in smart default',t=>{
  const hook=fileURLToPath(new URL('../../e2e-suite/hooks/gate-hook.mjs',import.meta.url))
  const mkHome=()=>{const d=fs.mkdtempSync(path.join(os.tmpdir(),'e2e-p7-hook-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));return d}
  const runStop=(root,session,homeDir,extraEnv={})=>spawnSync(process.execPath,[hook],{
    cwd:root,
    env:{...process.env,E2E_SUITE_HOME:homeDir,ZCODE_PROJECT_DIR:root,E2E_SUITE_SESSION_ID:session,NO_COLOR:'1',...extraEnv},
    input:JSON.stringify({hook_event_name:'Stop',cwd:root,session_id:session}),
    encoding:'utf8',
  })

  // Default smart mode stays exit 0 with explicit warning
  {
    const {root,write}=fixture(t,{'package.json':JSON.stringify({scripts:{test:'node -e "console.log(\'tests passed\')"'}})})
    write('price.mjs','export function price(){return 51}\n')
    const res=runStop(root,'bal-ses',mkHome())
    assert.equal(res.status,0,res.stderr)
    assert.match(res.stderr,/missing-test-summary/)
  }

  // Strict mode hard-blocks missing-test-summary (including repeat)
  {
    const {root,write}=fixture(t)
    const envHome=mkHome()
    const prev=process.env.E2E_SUITE_HOME
    process.env.E2E_SUITE_HOME=envHome
    t.after(()=>{if(prev===undefined)delete process.env.E2E_SUITE_HOME;else process.env.E2E_SUITE_HOME=prev})
    const svc=createProjectService('strict-ms-ses',{defaultView:'compact'})
    svc.bind([root])
    const ov=svc.call('project_overview')
    svc.call('settings_update',{binding:ov.project.binding,revision:ov.revision,operationId:'strict-ms',patch:{gateMode:'strict'}})
    svc.call('baseline_prepare',{binding:ov.project.binding})
    write('package.json',JSON.stringify({scripts:{test:'node -e "console.log(\'tests passed\')"'}}))
    write('price.mjs','export function price(){return 51}\n')
    const first=runStop(root,'strict-ms-ses',envHome)
    assert.equal(first.status,2,first.stderr)
    assert.match(first.stderr,/严格模式|拦截假绿/)
    const second=runStop(root,'strict-ms-ses',envHome)
    assert.equal(second.status,2,second.stderr)
  }

  // Strict mode hard-blocks no-tests-executed
  {
    const {root,write}=fixture(t,{
      '.e2e-suite/config.json':JSON.stringify({schemaVersion:1,gate:{gateMode:'strict'}}),
      'package.json':JSON.stringify({scripts:{test:'node --test tests/missing-*.test.mjs'}}),
    })
    write('price.mjs','export function price(){return 51}\n')
    const res=runStop(root,'strict-ses',mkHome())
    assert.equal(res.status,2,res.stderr)
    assert.match(res.stderr,/no-tests-executed/)
  }
})
