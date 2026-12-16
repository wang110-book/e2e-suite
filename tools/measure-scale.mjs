// 显式运行 node tools/measure-scale.mjs [node|pytest] [50 500 2000]，仅操作一次性本地样本。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createProjectService } from '../e2e-suite/mcp/project.mjs'
import { markEdit, runGate } from '../e2e-suite/lib/gate-core.mjs'

const [, , runtime, ...counts] = process.argv
if (!['node','pytest'].includes(runtime)) throw Error('请选择 node 或 pytest')
const py = runtime === 'pytest'
const sizes = counts.length ? counts.map(Number) : [50,500,2000]
const example = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-measure-'))
process.env.E2E_SUITE_HOME = path.join(example, 'state')
const extension = py ? 'py' : 'mjs'
const module = n => 'part' + n + '.' + extension
const testFile = n => 'tests/unit/' + (py ? 'test_part' + n + '.py' : 'part' + n + '.test.mjs')
const shared = 'shared.' + extension

function measure(size) {
  assert.ok(Number.isInteger(size) && size >= 10 && size <= 5000)
  const root = path.join(example, String(size))
  fs.mkdirSync(path.join(root,'tests/unit'),{recursive:true})
  const git = (...args) => execFileSync('git', args, {cwd:root,windowsHide:true,stdio:'pipe'})
  const put = (f,text) => fs.writeFileSync(path.join(root,f),text)
  put(py ? 'pytest.ini' : 'package.json',py ? '[pytest]\ntestpaths = tests\n' : '{"scripts":{"test":"node --test"}}')
  const impl = py ? 'def shared(v): return v * 2\n' : 'export function shared(v){return v*2}\n'
  put(shared,impl)
  // 每个独立模块都有自己的测试文件，同时引用同一处公共实现。
  const parts = Math.min(20, Math.ceil(size/25))
  for (let j=0;j<parts;j++) {
    put(module(j),py ? 'from shared import shared\ndef calc(v): return shared(v)\n'
      : "import {shared} from './shared.mjs'\nexport function calc(v){return shared(v)}\n")
    let code = py ? 'from part'+j+' import calc\n'
      : "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {calc} from '../../"+module(j)+"'\n"
    for (let i=j;i<size;i+=parts) {
      code += py ? 'def test_v'+i+'(): assert calc('+i+') == '+i*2+'\n'
        : "test('v"+i+"',()=>assert.equal(calc("+i+"),"+i*2+"))\n"
    }
    put(testFile(j),code)
  }
  git('init','-q')
  git('add','.')
  git('-c','user.email=fixture@example.invalid','-c','user.name=Fixture','-c','commit.gpgsign=false','commit','-qm','start')
  const svc = createProjectService('scale')
  svc.bind([root])
  const {binding}=svc.call('project_overview').project
  const row = { runtime, size, parts, ms:{} }
  const timed=(name,fn)=>{
    const start=performance.now()
    try {return fn()} finally {row.ms[name]=Math.round(performance.now()-start)}
  }
  let task
  function step(name,op,args={}) {
    const ref = task ? {id:task.id,revision:task.revision} : {}
    task=timed(name,()=>svc.call('task_'+op,{binding,...ref,...args}))
  }
  timed('assets',()=>svc.call('task_assets',{binding}))
  step('baseline','start',{title:'保留共享换算行为',files:[shared],
    checks:[{behavior:'保留首项',test:py?testFile(0)+'::test_v0':'v0'}]})
  row.protected=task.protectedCases.length
  assert.equal(row.protected,size)
  step('green','verify')
  assert.equal(task.state,'verified')
  put(shared,impl.replace('return ',py?'return (1 if v<2 else 0) + ':'return (v<2?1:0)+'))
  step('regression','verify')
  row.regressions=task.assessment.regressions
  const expected=[0,1].map(i=>py?testFile(i)+'::test_v'+i:'v'+i)
  assert.deepEqual(row.regressions.slice().sort(),expected)
  put(shared,impl)
  step('restore','verify')
  assert.equal(task.state,'verified')
  for(const [name,file] of [['local',module(0)],['shared',shared]]) {
    markEdit(root,file)
    const result=timed(name,()=>runGate(root))
    row[name]={decision:result.decision,scope:result.scope,reason:result.reason,count:result.evidence?.total}
    assert.equal(result.decision,'pass')
    assert.ok(result.evidence?.total > 0)
    if (name === 'shared') {
      assert.equal(result.scope,'full')
      assert.equal(result.evidence.total,size)
    }
  }
  return row
}
try {
  for (const size of sizes) {
    try { console.log(JSON.stringify(measure(size))) }
    catch(e) { console.log(JSON.stringify({runtime,size,error:e.message.slice(0,250)})); process.exitCode=1 }
  }
} finally {
  fs.rmSync(example,{recursive:true,force:true})
}
