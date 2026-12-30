import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual} from 'node:util'
import { git, hash, localFile } from './fs-utils.mjs'
import {requirementRange} from './behavior.mjs'

// 声明式整数表达式。禁止代码、属性访问、任意函数与非安全整数。
const binary={
  add:(a,b)=>a+b, sub:(a,b)=>a-b, mul:(a,b)=>a*b, min:Math.min, max:Math.max,
  floorDiv:(a,b)=>{
    if (b<=0) throw Error('除数须为正')
    const result=Math.floor(a/b)
    return result===0?0:result
  }
}
function check(ok) {
  if (!ok) throw Error('无效业务规则或输入超出已声明域')
}
function expression(expr,args,depth=0) {
  check(depth<16)
  if (Number.isSafeInteger(expr)) return expr
  if (typeof expr==='string' && /^\$[0-2]$/.test(expr)) {
    const value=args[Number(expr[1])]
    check(value!==undefined)
    return value
  }
  check(Array.isArray(expr))
  const [op,...terms]=expr
  check(typeof op==='string')
  if (op==='if') {
    check(terms.length===3)
    const condition=expression(terms[0],args,depth+1)
    check(typeof condition==='boolean')
    return expression(terms[condition?1:2],args,depth+1)
  }
  check(Object.hasOwn(binary,op) && terms.length===2)
  const values=terms.map(t=>expression(t,args,depth+1))
  check(values.every(Number.isSafeInteger))
  const n=binary[op](...values)
  check(Number.isSafeInteger(n))
  return n===0?0:n
}

export function expected(rule,args) {
  check(args.length===rule.domains.length)
  for (const [i,[lo,hi]] of rule.domains.entries()) {
    const v=args[i]
    check(lo===false ? typeof v==='boolean' : Number.isSafeInteger(v) && v>=lo && v<=hi)
  }
  return expression(rule.expect,args)
}

function width([lo,hi]) {
  return lo===false ? 2 : hi-lo+1
}
function at([lo],i) {
  return lo===false ? !!i : lo+i
}

function inDomain(dims,args) {
  return Array.isArray(args) && args.length===dims.length && dims.every(([lo,hi],i)=>
    lo===false ? typeof args[i]==='boolean' : Number.isSafeInteger(args[i]) && args[i]>=lo && args[i]<=hi)
}

// 每条关系必须可在声明域内构造一对输入。关系只选择输入，预期仍由独立公式给出。
function relationSeeds(rule,add) {
  const {domains,relations=[],anchors=[]}=rule
  check(Array.isArray(relations) && relations.length<=4)
  for (const relation of relations) {
    check(relation && typeof relation==='object' && Object.keys(relation).every(k=>k==='delta'||k==='kind'))
    const {delta,kind}=relation
    check(['equal','nonincreasing','nondecreasing'].includes(kind) &&
      Array.isArray(delta) && delta.length===domains.length && delta.some(n=>n!==0))
    const bounds=domains.map(([lo,hi],i)=>{
      const shift=delta[i]
      check(Number.isSafeInteger(shift) && (lo===false?shift===0:Math.abs(shift)<=hi-lo))
      return lo===false ? [false,true] : [lo-Math.min(shift,0),hi-Math.max(shift,0)]
    })
    const seeds=anchors.filter(a=>bounds.every(([lo,hi],i)=>lo===false || a[i]>=lo && a[i]<=hi)).slice(0,1)
    // 避免只在饱和区比较，正负差值各取一端。保留可平移的首个历史点。
    for (const side of [0,1]) seeds.push(bounds.map((d,i)=>d[(side+i)%2]))
    for (const row of seeds) {
      add(row)
      add(row.map((x,i)=>delta[i]?x+delta[i]:x))
    }
  }
}

function verifyPairs(rule,examples) {
  if (!rule.relations?.length) return 0
  const table=new Map(examples.map(([args,y])=>[JSON.stringify(args),y]))
  let count=0
  for (const {delta,kind} of rule.relations) {
    let found=false
    for (const [args,y] of examples) {
      const key=JSON.stringify(args.map((x,i)=>delta[i]?x+delta[i]:x))
      if (!table.has(key)) continue
      const next=table.get(key)
      const matches=kind==='equal'?next===y:Number.isSafeInteger(next) && Number.isSafeInteger(y) &&
        (kind==='nonincreasing'?next<=y:next>=y)
      if (!matches) throw Error('已声明的业务关系与独立公式不一致，请核对 '+kind+' 和 delta')
      found=true
      count++
    }
    check(found)
  }
  return count
}

// 针对 x-y 及 floor(x*y/d) 选取成组输入。保留其余维度，避免靠题目特定值匹配。
function arithmeticTargets(dims,expr) {
  const targets=[]
  function visit(t,depth=0) {
    if (!Array.isArray(t) || depth>=16 || targets.length>=4) return
    const product=t[0]==='floorDiv' && Array.isArray(t[1]) && t[1][0]==='mul' && Number.isSafeInteger(t[2]) && t[2]>1
    if (product || t[0]==='sub') {
      const [,x,y]=product?t[1]:t
      if ([x,y].every(a=>typeof a==='string' && /^\$[0-2]$/.test(a)) && x!==y) {
        const i=Number(x[1]),j=Number(y[1])
        if ([i,j].every(k=>dims[k] && dims[k][0]!==false)) targets.push({i,j,d:product?t[2]:0})
      }
    }
    for (const a of t.slice(1)) visit(a,depth+1)
  }
  visit(expr)
  return targets
}

function arithmeticEdges(dims,targets,slots,add) {
  for (const {i,j,d} of targets) {
    const limit=Math.floor(slots/targets.length)
    let used=0
    const [lo,hi]=dims[i], [min,max]=dims[j]
    const start=d?Math.max(lo,2):Math.max(lo,min)
    for (let k=0;k<Math.min(128,limit) && used+2<=limit;k++) {
      const x=k%2===0 ? start+k/2 : Math.floor(start+(hi-start)*(k+1)/(limit+1))
      if (x<lo || x>hi) continue
      const pivot=d?Math.ceil(d/x):x
      if (pivot<=min || pivot>max) continue
      for (const y of [pivot-1,pivot]) {
        add(dims.map(([v],n)=>n===i?x:n===j?y:v))
        used++
      }
    }
  }
}

// 取整以多个商的跳变点和全额扣减点为中心。差值用等量平移、交换和缺口两侧。
// 候选只改变参数，预期仍由开工公式计算。多个运算交替取点，避免先遇到的分支耗尽预算。
function* businessPairs(dims,{i,j,d}) {
  const [lo,hi]=dims[i], [min,max]=dims[j]
  const row=(x,y)=>dims.map(([v],n)=>n===i?x:n===j?y:v)
  const scales=[1,2,5,10,20,50,100,200,500,1000,2000,5000,10000]
  if (d) {
    const xs=new Set([hi,hi-1,lo+1,...scales,...scales.map(n=>n-1),...scales.map(n=>n+1)])
    for (const x of xs) {
      if (x<=0 || x<lo || x>hi) continue
      for (const q of [1,2,5,10,100]) {
        if (!Number.isSafeInteger(q*d)) break
        const pivot=Math.ceil(q*d/x)
        for (const y of [pivot-1,pivot,pivot+1]) yield row(x,y)
        if (q===1) {
          for (const y of [d-1,d,d+1,0,1,max]) yield row(x,y)
          for (const parts of [2,4,5,10]) yield row(x,Math.floor(d/parts))
        }
      }
    }
  } else {
    const lower=Math.max(lo,min), upper=Math.min(hi,max)
    if (lower>upper) return
    const pivots=new Set([lower,upper, ...scales, ...scales.map(n=>n-1)])
    for (let k=1;k<16;k++) pivots.add(lower+Math.floor((upper-lower)*k/16))
    for (const n of pivots) {
      if (n<lower || n>upper) continue
      for (const delta of [0,1,2,5,10,20,50,100]) {
        yield row(n,n-delta)
        yield row(n-delta,n)
        if (!delta) {
          for (const edge of [min,min+1,max-1,max]) yield row(n,edge)
          for (const edge of [lo,lo+1,hi-1,hi]) yield row(edge,n)
        }
      }
    }
  }
}

function addBusinessInputs(dims,targets,slots,add,seen) {
  const active=targets.map(t=>businessPairs(dims,t))
  const before=seen.size
  while (active.length && seen.size-before<slots) {
    const source=active.shift()
    const next=source.next()
    if (!next.done) {
      add(next.value)
      active.push(source)
    }
  }
  return seen.size-before
}

// 小整数域逐点覆盖；大域取端点、同值、相邻值及可复现的内部组合。
export function combinations(rule,limit=64,sampleLimit=64,history=[],extra={}) {
  const { diffInputs=[], faultInputs=[] } = extra || {}
  const dims=rule.domains
  const anchors=rule.anchors ?? []
  check(Array.isArray(anchors) && anchors.length<=32 && anchors.every(a=>Array.isArray(a)))
  const size=dims.reduce((n,d)=>n*width(d),1)
  check(Number.isInteger(sampleLimit) && sampleLimit>=64 && sampleLimit<=4096)
  const cap=size<=limit ? size : Math.min(size,sampleLimit)
  const seen=new Set(), examples=[]
  function add(args) {
    const key=JSON.stringify(args)
    if (seen.has(key) || examples.length>=cap) return
    examples.push([args,expected(rule,args)])
    seen.add(key)
  }
  function addSafe(args) {
    if (!inDomain(dims,args)) return
    add(args)
  }
  // 差异候选不得挤掉必测关系、历史点和端点。域内的公式错误必须向上传递。
  for (const row of anchors) add(row)
  relationSeeds(rule,add)
  if (size>limit) {
    for (const side of [0,1]) {
      const corner=dims.map(d=>d[side])
      add(corner)
      for (const [i,d] of dims.entries()) if (width(d)>1) {
        add(corner.with(i,at(d,side?width(d)-2:1)))
      }
    }
  }
  for (const row of faultInputs) addSafe(row)
  // 同一输入可能同时来自已提交的测试模板和运行记录，只执行、计数一次。
  const faultReused=new Set(faultInputs.map(row=>JSON.stringify(row)).filter(key=>seen.has(key))).size
  const before=examples.length
  // 普通模板只占部分名额，不能把已确认的故障、差异候选和关系点挤出预算。
  for (const row of history) {
    if (examples.length-before>=Math.floor(cap/4)) break
    addSafe(row)
  }
  const reused=examples.length-before
  const beforeDiff=examples.length
  for (const row of diffInputs) {
    if (examples.length-beforeDiff>=Math.floor(cap/4)) break
    addSafe(row)
  }
  const diffMatched=examples.length-beforeDiff
  let businessMatched=0
  if (size<=limit) {
    for (let n=0;n<size;n++) {
      let k=n
      add(dims.map(d=>{const j=k%width(d); k=Math.floor(k/width(d)); return at(d,j)}))
    }
  } else {
    const point=(d,f)=>at(d,Math.min(width(d)-1,Math.floor(width(d)*f)))
    for (const a of [0,1,0.5]) for (const b of [0,1,0.5]) {
      for (let i=0;i<dims.length;i++) add(dims.map((d,j)=>point(d,i===j?a:b)))
    }
    for (let i=0;i<dims.length;i++) {
      const d=dims[i]
      for (const offset of [1,width(d)-2]) if (offset>=0 && offset<width(d)) {
        for (const f of [0,1]) add(dims.map((v,j)=>i===j?at(d,offset):point(v,f)))
      }
    }
    for (let i=0;i<dims.length;i++) for (let j=i+1;j<dims.length;j++) {
      if (dims[i][0]===false || dims[j][0]===false) continue
      const lo=Math.max(dims[i][0],dims[j][0]), hi=Math.min(dims[i][1],dims[j][1])
      if (hi<lo) continue
      for (const delta of [-1,0,1]) {
        const row=dims.map(d=>point(d,0.5))
        row[i]=lo+Math.floor((hi-lo)/2)
        row[j]=Math.min(hi,Math.max(lo,row[i]+delta))
        add(row)
      }
    }
    // 对万分比减免等公式，整除分母也常是业务的饱和点。
    // 在每个整数维度交叉检查分母两侧、最小非零值及恰好整除的位置。
    const divisors=new Set()
    function visit(term,depth=0) {
      if (!Array.isArray(term) || divisors.size>=4 || depth>=16) return
      if (term[0]==='floorDiv' && Number.isSafeInteger(term[2]) && term[2]>0) divisors.add(term[2])
      for (const arg of term.slice(1)) visit(arg,depth+1)
    }
    visit(rule.expect)
    for (const divisor of divisors) {
      for (let i=0;i<dims.length;i++) {
        const [lo,hi]=dims[i]
        if (lo===false) continue
        for (const pivot of [divisor,divisor-1,divisor+1]) {
          if (pivot<lo || pivot>hi) continue
          for (const other of [1,divisor,divisor-1,0]) {
            const args=dims.map(([a,b],j)=>j===i?pivot:a===false?false:Math.max(a,Math.min(other,b)))
            add(args)
          }
        }
      }
    }
    const targets=arithmeticTargets(dims,rule.expect)
    arithmeticEdges(dims,targets,Math.min(cap-examples.length,Math.floor(cap/4)),add)
    if (cap>=128) businessMatched=addBusinessInputs(dims,targets,
      Math.min(cap-examples.length,Math.floor(cap/3)),addSafe,seen)
    // 先覆盖常用的小值和成对组合，再在每个维度分层抽样。只计算预期，不调用业务方法。
    if (cap>64) {
      // Reserve explicit budget so tiny-int grid never starves stratified & PRNG interior sampling.
      const gridBefore=examples.length
      const gridCap=Math.max(16,Math.floor(cap/6))
      for (let i=0;i<dims.length && examples.length-gridBefore<gridCap;i++) {
        for (let j=i+1;j<dims.length && examples.length-gridBefore<gridCap;j++) {
          for (let a=0;a<Math.min(16,width(dims[i])) && examples.length-gridBefore<gridCap;a++) {
            for (let b=0;b<Math.min(16,width(dims[j])) && examples.length-gridBefore<gridCap;b++) {
              add(dims.map((d,k)=>at(d,k===i?a:k===j?b:0)))
            }
          }
        }
      }
      const divisions=Math.min(128,Math.floor(cap/4))
      for (let n=0;n<divisions;n++) {
        add(dims.map((d,j)=>point(d,((n*(2*j+1)+j*17)%divisions+0.5)/divisions)))
      }
    }
    let seed=0x4831
    for (let n=0;n<4*cap && examples.length<cap;n++) {
      add(dims.map(d=>{
        seed=(Math.imul(seed,1664525)+1013904223)>>>0
        return at(d,Math.floor(seed/4294967296*width(d)))
      }))
    }
  }
  const pairs=verifyPairs(rule,examples)
  const missingFaults=new Set(faultInputs.filter(row=>inDomain(dims,row))
    .map(row=>JSON.stringify(row)).filter(key=>!seen.has(key))).size
  return {examples,size,...(pairs?{pairs}:{}),...(reused?{reused}:{}),
    ...(missingFaults?{missingFaults}:{}),...(businessMatched?{businessMatched}:{}),
    ...(diffMatched?{diffMatched}:{}),...(faultReused?{faultReused}:{})}
}

// 先交替各来源的首尾，再向中间取点。避免一份长表独占多模块的历史名额。
export function mergeHistory(groups,limit) {
  const unique=new Map()
  const longest=Math.max(0,...groups.map(rows=>rows.length))
  for (let i=0;i<longest;i++) {
    for (const rows of groups) {
      if (i>=rows.length) continue
      const args=rows[i%2 ? rows.length-1-(i>>1) : i>>1]
      unique.set(JSON.stringify(args),args)
      if (unique.size>=limit) return [...unique.values()]
    }
  }
  return [...unique.values()]
}

// 只取已冻结且通过过的同源模板中的输入。旧预期、源文件和测试脚本都不参与计算。
export function historyInputs(root,task,assets,entry,via,rule,limit) {
  if (!entry.callers?.length || rule.domains.reduce((n,d)=>n*width(d),1)<=limit) return []
  const accepted=new Set(task.protectedCases)
  const files=new Set(assets.tests.filter(t=>t.names.length===1 && accepted.has(t.names[0])).map(t=>t.file))
  const groups=[]
  const preferred=new Set(task.recoveredFiles||[])
  const callers=entry.callers.filter(f=>files.has(f))
  callers.sort((a,b)=>Number(preferred.has(b))-Number(preferred.has(a)))
  for (const file of callers.slice(0,16)) {
    if (!task.frozen[file] || task.frozen[file]!==assets.hashes[file]) continue
    const source=fs.readFileSync(localFile(root,file),'utf8')
    if (hash(source)!==task.frozen[file]) continue
    const py=file.endsWith('.py')
    const target=via??entry.file
    const rel=path.posix.relative(path.posix.dirname(file),target)
    const header=py ? 'import json\nfrom '+target.slice(0,-3).replaceAll('/','.')+' import '+entry.name+' as subject\n'
      : "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { "+entry.name+
        ' as subject } from '+JSON.stringify(rel.startsWith('.')?rel:'./'+rel)+'\n'
    const text=source.replaceAll('\r\n','\n')
    if (!text.startsWith(header)) continue
    const literals=py ? /(?:subject\(\*|for args, expected in )json\.loads\(("(?:\\.|[^"\\])*")\)/g
      : /(?:subject\(\.\.\.|for \(const \[args, expected\] of )JSON\.parse\(("(?:\\.|[^"\\])*")\)/g
    const result=[]
    for (const match of text.matchAll(literals)) {
      let values
      try {values=JSON.parse(JSON.parse(match[1]))} catch {continue}
      if (!Array.isArray(values)) continue
      const rows=match[0].startsWith('for ')?values.slice(0,4096).map(pair=>pair?.[0]):[values]
      for (const args of rows) {
        if (result.length>=4096) break
        if (inDomain(rule.domains,args)) result.push(args)
      }
      if (result.length>=4096) break
    }
    if (result.length) groups.push(result)
  }
  return mergeHistory(groups,256)
}

export function samplingPlan(budgetMs,asynchronous,perCallUs,risk={}) {
  // 每个方法最多使用前台预算的十分之一。平滑缩放避免多计划任务在 3000ms 处断崖跌至 64。
  if (asynchronous || budgetMs<=0) return {limit:64,sampleLimit:64,reason:'limited'}
  const limit=perCallUs ? Math.max(64,Math.min(4096,Math.floor(100*budgetMs/perCallUs))) : 4096
  if (!perCallUs) return {limit,sampleLimit:budgetMs<1000?64:64,reason:'default'}
  const tier=risk?.tier
  const tierCap = tier==='docs-comments' && !risk.hasHistoryFaults ? 128
    : tier==='refactor' && !risk.hasHistoryFaults && !risk.isMoneyOrStock ? 512
    : 1024
  const cap = Math.min(tierCap, limit)
  return {limit,sampleLimit:cap,reason:budgetMs<3000?'limited':'cost',...(tier && tier!=='none'?{tier}:{})}
}

const file='e2e.behaviors.json'
export function verifyRules(root,task) {
  if (!task.ruleDigest) return
  const target=path.join(root,file)
  const stat=fs.lstatSync(target)
  if (!stat.isFile() || stat.nlink!==1 || stat.size>65536 ||
      hash(fs.readFileSync(target,'utf8').replaceAll('\r\n','\n'))!==task.ruleDigest) {
    throw Error('开工时的业务规则已变化，请核对原始依据')
  }
}
export function bindPlans(root,task) {
  const pure=task.methods.filter(m=>m.sideEffects===false && task.files.includes(m.file))
  if (!pure.length || task.level<3) return
  let rules={},digest
  const target=path.join(root,file)
  if (fs.existsSync(target)) {
    const stat=fs.lstatSync(target)
    check(stat.isFile() && stat.nlink===1 && stat.size<=65536)
    const source=git(root,'show',task.commit+':./'+file)
    check(source.replaceAll('\r\n','\n')===fs.readFileSync(target,'utf8').replaceAll('\r\n','\n'))
    digest=hash(source.replaceAll('\r\n','\n'))
    rules=JSON.parse(source)
    check(rules && typeof rules==='object' && !Array.isArray(rules))
  }
  const plans=[]
  for (const c of task.checks) {
    if (task.protectedCases.includes(c.test) || task.existing.includes(c.test)) continue
    const range=requirementRange(c.behavior,pure.length===1?pure[0].id:undefined)
    if (Object.hasOwn(rules,c.test)) {
      let rule=rules[c.test]
      const sameAs=rule?.sameAs
      if (sameAs!==undefined) {
        check(typeof sameAs==='string' && sameAs!==c.test && Object.hasOwn(rules,sameAs) &&
          Object.keys(rule).every(k=>k==='method'||k==='sameAs') &&
          task.checks.some(x=>x.test===sameAs) && !task.protectedCases.includes(sameAs) && !task.existing.includes(sameAs))
        const base=rules[sameAs]
        check(base && base.sameAs===undefined && base.method!==rule.method &&
          [base.method,rule.method].every(id=>pure.some(m=>m.id===id)))
        rule={...base,method:rule.method}
      }
      check(rule && typeof rule==='object' && Object.keys(rule).every(k=>['method','domains','expect','anchors','perCallUs','relations'].includes(k)))
      if (!pure.some(m=>m.id===rule.method)) continue
      check(Array.isArray(rule.domains) && rule.domains.length>=1 && rule.domains.length<=3)
      for (const d of rule.domains) {
        check(Array.isArray(d) && d.length===2 && ((d[0]===false && d[1]===true) ||
          (d.every(Number.isSafeInteger) && d[1]>=d[0] && d[1]-d[0]<1000000000)))
      }
      check(rule.perCallUs===undefined || (Number.isSafeInteger(rule.perCallUs) && rule.perCallUs>0))
      const {examples,size}=combinations(rule)
      if (range) {
        // 两套依据无法完整比较时不选择任何一方。
        check(size<=64 && rule.domains.length===1 && rule.domains[0][0]===range.args[0] && rule.domains[0][1]===range.max &&
          examples.every(([[x],y])=>isDeepStrictEqual(y,range.bands.findLast(([lo])=>lo<=x)[1])))
      }
      task.rules ??= Object.create(null)
      task.rules[c.test]=rule
      plans.push({test:c.test,method:rule.method,strategy:'property',maxInputs:size<=4096?size:rule.perCallUs?1024:64,
        ...(sameAs!==undefined?{sameAs}:{})})
    } else if (range && pure.length===1 && task.checks.length===1) {
      plans.push({test:c.test,method:pure[0].id,strategy:'range'})
    }
  }
  if (plans.length) task.testPlan=plans
  if (task.rules) task.ruleDigest=digest
}

export function correctedSamples(rule,samples) {
  const changed=[]
  const fixed=samples.map(({args,expected:before},i)=>{
    const after=expected(rule,args)
    if (!isDeepStrictEqual(before,after)) changed.push(i)
    return {args,expected:after}
  })
  check(changed.length>0)
  return {fixed,changed}
}
