import fs from 'node:fs'
import path from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {git,hash} from './task-assets.mjs'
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

// 小整数域逐点覆盖；大域取端点、同值、相邻值及可复现的内部组合。
export function combinations(rule,limit=64,sampleLimit=64) {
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
    seen.add(key)
    examples.push([args,expected(rule,args)])
  }
  // 先保留显式历史输入。预期只能来自已绑定公式。
  for (const row of anchors) add(row)
  if (size<=limit) {
    for (let n=0;n<size;n++) {
      let k=n
      add(dims.map(d=>{const j=k%width(d); k=Math.floor(k/width(d)); return at(d,j)}))
    }
  } else {
    const point=(d,f)=>at(d,Math.floor((width(d)-1)*f))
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
    function visit(term) {
      if (!Array.isArray(term) || divisors.size>=4) return
      if (term[0]==='floorDiv' && Number.isSafeInteger(term[2]) && term[2]>0) divisors.add(term[2])
      for (const arg of term.slice(1)) visit(arg)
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
    // 先覆盖常用的小值和成对组合，再在每个维度分层抽样。只计算预期，不调用业务方法。
    if (cap>64) {
      for (let i=0;i<dims.length;i++) for (let j=i+1;j<dims.length;j++) {
        for (let a=0;a<Math.min(16,width(dims[i]));a++) for (let b=0;b<Math.min(16,width(dims[j]));b++) {
          add(dims.map((d,k)=>at(d,k===i?a:k===j?b:0)))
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
  return {examples,size}
}

export function samplingPlan(budgetMs,asynchronous,perCallUs) {
  // 每个方法最多使用前台预算的十分之一。未知成本保留原有保守策略。
  if (asynchronous || budgetMs<3000) return {limit:64,sampleLimit:64,reason:'limited'}
  const limit=perCallUs ? Math.max(64,Math.min(4096,Math.floor(100*budgetMs/perCallUs))) : 4096
  const cap=perCallUs ? Math.min(1024,limit) : 64
  return {limit,sampleLimit:cap,reason:perCallUs?'cost':'default'}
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
    const range=requirementRange(c.behavior)
    if (Object.hasOwn(rules,c.test)) {
      const rule=rules[c.test]
      check(rule && typeof rule==='object' && Object.keys(rule).every(k=>['method','domains','expect','anchors','perCallUs'].includes(k)))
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
      plans.push({test:c.test,method:rule.method,strategy:'property',maxInputs:size<=4096?size:rule.perCallUs?1024:64})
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
