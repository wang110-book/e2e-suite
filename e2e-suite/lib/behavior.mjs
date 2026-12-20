import {isDeepStrictEqual} from 'node:util'
import {checkExample} from './example-input.mjs'
import {refuse} from './task-guidance.mjs'

function invalid(message) {
  refuse('invalid-matrix',message,'review-example','task_backfill')
}

const UNSAFE_QUALIFIER = /优惠|折扣|会员|节假日|活动|例外|补贴|减免|discount|vip|member|holiday|promo|coupon|except|unless/i
const ZH_MIGRATION = /(?:新增|增加|补充|构建).*(?:回归)?测试/
const ZH_KEEP = /(?:(?:旧文件|旧测试|原有测试|原测试).*(?:保留|不变)|(?:保留|保持).*(?:旧文件|旧测试|原有测试|原测试|原有业务|原业务|旧业务|其他业务|已有入口|历史定价))/
const ZH_COVER = /(?:覆盖|验证).*(?:全部分段|全区间|全部区间|所有分段|所有区间|旧行为和全部新分段)/
const ZH_PRESERVE_FN = /^[\u4e00-\u9fff]{1,8}\s*[a-zA-Z_]\w*\s*定价(?:完全)?不变$/
const EN_MIGRATION = /^(?:add|create|update)\s+(?:new\s+)?regression\s+tests?$/i
const EN_KEEP = /^(?:keep|preserve)\s+(?:existing|old|legacy|other)\s+(?:tests?|files?|behavior|pricing|entries)$/i
const EN_COVER = /^cover\s+all\s+(?:ranges|tiers|bands|segments)$/i

const isNeutralClause = (c, allowCover = false) => {
  if (!c || UNSAFE_QUALIFIER.test(c)) return false
  return ZH_KEEP.test(c) || ZH_PRESERVE_FN.test(c) || EN_KEEP.test(c) ||
    (allowCover && (ZH_COVER.test(c) || EN_COVER.test(c)))
}

const isMigrationClause = c => !UNSAFE_QUALIFIER.test(c) && (ZH_MIGRATION.test(c) || EN_MIGRATION.test(c))

// 仅接受完整、连续、无歧义的单参数整数规则（支持中英文）。缺一段、单位不一致或含额外优惠条件时拒绝推断。
export function requirementRange(text,method) {
  if (typeof text!=='string'||text.length>1000) return
  const sentences=text.trim().replace(/[。.]$/,'').split(/(?:。|(?<!\.)\.(?!\.))\s*/).map(s=>s.trim())
  const clauses=s=>s.split(/[，,；;]/).map(v=>v.trim()).filter(Boolean)
  const intro=clauses(sentences[0]||'')
  if (intro.length && isMigrationClause(intro[0]) && intro.slice(1).every(v=>isNeutralClause(v))) sentences.shift()
  const [main,tail,...extra]=sentences
  if (!main || extra.length) return
  if (tail!==undefined && !clauses(tail).every(v=>isNeutralClause(v,true))) return
  const rows=clauses(main)
  const zhRefactor=/^重构(?:[\u4e00-\u9fff]{0,6})?\s*([a-zA-Z_]\w*)\(\w+\)(?:\s*的(?:[\u4e00-\u9fff]{0,6})?实现)?$/.exec(rows[0])
  const enRefactor=/^refactor\s+([a-zA-Z_]\w*)\(\w+\)$/i.exec(rows[0])
  const refactor=zhRefactor || enRefactor
  const declaration=refactor ||
    /^(?:业务函数\s*|实现\s*|(?:在[\u4e00-\u9fff]{1,10}中)?(?:新增|增加)(?:[\u4e00-\u9fff]{1,6})?\s*)([a-zA-Z_]\w*)\(\w+\)(?:\s*表示[\u4e00-\u9fff]{0,10}(?:费|价格|金额))?$/.exec(rows[0]) ||
    /^(?:implement|add|function)\s+([a-zA-Z_]\w*)\(\w+\)$/i.exec(rows[0])
  if (declaration) {
    if (method && declaration[1]!==method.split('#').at(-1)) return
    rows.shift()
  }
  const zhDomain=/^(件数为|个数为|次数为|整分钟|分钟数为|整数重量|整数)\s*(-?\d+)\s*(?:到|至)\s*(-?\d+)(?:\s*的整数)?$/.exec(rows[0])
  const enDomain=/^(?:integer|int|for)\s+(-?\d+)\s*(?:to|\.\.)\s*(-?\d+)$/i.exec(rows[0])
  const domain=zhDomain || enDomain
  if (domain) {
    if (zhDomain && zhDomain[1].endsWith('为') && !rows[0].endsWith('的整数')) return
    rows.shift()
  } else if (declaration && !refactor) return
  if (!rows.length || rows.length>16) return
  let unit,output,max
  const bands=[]
  for (const row of rows) {
    const normalized=row.replace(/免费$/,'收0元').replace(/\bfree$/i,'=> 0')
    const zhMatch=/^(-?\d+)\s*(?:至|到|~|\.\.)\s*(-?\d+)\s*(件|克|分钟|个|次|%|公里|千米)?\s*(?:(?:收费|收取|收|返回|为|=>|=)\s*|(?<=\s)(?=\d+\s*(?:元|分)$))(-?\d+|true|false)\s*(元|分)?$/.exec(normalized)
    const enMatch=/^(-?\d+)\s*(?:to|~|\.\.)\s*(-?\d+)\s*(items?|units?|km|g|mins?|minutes?|%)?\s*(?:(?:charges?|costs?|returns?)\s+|(?:=>|->|=|:)\s*)(-?\d+|true|false)(?:\s*(usd|cents?|dollars?))?$/i.exec(normalized)
    const match=zhMatch || enMatch
    if (!match) return
    const [,a,b,u,y,o]=match
    const lo=Number(a), hi=Number(b)
    const yLower=y.toLowerCase()
    const value=yLower==='true'?true:yLower==='false'?false:Number(y)
    const normU=u?.toLowerCase()
    const normO=o?.toLowerCase()
    if (![lo,hi].every(Number.isSafeInteger) || lo>hi || typeof value==='number'&&!Number.isSafeInteger(value) ||
        normO && typeof value!=='number' || bands.length && (normU!==unit || normO!==output || lo!==max+1)) return
    bands.push([lo,value])
    unit=normU
    output=normO
    max=hi
  }
  if (domain) {
    const loBound=Number(zhDomain ? zhDomain[2] : enDomain[1])
    const hiBound=Number(zhDomain ? zhDomain[3] : enDomain[2])
    const units={'件数为':'件','个数为':'个','次数为':'次','整分钟':'分钟','分钟数为':'分钟','整数重量':'克'}
    if (bands[0][0]!==loBound || max!==hiBound ||
        zhDomain && unit && zhDomain[1]!=='整数' && units[zhDomain[1]]!==unit) return
  }
  return {args:[bands[0][0]],index:0,max,bands}
}

// 旧调用保持原抽样策略。自动策略只基于明确的规则、已知风险和运行预算。
export function planBehavior(input,check,context) {
  const m=input.matrix
  if (!m || !Object.hasOwn(m,'auto')) return expandBehavior(input)
  if (m.auto!==true || m.exhaustive!==undefined) invalid('auto 只能为 true，不能与 exhaustive 共用')
  const {auto,...matrix}=m
  const fromCheck=matrix.ranges===undefined && matrix.examples===undefined
  if (fromCheck) {
    const range=requirementRange(check.behavior,input.method)
    if (!range) invalid('请明确单参数连续整数分段，或提供 matrix.ranges、examples')
    matrix.ranges=[range]
  }
  const ranges=matrix.ranges
  const total=Array.isArray(ranges)?ranges.reduce((n,g)=>n+(g?.max-g?.bands?.[0]?.[0]+1),0):0
  const limit=context.async || context.budgetMs<3000 ? 0 : context.risky ? 12000 : 512
  matrix.exhaustive=!matrix.examples?.length && total>0 && total<=limit
  const result=expandBehavior({...input,matrix})
  result.summary.strategy=matrix.exhaustive?'all':ranges?.length?'sample':'examples'
  result.summary.source=fromCheck?'requirement':'matrix'
  return result
}

// 不读取被测代码。分段预期是需求给出的常量，每组只改变一个整数维度。
export function expandBehavior(input) {
  if (input.matrix===undefined) return null
  if (['args','expected','literalStrings','argTypes','expectedType'].some(k=>input[k]!==undefined)) {
    invalid('matrix 与单例参数不能混用')
  }
  const matrix=input.matrix
  if (!matrix || typeof matrix!=='object' || Array.isArray(matrix) ||
      Object.keys(matrix).some(k=>!['examples','ranges','exhaustive'].includes(k)) || Buffer.byteLength(JSON.stringify(matrix))>32768) {
    invalid('请提供不超过 32 KiB 的 examples 或 ranges')
  }
  const {examples=[],ranges=[],exhaustive=false}=matrix
  if (typeof exhaustive!=='boolean' || (input.previewOnly!==undefined && typeof input.previewOnly!=='boolean')) invalid('开关必须是布尔值')
  if (!Array.isArray(examples) || !Array.isArray(ranges) || ranges.length>8 || examples.length>64) {
    invalid('每组最多 8 个区间维度、64 个显式示例')
  }
  if (exhaustive && examples.length) invalid('全量模式只能使用分段规则')
  const samples=[], partitions=[], spans=[]
  let count=0
  let size=0
  function add(args,expected) {
    checkExample({args,expected})
    const prior=samples.find(s=>isDeepStrictEqual(s.args,args))
    if (prior) {
      if (!isDeepStrictEqual(prior.expected,expected)) invalid('相同输入存在冲突预期')
      return
    }
    size+=Buffer.byteLength(JSON.stringify([args,expected]))
    if (samples.length>=64 || size>49152) invalid('展开后超过 64 项或 48 KiB，请拆分验收条件')
    samples.push({args,expected})
  }
  for (const ex of examples) {
    if (!Array.isArray(ex) || ex.length!==2) invalid('每个示例应为 [参数数组,预期值]')
    add(...ex)
  }
  for (const group of ranges) {
    if (!group || Object.keys(group).some(k=>!['args','index','max','bands','points'].includes(k))) invalid('无效分段字段')
    const {args,index,max,bands,points=[]}=group
    if (!Array.isArray(args) || !Number.isInteger(index) || index<0 || index>=args.length ||
        !Number.isSafeInteger(max) || !Array.isArray(bands) || !bands.length || bands.length>16 ||
        !Array.isArray(points) || points.length>64) invalid('请核对参数位置、最大值和分段表')
    let prev
    for (const pair of bands) {
      if (!Array.isArray(pair) || pair.length!==2 || !Number.isSafeInteger(pair[0]) ||
          pair[0]>max || pair[0]<=prev) invalid('分段起点须为严格递增且不超过上界的安全整数')
      prev=pair[0]
    }
    const min=bands[0][0]
    if (args[index]!==min || !Number.isSafeInteger(max-min) ||
        points.some(x=>!Number.isSafeInteger(x)||x<min||x>max)) invalid('初始参数须等于首段起点，附加值不能越界')
    for (const span of spans) {
      const overlap=span.args.length===args.length && args.every((v,i)=>{
        if (i===index && i===span.index) return span.lo<=max && span.hi>=min
        if (i===index) return Number.isInteger(span.args[i]) && span.args[i]>=min && span.args[i]<=max
        if (i===span.index) return Number.isInteger(v) && v>=span.lo && v<=span.hi
        return isDeepStrictEqual(v,span.args[i])
      })
      if (overlap) invalid('分段规则存在重叠，请合并规则')
    }
    const values=new Set(points)
    for (let i=0;i<bands.length;i++) {
      const lo=bands[i][0],hi=i+1===bands.length?max:bands[i+1][0]-1
      const expected=bands[i][1]
      checkExample({args,expected})
      spans.push({args,index,lo,hi,expected})
      if (exhaustive) {
        count+=hi-lo+1
        if (count>12000) invalid('全量检查最多 12000 个输入')
        size+=Buffer.byteLength(JSON.stringify([args,expected]))
        if (size>49152) invalid('展开的分段数据超过 48 KiB')
        continue
      }
      for (const [row,want] of examples) {
        if (Number.isInteger(row[index]) && row[index]>=lo && row[index]<=hi &&
            isDeepStrictEqual(row,args.with(index,row[index]))) {
          if (!isDeepStrictEqual(want,expected)) invalid('示例与分段预期冲突')
          values.add(row[index])
        }
      }
      for (const v of [lo,lo+1,hi-1,hi,lo+Math.floor((hi-lo)/2)]) if (v>=lo && v<=hi) values.add(v)
    }
    if (exhaustive) {
      partitions.push({index,min,max,bands:bands.length,points:max-min+1,unsampled:0})
      continue
    }
    for (const value of [...values].sort((a,b)=>a-b)) {
      const row=args.slice()
      row[index]=value
      add(row,bands.findLast(([from])=>from<=value)[1])
    }
    partitions.push({index,min,max,bands:bands.length,points:values.size,unsampled:max-min-values.size+1})
  }
  if (exhaustive && spans.length) return {spans,summary:{count,partitions,explicit:0,exhaustive}}
  if (!samples.length) invalid('没有可验证的输入，不能从当前实现推导正确结果')
  return {samples,summary:{count:samples.length,partitions,explicit:examples.length}}
}

export function behaviorSummary(task) {
  const checks=task.added.filter(a=>a.behavior)
  if (!checks.length) return
  const runId=task.history.at(-1)?.runId
  const planned=checks.reduce((n,a)=>n+a.behavior.count,0)
  const executed=checks.filter(a=>a.behaviorRun===runId && runId)
  const conditions=checks.length
  const unchecked=task.checks.filter(c=>c.status!=='passed').length
  const gaps=checks.some(a=>a.behavior.remaining===null)?null:checks.reduce((n,a)=>n+(a.behavior.remaining??0)+a.behavior.partitions.reduce((sum,p)=>sum+p.unsampled,0),0)
  return {planned,gaps,passed:executed.reduce((n,a)=>n+a.behavior.count,0),conditions,unchecked,runId}
}
