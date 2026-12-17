import {isDeepStrictEqual} from 'node:util'
import {checkExample} from './example-input.mjs'
import {refuse} from './task-guidance.mjs'

function invalid(message) {
  refuse('invalid-matrix',message,'review-example','task_backfill')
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
  return {planned,passed:executed.reduce((n,a)=>n+a.behavior.count,0),conditions,unchecked,runId}
}
