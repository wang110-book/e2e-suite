import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync} from 'node:child_process'
import { hash, localFile } from './fs-utils.mjs'
import {passedNames,nodeFailures} from './evidence.mjs'
import {refuse} from './task-guidance.mjs'
import {maskJsCode} from './code-ast.mjs'

// 只替换白名单运算符；不接受调用方提供任意补丁。限制为单个独立实现文件中的声明。
const swaps=new Map([['>=','>'],['<=','<'],['>','>='],['<','<='],['===','!=='],['!==','==='],
  ['==','!='],['!=','=='],['Math.floor','Math.ceil'],['Math.ceil','Math.floor'],
  ['Math.min','Math.max'],['Math.max','Math.min'],['+','-'],['-','+']])

// 将注释与字符串字面量替换成等长空格，保留后续代码及精确行列位置。
export function maskSource(source, py) {
  if (!py) return maskJsCode(source)
  const state = { inBlockComment: false }
  return source.split('\n').map(line => maskNonCode(line, true, state)).join('\n')
}

export function maskNonCode(line,py,state={inBlockComment:false}) {
  const out=line.split('')
  let prevNonSpace=''
  for (let i=0;i<line.length;i++) {
    const ch=line[i], next=line[i+1]
    if (state.quote) {
      out[i]=' '
      if (ch==='\\' && i+1<line.length) { out[++i]=' '; continue }
      if (line.startsWith(state.quote,i)) {
        for (let j=1;j<state.quote.length;j++) out[++i]=' '
        delete state.quote
      }
      continue
    }
    if (!py && state.inBlockComment) {
      out[i]=' '
      if (ch==='*' && next==='/') { out[++i]=' '; state.inBlockComment=false }
      continue
    }
    if (!py && ch==='/' && next==='*') {
      out[i]=' '; out[++i]=' '; state.inBlockComment=true; continue
    }
    if ((py && ch==='#') || (!py && ch==='/' && next==='/')) {
      for (let j=i;j<line.length;j++) out[j]=' '
      break
    }
    if (ch==="'" || ch==='"' || (!py && ch==='`')) {
      state.quote=py && line.startsWith(ch.repeat(3),i) ? ch.repeat(3) : ch
      out[i]=' '
      for (let j=1;j<state.quote.length;j++) out[++i]=' '
      continue
    }
    if (!py && ch==='/' && (!prevNonSpace || '(=,[!:;&|?{}+-*%^~<>'.includes(prevNonSpace))) {
      // Skip JS regex literals so /\/\*/ or /'/ cannot corrupt subsequent lines.
      i++
      let inClass=false
      while (i<line.length) {
        const rc=line[i]
        if (rc==='\\' && i+1<line.length) { i+=2; continue }
        if (rc==='[') inClass=true
        else if (rc===']') inClass=false
        else if (rc==='/' && !inClass) break
        i++
      }
      prevNonSpace='/'
      continue
    }
    if (ch!==' ' && ch!=='\t') prevNonSpace=ch
  }
  // Single-line quotes must not leak across EOL.
  if (state.quote && (state.quote === "'" || state.quote === '"')) delete state.quote
  return out.join('')
}

export function variants(source,entry,py) {
  const start=entry.definition.line-1
  const lines=source.split('\n')
  const list=[]
  const state={inBlockComment:false}
  let depth=0
  for (let i=start;i<lines.length && list.length<24;i++) {
    const raw=lines[i]
    let line=maskNonCode(raw,py,state)
    if (i>start && (py ? /^\S/.test(line) : /^\s*(?:export\s|(?:async\s+)?function\s)/.test(line))) break
    // 只处理简单函数体，避免越过右括号或单行箭头表达式去变异邻近代码。
    if (!py) {
      if (i===start && /=>\s*[^{\s]/.test(line)) {
        line=line.split(';')[0]
      } else {
        for (let j=0;j<line.length;j++) {
          if (line[j]==='{') depth++
          if (line[j]==='}' && --depth===0) { line=line.slice(0,j); break }
        }
      }
    }
    for (const m of line.matchAll(/=>|--|\+\+|>>|<<|>=|<=|===|!==|==|!=|[<>]|Math\.(?:ceil|floor|min|max)\b|[+-]/g)) {
      const from=m[0],to=swaps.get(from)
      if (!to || (from.length===1 && /[+-]/.test(from) &&
        !/[\w)\]]\s*$/.test(line.slice(0,m.index)))) continue
      if (py && from.startsWith('Math.')) continue
      list.push({line:i+1,column:m.index,from,to})
      if(list.length===24) break
    }
    if (!py && depth<=0 && !state.inBlockComment) break
  }
  return list.sort((a,b)=>Number(/^[+-]$/.test(a.from))-Number(/^[+-]$/.test(b.from)))
}

// 运行已授权项目测试的独立副本，不是系统级沙箱。复制受限的源码，不执行 npm 生命周期。
export function probeBehavior(root,task,args,assets,config) {
  const added=task.added.find(a=>a.test===args.test)
  const entry=assets.methods.find(m=>m.id===added?.method)
  const declared=task.methods.find(m=>m.id===entry?.id)
  const runId=task.history.at(-1)?.runId
  if (task.state!=='verified' || !runId || !entry || declared?.sideEffects!==false ||
      declared.verifiedRun!==runId || !added.passedRun || !task.files.includes(entry.file) ||
      task.frozen[entry.file] || assets.hashes[added.file]!==added.digest) {
    refuse('probe-ineligible','仅可复核本任务已严格通过、已有方法调用证据的授权纯函数生成测试。',
      'review-evidence','task_get',{id:task.id},false)
  }
  const limit=args.limit ?? 3, budget=args.budgetMs ?? 5000
  if (!Number.isInteger(limit)||limit<1||limit>8||!Number.isInteger(budget)||budget<100||budget>30000)
    throw Error('变异数量 1 至 8，预算 100 至 30000 毫秒')
  const start=performance.now(), deadline=start+Math.min(budget,config.budgetMs)
  const py=task.runner==='pytest'
  const source=fs.readFileSync(localFile(root,entry.file),'utf8')
  if (hash(source)!==entry.digest) throw Error('源文件已变化，请重新验收')
  const possible=variants(source,entry,py)
  const risk=possible.length>3 || task.history.some(h=>h.regressions.length) ? 'high':'normal'
  const plan=possible.slice(0,args.limit ?? (risk==='high'?3:2))
  const report={id:task.id,revision:task.revision,runId,test:added.test,method:entry.id,risk,
    candidates:possible.length,planned:plan.length,control:'not-run',killed:0,survived:0,unknown:0,results:[]}
  if (!plan.length) return {...report,reason:'no-supported-operator'}
  const files=Object.keys(assets.hashes).filter(f=>py===f.endsWith('.py') &&
    (f===added.file || !assets.tests.some(t=>t.file===f)))
  if (files.length>1000) return {...report,reason:'module-too-large'}
  const copies=new Map()
  let bytes=0
  for (const file of files) {
    const raw=fs.readFileSync(localFile(root,file))
    bytes+=raw.length
    if (bytes>8*1024*1024) return {...report,reason:'module-too-large'}
    if (hash(raw)!==assets.hashes[file]) throw Error('复核期间源码有变动')
    copies.set(file,raw)
  }
  const pkg=path.join(root,'package.json')
  if (!py && fs.existsSync(pkg)) {
    const {type}=JSON.parse(fs.readFileSync(pkg,'utf8'))
    if (type==='module'||type==='commonjs') copies.set('package.json',JSON.stringify({type}))
  }
  function run(mutation) {
    if (performance.now()>=deadline) return 'budget'
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'e2e-behavior-'))
    try {
      for (const [file,raw] of copies) {
        if (performance.now()>=deadline) return 'budget'
        const target=path.join(dir,file)
        fs.mkdirSync(path.dirname(target),{recursive:true})
        let data=raw
        if (mutation && file===entry.file) {
          const lines=source.split('\n')
          const {line,column,from,to}=mutation
          const s=lines[line-1]
          lines[line-1]=s.slice(0,column)+to+s.slice(column+from.length)
          data=lines.join('\n')
        }
        fs.writeFileSync(target,data,{flag:'wx'})
      }
      const remaining=Math.floor(deadline-performance.now())
      if (remaining<=0) return 'budget'
      const env={HOME:dir,USERPROFILE:dir,TMP:dir,TEMP:dir,TMPDIR:dir,NO_COLOR:'1',PYTEST_DISABLE_PLUGIN_AUTOLOAD:'1',PYTHONDONTWRITEBYTECODE:'1'}
      for (const k of ['PATH','SystemRoot','LANG','PYTHONPATH']) if (process.env[k]) env[k]=process.env[k]
      const p=spawnSync(py?'python':process.execPath,py?['-m','pytest','-vv','--no-header','-rf',added.file]:
        ['--test','--test-reporter=tap',added.file],{cwd:dir,env,windowsHide:true,timeout:remaining,
        killSignal:'SIGKILL',maxBuffer:512*1024,encoding:'utf8',stdio:['ignore','pipe','pipe']})
      if (p.error?.code==='ETIMEDOUT') return 'budget'
      if (p.signal || p.error) return 'unknown'
      const out=p.stdout
      if (p.status===0 && passedNames(task.runner,out).has(added.test)) return 'pass'
      const failed=py ? out.includes('FAILED '+added.test+' ') || out.includes(added.test+' FAILED')
        : nodeFailures(out).some(f=>f.name===added.test)
      const assertion=py ? /^E\s+(?:assert |AssertionError|Failed: DID NOT RAISE)/m.test(out) : /\bERR_ASSERTION\b/.test(out)
      return p.status===1 && failed && assertion ? 'assertion' : 'unknown'
    } finally {fs.rmSync(dir,{force:true,recursive:true})}
  }
  report.control=run()
  if (report.control==='pass') {
    for (const variant of plan) {
      const status=run(variant)
      const outcome=status==='assertion'?'killed':status==='pass'?'survived':'unknown'
      report[outcome]++
      report.results.push({...variant,outcome})
      if (status==='budget') { report.reason='budget';break }
    }
  } else report.reason=report.control==='budget'?'budget':'control-failed'
  if (report.survived) {
    const boundary=report.results.some(r=>r.outcome==='survived' && /^[<>=!]/.test(r.from))
    report.review={action:boundary?'check-threshold':'check-distinct-output',
      gaps:added.behavior?.partitions.reduce((sum,p)=>sum+p.unsampled,0),
      note:'先核对等价变体，再按需求新增独立断言，勿修改冻结测试'}
  }
  report.unrun=plan.length-report.results.length
  report.durationMs=Math.round(performance.now()-start)
  return report
}
