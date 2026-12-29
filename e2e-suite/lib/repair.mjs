import {hash} from './task-assets.mjs'
import {refuse} from './task-guidance.mjs'

// 只比较有证据的结果。缺失、超时或工作区不一致时不能推断失败已消失。
export function progress(previous, related, valid, missing) {
  if (!previous) return
  if (!valid || missing.length) return {status:'incomplete'}
  const old = new Set(previous), now = new Set(related)
  const cleared = previous.filter(n=>!now.has(n))
  const introduced = related.filter(n=>!old.has(n))
  const status = introduced.length ? 'new-failures' : cleared.length ? 'improved' : 'unchanged'
  return {status,cleared,introduced}
}

function take(target,key,list,limit=5) {
  if (!list?.length) return
  target[key]=list.slice(0,limit)
  if (list.length>limit) (target.truncated ??= {})[key]=list.length
}

// 只分类证据，不把一次失败归因于某段实现，不授予额外写权限。
export function failureKind(task,last) {
  if (last.conflicts?.length) return 'expectation-conflict'
  if (/timeout|spawn|unavailable|runner-error|interrupted/.test(last.reason)) return 'execution'
  if (last.changedAssertions?.length) return 'assertion-change'
  if (last.missing.length) return 'missing-evidence'
  if (last.regressions.length) return 'regression'
  if (last.related.some(test=>task.added.some(a=>a.test===test && !a.passedRun))) return 'check-expectation'
  if (last.related.length) return 'requirement'
  if (last.assessment?.unexpected?.length) return 'unexpected'
  if (last.assessment?.boundaryGaps?.some(g=>g.severity==='blocking')) return 'boundary-gap'
  if (last.assessment?.historical?.length) return 'history'
}

// 失败列表来自完整运行；静态文件位置和方法描述只帮助定位，不提供写权限。
export function repairBrief(task, binding, config, assets, guidance) {
  const last=task.history.at(-1)
  const limit=config ? Math.min(task.limit,config.limit) : null
  const budget={used:task.used,limit,remaining:config ? Math.max(0,limit-task.used) : null,stalled:task.stalled}
  const result={binding,id:task.id,revision:task.revision,title:task.title,state:task.state,
    reason:task.reason,runId:last?.runId,budget,protectedCount:task.protectedCases.length}
  if (task.readOnly) result.readOnly=true
  if (task.expectationBasis) result.expectationBasis=task.expectationBasis
  if (task.resumedTest) result.resumedTest=task.resumedTest.file
  if (task.pendingTest) result.resume={file:task.pendingTest.file,action:'verify-without-matrix'}
  const changed=guidance?.changedFiles
  if (task.behavior && !changed?.length && config && assets) result.behavior=task.behavior
  if (!config || !assets || changed?.length || task.pendingEdit || task.pendingCorrection || task.pendingTest) {
    result.recordedState=task.state
    result.state='pending'
    result.reason=!config ? guidance?.reason || 'snapshot-unavailable' : changed?.length ? 'snapshot-changed' : 'verification-required'
    result.next=!config?'review':guidance?.diagnostic?.issue==='unregistered-test-file'?'fix-test-file':'task_verify'
    result.recovery=guidance?.recovery
    if (guidance?.diagnostic) {
      result.diagnostic=guidance.diagnostic
      result.hint=guidance.diagnostic.detail
    }
    if (task.pendingEdit?.edits && assets) result.interrupted=patchResults(task.pendingEdit,assets.hashes)
    take(result,'changedFiles',changed)
    return result
  }
  if (task.reason==='characterization-required' || task.bootstrap?.status==='unprotected') {
    return {...result,next:'review-baseline',hint:'当前项目缺少修改前测试基线，请先在原实现上补充独立测试并准备基线。'}
  }
  if (!last || task.reason==='awaiting-verification' || task.reason==='correction-not-applied') {
    take(result,'files',task.files)
    take(result,'checks',task.checks)
    if (task.committedRegressions?.length) {
      take(result,'committedRegressions',task.committedRegressions)
      result.hint = `当前提交已有 ${task.committedRegressions.length} 项提交前历史失败（已隔离且保留原基线），其余 ${task.protectedCases.length} 项绿灯用例继续受保护；请专注完成本任务，勿盲目修改无关代码。`
    }
    if (result.checks?.some(c=>c.behavior===result.title)) delete result.title
    return {...result,next:'task_verify'}
  }
  const kind=failureKind(task,last)
  if (kind) result.failureKind=kind
  if (task.coverageSource && task.added.length) result.coverageSource=task.coverageSource
  const a=task.assessment
  if (a) {
    result.assessment={...(a.basis?{basis:a.basis}:{}),requirements:a.requirements,protection:a.protection,health:a.health}
    if (a.examples) result.assessment.examples=a.examples
    take(result,'issues',a.issues)
    for (const key of ['regressions','historical','unexpected','committedRegressions','dependencies','boundaryGaps','recovered','recurring']) take(result,key,a[key])
  }
  if (['verified','completed-with-history'].includes(task.state)) {
    if (task.state==='verified') {
      delete result.title
      if (a?.basis==='tests') result.hint='仅指定测试通过，业务预期未独立复核。'
    }
    else result.hint = '本任务验收通过且无新增回归，但提交前已有未修复历史失败（未掩盖，health=failed）；请停止本任务重试并向用户报告历史失败。'
    if (a?.boundaryGaps?.length) result.boundaryHint = '存在未覆盖边界（见 boundaryGaps），建议按独立业务预期补充边界测试，勿依据当前实现猜测预期值。'
    result.next=task.state==='verified'?'done':'report-history'
  } else {
    take(result,'files',task.files)
    take(result,'missing',last.missing)
    take(result,'conflicts',last.conflicts)
    take(result,'changedAssertions',last.changedAssertions)
    take(result,'outside',last.changes?.outside)
    const blocked=task.stalled>=2
    const canFix=last.related.length && task.files.length && !blocked
    result.next=canFix?'fix-in-workspace':last.missing.length?'check-evidence':blocked?'review':'review'
    if (task.reason==='historical-dependency') {
      result.next='review-dependency'
      result.hint='当前方法可能依赖仍失败的历史用例。请核对调用关系和失败输入，在工作区补充独立边界用例后调用 task_verify 复验。'
    } else if (task.reason==='boundary-review') {
      result.next='review-boundary'
      result.hint='已有方法改动涉及未覆盖边界，暂未签发 verified。请确认是否为误改，或按独立业务预期在工作区新增独立测试后调用 task_verify 复验。'
    } else if (a?.issues?.length) {
      result.next='check-evidence'
      result.hint='核对指定用例的实际调用与有效断言，按需求独立验证后复验。'
    } else if (last.conflicts?.length) {
      result.next='review-expectation'
      result.hint='开工预期与实现或测试冲突。请核对输入单位和原始样例，未采纳为已验证历史。'
    } else if (canFix) {
      result.hint='测试插件对项目仓库只读，请在当前工作区修复实现文件后调用 task_verify 复验。'
    } else if (blocked) {
      result.hint='同一失败已连续两次无改善，请先重新分析根因再继续修改。'
    }
    const focus=[...new Set([...last.regressions,...last.related,...last.missing,...(last.conflicts||[]),...(a?.issues||[]).map(i=>i.test)])]
    // Limit diagnostic values to scalar numbers/booleans. Do not send arbitrary business strings.
    const numeric=v=>typeof v==='number'||typeof v==='boolean'||(typeof v==='string' && /^-?\d{1,16}(?:\.\d{1,16})?$/.test(v))
    const samples=(last.faultEvidence||[]).filter(f=>f.args.length<=6 && f.args.every(numeric)).slice(0,3)
    if (samples.length) result.reproduce=samples.map(f=>({test:f.test,method:f.method,args:f.args,
      ...(numeric(f.expected)?{expected:f.expected}:{}),...(numeric(f.actual)?{actual:f.actual}:{})}))
    const tests=assets.tests
    result.focus=focus.slice(0,5).map(test=>{
      const c=task.checks.find(c=>c.test===test)
      const item={test,behavior:c?.behavior}
      const generated=task.added.find(entry=>entry.test===test)
      if (generated) item.generated={file:generated.file,passedRun:generated.passedRun}
      take(item,'testFiles',tests.filter(t=>t.names.includes(test)).map(t=>t.file),2)
      return item
    })
    if (focus.length>5) (result.truncated ??= {}).focus=focus.length
    if (result.focus.some(f=>f.behavior===result.title)) delete result.title
    if (canFix && task.methods.length > 1 && !task.testPlan?.some(p => p.sameAs)) {
      result.testHint = '多方法协同修复须用独立预期逐入口校验零值、边界与关键临界点，避免仅比较两端返回值相等。'
    }
    if (last.related.length && last.failureExcerpt?.length) result.failureExcerpt = last.failureExcerpt.slice(0, 4)
    if (last.related.length && last.changes?.implementation?.length) take(result, 'touchedImpl', last.changes.implementation, 5)
    if (task.stalled) {
      const prior=task.history.findLast(h=>h.edit || h.changes?.charged)
      if (prior) result.lastAttempt={runId:prior.runId,file:prior.edit?.file,
        files:prior.edit?.edits?.map(e=>e.file),reason:prior.edit?.reason}
    }
  }
  if (last.edit?.includedTests) result.includedTests=last.edit.includedTests.map(t=>t.file)
  if (last.changes?.patches) result.patches=last.changes.patches
  if (last.changes?.charged) result.externalRepair=true
  if (last.progress) {
    result.progress={status:last.progress.status}
    take(result.progress,'cleared',last.progress.cleared)
    take(result.progress,'introduced',last.progress.introduced)
  }
  return result
}

export function patchResults(edit, hashes) {
  return edit.edits.map(({file,before,after})=>({file,
    status:hashes[file]===after?'applied':hashes[file]===before?'unchanged':'modified'}))
}
