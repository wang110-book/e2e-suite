import { fingerprint } from './assertion-history.mjs'
import { guardEnvironment } from './test-safety.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { hash, localFile, git, testNames } from './fs-utils.mjs'
import { expandBehavior, requirementRange } from './behavior.mjs'
import { expected } from './behavior-plan.mjs'
import { protectionFor, runDetail } from './project-store.mjs'
import { projectDir, publish } from './store-primitives.mjs'

// Public examples must arrive before the implementation, independently of model-generated tests.
export function bindExamples(task, checks) {
  for (const input of checks) {
    if (input.examples===undefined) continue
    const methods=task.methods.filter(m=>m.sideEffects===false && task.files.includes(m.file))
    if (methods.length!==1 || !['node-test','pytest'].includes(task.runner)) {
      throw Error('开工样例需要唯一授权纯函数和可验证的测试入口')
    }
    const id=methods[0].id, name=input.test.trim()
    const samples=expandBehavior({matrix:{examples:input.examples}}).samples
    const plan=task.testPlan?.find(p=>p.test===name)
    const range=plan?.strategy==='range' ? requirementRange(input.behavior,id) : null
    for (const sample of samples) {
      const [x]=sample.args
      if ((range && (sample.args.length!==1 || !Number.isSafeInteger(x) || x>range.max ||
          range.bands.findLast(([lo])=>lo<=x)?.[1]!==sample.expected)) ||
          (task.rules?.[name] && expected(task.rules[name],sample.args)!==sample.expected)) {
        throw Error('开工样例与既有规则冲突，请核实单位或规则版本')
      }
    }
    task.anchors ??= []
    task.anchors.push({test:name,method:id,samples})
    if (!plan && !task.existing.includes(name)) {
      task.testPlan ??= []
      task.testPlan.push({test:name,method:id,strategy:'examples',maxInputs:samples.length})
    }
  }
}

// Handwritten assertions cannot certify themselves. Compare against the pre-edit examples too.
export function crossCheck(root,task,passed,timeout) {
  const conflicts=[]
  for (const anchor of task.anchors || []) {
    if (!passed.has(anchor.test)) continue
    const [file,name]=anchor.method.split('#')
    const py=task.runner==='pytest'
    const code=py ? [
      'import importlib, json, sys, inspect, asyncio',
      'spec=json.load(sys.stdin)',
      'fn=getattr(importlib.import_module(spec["module"]),spec["name"])',
      'for i,row in enumerate(spec["samples"]):',
      ' v=fn(*row["args"])',
      ' if inspect.isawaitable(v): v=asyncio.run(v)',
      ' if json.dumps(v,sort_keys=True)!=json.dumps(row["expected"],sort_keys=True): sys.exit(i+1)',
    ].join('\n') : [
      "import {isDeepStrictEqual} from 'node:util'",
      "import fs from 'node:fs'",
      "const {url,name,samples}=JSON.parse(fs.readFileSync(0,'utf8'))",
      "const fn=(await import(url))[name]",
      "for(const [i,row] of samples.entries())if(!isDeepStrictEqual(await fn(...row.args),row.expected))process.exit(i+1)",
    ].join('\n')
    const data={module:file.replace(/\.py$/,'').replaceAll('/','.'),url:pathToFileURL(localFile(root,file)).href,name,samples:anchor.samples}
    const result=spawnSync(py?'python':process.execPath,py?['-B','-c',code]:['--input-type=module','-e',code],{
      cwd:root,env:guardEnvironment(root,task.runner,process.env),input:JSON.stringify(data),timeout:Math.max(1,Math.min(5000,timeout)),windowsHide:true,maxBuffer:65536})
    if (result.status!==0 || result.error) conflicts.push(anchor.test)
  }
  return conflicts
}

// A business correction is a reviewed, exact transition. Never reset a baseline or exempt a name.
export function reviewExpectation(root,{runId,file,reason,digest}) {
  const run=runDetail(root,runId), baseline=protectionFor(root)
  if (!baseline || run.protection?.id!==baseline.id || run.reason!=='assertion-review' ||
      run.scope!=='full' || run.testResult!=='passed' || !run.changedAssertions?.length ||
      run.commit!==git(root,'rev-parse','HEAD').trim()) throw Error('需当前提交和保护基线的全量断言复核记录')
  const raw=fs.readFileSync(localFile(root,file))
  const target=hash(raw)
  const transitions=(run.reviewFiles || []).filter(row=>row.file===file && row.after===target)
  if (!transitions.length || !transitions.every(row=>row.tests.every(n=>testNames(file,raw.toString()).includes(n)))) {
    throw Error('复核文件、用例或内容不匹配')
  }
  // A review can only change a literal expected value. Do not authorize executable changes.
  const affected=new Set()
  for (const row of transitions) {
    const before=git(root,'--no-replace-objects','cat-file','blob',row.ref)
    if (![before,before.replace(/\r?\n/g,'\r\n')].some(v=>hash(v)===row.before)) throw Error('原始文件摘要不符')
    const mask=text=>text.replace(/\r\n/g,'\n').replace(file.endsWith('.py')
      ? /(\bassert\s+[^\n;=]+==\s*)(?:-?\d+(?:\.\d+)?|True|False|None)(?=\s*(?:#|$))/gm
      : /(\bassert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)\([^;\n]*,\s*)(?:-?\d+(?:\.\d+)?|true|false|null)(?=\s*\))/g,'$1<expected>')
    if (before===raw.toString() || mask(before)!==mask(raw.toString())) throw Error('仅支持原输入和断言不变的数值、布尔或空值预期纠错')
    for (const n of row.tests) if (run.changedAssertions.includes(n)) affected.add(n)
    row.replacement=fingerprint(file,raw,new Set(row.tests))
    if (!affected.size || !row.replacement || row.replacement.marks.length!==row.tests.length) throw Error('缺少原用例断言')
  }
  if (!digest) return {file,digest:target,tests:[...affected],action:'review-only'}
  if (target!==digest || typeof reason!=='string' || reason.trim().length<8 || reason.length>500) throw Error('请核对内容摘要并给出具体业务变更依据')
  const dir=path.join(projectDir(root),'reviews-assertions',baseline.id)
  for (const row of transitions) {
    const name=hash(JSON.stringify([row.file,row.before,row.after]))+'.json'
    if (!fs.existsSync(path.join(dir,name))) publish(dir,name,{...row,reason,runId,commit:run.commit,at:new Date().toISOString()})
  }
  return {file,accepted:transitions.length,verificationRequired:true}
}

export function reviewedAssertions(root,baseline,records,reviewFiles) {
  const dir=path.join(projectDir(root),'reviews-assertions',baseline.id)
  if (fs.existsSync(dir)) {
    const receipts=fs.readdirSync(dir).filter(n=>n.endsWith('.json')).map(n=>JSON.parse(fs.readFileSync(path.join(dir,n),'utf8')))
    records=records.map(record=>{
      const seen=new Set()
      while (!seen.has(record.digest)) {
        seen.add(record.digest)
        const next=receipts.find(row=>row.file===record.file && row.before===record.digest &&
          row.replacement?.digest===row.after && row.replacement.file===record.file && ancestor(root,row.commit))
        if (!next) break
        record=next.replacement
      }
      return record
    })
  }
  for (const record of records) {
    try {
      const after=hash(fs.readFileSync(localFile(root,record.file)))
      if (record.digest===after) continue
      const ref=record.sourceBlob || (record.sourceCommit||baseline.commit)+':./'+record.file
      reviewFiles.push({file:record.file,ref,before:record.digest,after,tests:record.marks.map(([name])=>name)})
    } catch { /* Missing files retain protection. */ }
  }
  return records
}

function ancestor(root,commit) {
  return /^[a-f0-9]{40,64}$/.test(commit) &&
    spawnSync('git',['merge-base','--is-ancestor',commit,'HEAD'],{cwd:root,windowsHide:true,timeout:5000}).status===0
}

// Carry disputed examples across task boundaries. Only recheck if that case still passes.
export function dispute(root,task,conflicts) {
  if (!task.baselineId) return
  const dir=path.join(projectDir(root),'disputed',task.baselineId)
  for (const anchor of task.anchors||[]) if (conflicts.includes(anchor.test)) {
    const entry={anchor,commit:task.commit,runner:task.runner}
    const file=hash(JSON.stringify(entry))+'.json'
    if (!fs.existsSync(path.join(dir,file))) publish(dir,file,entry)
  }
}

export function unresolved(root,baseline,passed,deadline) {
  const dir=path.join(projectDir(root),'disputed',baseline.id)
  if (!fs.existsSync(dir)) return []
  const blocked=[]
  for (const file of fs.readdirSync(dir).filter(n=>n.endsWith('.json'))) {
    const {anchor,runner,commit}=JSON.parse(fs.readFileSync(path.join(dir,file),'utf8'))
    if (!passed.has(anchor.test) || !ancestor(root,commit)) continue
    blocked.push(...crossCheck(root,{anchors:[anchor],runner},passed,deadline-Date.now()))
  }
  return blocked
}

function emptyAssertion(root,file,name) {
  const py=file.endsWith('.py')
  const source=fs.readFileSync(localFile(root,file),'utf8')
  const entries=[...source.matchAll(py ? /^\s*(?:async\s+)?def\s+(test_\w+)\s*\([^)]*\)\s*:/gm :
    /\b(?:test|it)\s*\(\s*['"]([^'"]+)['"]\s*,/g)]
  const i=entries.findIndex(m=>(py?file+'::':'')+m[1]===name)
  if (i<0) return false
  const body=source.slice(entries[i].index+entries[i][0].length,entries[i+1]?.index)
    .replace(py ? /#.*$/gm : /\/\/.*$|\/\*[\s\S]*?\*\//gm,'').trim()
  if (py) return /^(?:pass|assert\s+(?:True|1|(\d+)\s*==\s*\1))\s*$/.test(body)
  const code=body.replace(/^(?:async\s*)?(?:\(\s*\)\s*=>|function\s*\(\s*\))\s*\{?\s*/,'')
    .replace(/[\s;})]+$/,'')
  return !code || /^(?:return\s+)?assert(?:\.ok)?\(\s*(?:true|1)$/.test(code) ||
    /^assert\.(?:strictEqual|equal|deepStrictEqual)\(\s*(true|false|\d+)\s*,\s*\1$/.test(code)
}

export function checkEvidence(root,task,assets,passed,trace) {
  const issues=[]
  const single=task.methods.length===1 && task.methods[0].sideEffects===false && task.checks.length===1
  for (const c of task.checks) {
    if (!passed.has(c.test) || task.added.some(a=>a.test===c.test)) continue
    const files=assets.tests.filter(t=>t.names.includes(c.test))
    if (files.length>1) issues.push({test:c.test,reason:'ambiguous-case'})
    if (files.length!==1) continue // Dynamic cases retain the runner's evidence level.
    const file=files[0].file
    const callers=single && trace?.methods?.find(m=>m.id===task.methods[0].id)?.callers
    if (emptyAssertion(root,file,c.test)) issues.push({test:c.test,reason:'empty-assertion',file})
    else if (callers?.length && !callers.includes(file)) issues.push({test:c.test,reason:'unrelated-test',file})
  }
  return issues
}
