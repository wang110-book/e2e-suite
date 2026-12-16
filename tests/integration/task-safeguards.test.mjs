import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { projectDir, runDetail, changeSettings, settingsFor } from '../../e2e-suite/lib/project-store.mjs'

const js = "import test from 'node:test';import assert from 'node:assert/strict';import {quote} from '../cart.mjs';test('ordinary',()=>assert.equal(quote([{price:30,qty:2}]),60))\n"
const cart = 'export function quote(items, options={}) {return items.reduce((s,r)=>s+r.price*r.qty,0)}'
const discount = cart.replace('return items', 'const sum=items').replace(',0)}',',0);return options.member===true && sum>=10000?Math.round(sum*.9):sum}')
const example = { test: 'member', file: 'tests/member.test.mjs', method: 'cart.mjs#quote',
  args: ['[{"price":10000,"qty":1}]','{"member":true}'], expected: 9000 }
const correct = { file: example.file, decode: ['/args/0','/args/1'], reason: '还原调用参数类型' }
const spec = { title:'会员优惠', files:['cart.mjs','line.mjs'], checks:[{behavior:'会员满一百元打九折',test:'member'}],
  methods:[{id:example.method,purpose:'计价',output:'分',sideEffects:false}] }

function fixture(t, limit=2) {
  const root=tmpProject({'package.json':'{"type":"module","scripts":{"test":"node --test"}}',
    'cart.mjs':cart,'line.mjs':'export const currency="CNY"', 'tests/original.test.mjs':js})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const service=createProjectService('one')
  service.bind([root])
  const {binding}=service.call('project_overview').project
  function update(patch) {
    const settings=settingsFor(root,'one')
    changeSettings(root,'one',{revision:settings.revision,operationId:settings.revision,patch})
  }
  update({level:4,mode:'autonomous',taskRepair:true,repairLimit:limit})
  const write=(text,file='cart.mjs')=>fs.writeFileSync(path.join(root,file),text)
  const read=file=>fs.readFileSync(path.join(root,file),'utf8')
  let task
  function step(action,args={}) {
    const ref=task?{id:task.id,revision:task.revision}:{}
    task=service.call('task_'+action,{binding,...ref,...args})
    return task
  }
  return {root,read,write,step,update}
}

test('S1 标准 MCP 请求可重试并预览；旧模板纠错先红后绿、过期版本与改断言均拒绝',async t=>{
  const {root,read,write}=fixture(t)
  const proc=spawn(process.execPath,[fileURLToPath(new URL('../../e2e-suite/mcp/server.mjs',import.meta.url))],
    {cwd:root,windowsHide:true,env:{...process.env,ZCODE_PROJECT_DIR:root,E2E_SUITE_SESSION_ID:'one'},stdio:['pipe','pipe','inherit']})
  t.after(()=>{proc.stdin.end();proc.kill()})
  const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]()
  let seq=0
  async function call(name,args={}) {
    proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++seq,method:'tools/call',params:{name,arguments:args}})+'\n')
    return JSON.parse((await lines.next()).value).result
  }
  const {binding}=(await call('project_overview')).structuredContent.project
  const unfiltered = (await call('task_assets',{binding})).structuredContent
  for (const query of ['', '  ', '\t']) {
    const listed = await call('task_assets',{binding,query})
    assert.equal(listed.isError,false)
    assert.deepEqual(listed.structuredContent,unfiltered)
  }
  for (const query of [false,'\n','x'.repeat(301)]) {
    assert.equal((await call('task_assets',{binding,query})).isError,true)
  }
  const started=(await call('task_start',{binding,...spec})).structuredContent
  const ref={binding,id:started.id,revision:started.revision}
  const excess=await call('task_get',ref)
  assert.equal(excess.structuredContent.code,'unexpected-fields')
  assert.deepEqual(excess.structuredContent.recovery.allowed,['binding','id','ifNoneMatch','view'])
  assert.equal((await call('task_get',{binding,id:ref.id})).structuredContent.revision,ref.revision)
  const badMethod=await call('task_backfill',{...ref,...example,method:'quote'})
  assert.equal(badMethod.isError,true)
  assert.deepEqual(badMethod.structuredContent.recovery.methodIds,[example.method])
  assert.match(badMethod.content[0].text,/task_get/)
  assert.match(badMethod.content[0].text,/cart\.mjs#quote/)
  const fresh=(await call('task_assets',{binding,id:ref.id})).structuredContent
  assert.equal(fresh.revision,ref.revision)
  assert.deepEqual(fresh.guidance,{...started.guidance,changedFiles:[]})
  const rejected=await call('task_backfill',{...ref,...example})
  assert.equal(rejected.isError,true)
  assert.equal(rejected.structuredContent.retryable,true)
  assert.deepEqual(rejected.structuredContent.issues.map(x=>x.path),correct.decode)
  const preview=(await call('task_backfill',{...ref,...example,args:[[{price:10000,qty:1}],{member:true}],previewOnly:true})).structuredContent
  assert.deepEqual(preview.preview.argTypes,['array','object'])
  assert.equal(preview.revision,ref.revision)
  assert.equal(fs.existsSync(path.join(root,example.file)),false)
  // 显式字面字符串重建 4.0 已写入的错误模板（模板字节保持兼容）。
  const added=(await call('task_backfill',{...ref,...example,literalStrings:correct.decode})).structuredContent
  const original=read(example.file)
  assert.equal((await call('task_correct_test',{...ref,...correct})).isError,true)
  ref.revision=added.revision
  for(const extra of [{expected:10000},{file:'tests/original.test.mjs'},{decode:['/expected']}]){
    assert.equal((await call('task_correct_test',{...ref,...correct,...extra})).isError,true)
  }
  assert.equal(read(example.file),original)
  const red=(await call('task_correct_test',{...ref,...correct})).structuredContent
  assert.deepEqual(red.history.at(-1).related,['member'])
  assert.equal(red.used,0)
  assert.equal(red.history.at(-1).correction.before,added.added[0].digest)
  const dir=path.join(projectDir(root),'tasks',ref.id)
  const archived=fs.readdirSync(dir).map(f=>JSON.parse(fs.readFileSync(path.join(dir,f),'utf8'))).find(v=>v.pendingCorrection)
  assert.equal(archived.pendingCorrection.original,original)
  assert.equal(red.pendingCorrection,undefined)
  write(discount)
  const done=(await call('task_verify',{...ref,revision:red.revision})).structuredContent
  assert.equal(done.state,'verified')
  assert.equal(done.used,0)
  assert.equal(done.history.at(-1).changes.kind,'initial')
  assert.equal(read('tests/original.test.mjs'),js)
  const blocked=await call('task_correct_test',{...ref,revision:done.revision,...correct})
  assert.equal(blocked.isError,true)
  assert.match(blocked.content[0].text,/已经通过验证/)
})

test('S3 JSONL 恢复数组与格式名，不改预期或历史；不覆盖手改文件，降级后禁止纠错',t=>{
  const {root,read,write,step,update}=fixture(t)
  const source='export function exportRows(rows, format="csv"){if(format!=="csv")throw Error("format");return "csv"}'
  write(source,'export.mjs')
  commitFixture(root)
  const method='export.mjs#exportRows'
  step('start',{...spec,files:['export.mjs'],checks:[{behavior:'对象逐行输出',test:'jsonl'}],methods:[{...spec.methods[0],id:method}]})
  const file='tests/jsonl.test.mjs'
  const rows=[{name:'张三',flag:true,n:0,value:null},{name:'李四',nested:['换\n行']}]
  const expected=rows.map(x=>JSON.stringify(x)+'\n').join('')
  const input={file,method,test:'jsonl',args:[JSON.stringify(rows),'"jsonl"'],expected}
  assert.throws(()=>step('backfill',input),/重复编码/)
  step('backfill',{...input,literalStrings:correct.decode})
  const generated=read(file)
  write(source.replace('if(format', 'if(format==="jsonl")return rows.map(r=>JSON.stringify(r)+"\\n").join("");if(format'),'export.mjs')
  const failed=step('verify')
  assert.deepEqual(failed.history[0].related,['jsonl'])
  write(generated+'\n',file)
  assert.throws(()=>step('correct_test',{...correct,file}),/受保护/)
  assert.equal(read(file),generated+'\n')
  write(generated,file)
  update({level:2})
  assert.throws(()=>step('correct_test',{...correct,file}),/L3/)
  update({level:4})
  const done=step('correct_test',{...correct,file})
  assert.equal(done.state,'verified')
  assert.equal(done.history.length,2)
  assert.equal(done.history[1].correction.previousRun,failed.history[0].runId)
  assert.equal(done.used,0)
  assert.equal(runDetail(root,done.history[0].runId).decision,'block')
  assert.equal(read(file).split('\n').at(-3),generated.split('\n').at(-3))
})

test('首次实现、测试变动和无变化不扣次；外部批次与插件补丁共用预算，手动修正仍可验证',t=>{
  const {write,step}=fixture(t)
  step('start',spec)
  step('backfill',{...example,args:[[{price:10000,qty:1}],{member:true}]})
  assert.equal(step('verify').used,0)
  write(cart+'\n// first')
  assert.equal(step('verify').used,0)
  write("import test from 'node:test';test('extra',()=>{})",'tests/extra.test.mjs')
  write('export const note=1','unrelated.mjs')
  const only=step('verify')
  assert.deepEqual(only.history.at(-1).changes.outside,['unrelated.mjs'])
  assert.deepEqual(only.history.at(-1).changes.testFiles,['tests/extra.test.mjs'])
  assert.equal(only.used,0)
  write(cart+'\n// second')
  write('export const currency="USD"','line.mjs')
  const ext=step('verify')
  assert.deepEqual(ext.history.at(-1).changes.implementation,['cart.mjs','line.mjs'])
  assert.equal(ext.externalAttempts,1)
  assert.equal(ext.stalled,1)
  assert.equal(step('verify').used,1)
  const patch={failure:'member',file:'cart.mjs',before:'second',after:'third',reason:'无改善验证'}
  const stopped=step('repair',patch)
  assert.deepEqual([stopped.used,stopped.attempts,stopped.externalAttempts,stopped.stalled],[2,1,1,2])
  assert.equal(stopped.reason,'no-improvement')
  assert.throws(()=>step('repair',patch),/预算/)
  write(discount)
  const done=step('verify')
  assert.equal(done.state,'verified')
  assert.equal(done.attempts,1)
  assert.equal(done.externalBatches,3)
  assert.equal(done.used,2)
  assert.equal(done.history.at(-1).changes.kind,'after-stop')
})

test('一批外部修复达到预算后拒绝插件继续写入，不把无变化复验算作修复',t=>{
  const {write,step}=fixture(t,1)
  step('start',spec)
  step('backfill',{...example,args:[[{price:10000,qty:1}],{member:true}]})
  write(cart+'\n// first')
  assert.equal(step('verify').used,0)
  write(cart+'\n// next')
  const stopped=step('verify')
  assert.equal(stopped.reason,'budget-exhausted')
  assert.deepEqual(stopped.history.at(-1).budget,{plugin:0,external:1,used:1,limit:1})
  assert.throws(()=>step('repair',{failure:'member',file:'cart.mjs',before:'next',after:'again',reason:'retry'}),/预算/)
  assert.equal(step('verify').used,1)
})
