import { settingsFor } from './project-store.mjs'
import { projectIdentity } from './store-primitives.mjs'
import { callTask, recentTask, resumable } from './tasks.mjs'
import { trackTask } from './task-flow.mjs'
import { hash } from './fs-utils.mjs'
import { runGate } from './gate-core.mjs'

// 同一模块、同一提交、同一会话的显式任务优先。收工只允许复验，不替用户修复。
export function finishManaged(root, workspace, session, eventId) {
  if (!session || projectIdentity(root) !== projectIdentity(workspace)) return
  const config = settingsFor(root,session)
  if (!config.capabilities.automatic) return
  const {matches,head}=resumable(root,session,true)
  const isSmart = config.values.gateMode === 'smart'
  if (matches.length && (!isSmart || !matches.some(t=>t.managed))) {
    // Keep the ordinary run and its failures. Standard Stop never writes task assets.
    const check=runGate(root,{workspace,session})
    const ambiguous=matches.length>1
    const action=ambiguous ? 'task_get' : 'task_verify'
    const reason=ambiguous?'ambiguous-task':'task-awaiting-verification'
    const hint=ambiguous?'有多个未完成任务，请用 task_get 选择任务。':
      '指定测试尚未完成验证，请执行 task_verify。任务 '+matches[0].id+'（'+matches[0].reason+'）'
    if (check.decision!=='pass') return {...check,messages:[...(check.messages||[]),hint]}
    return {...check,decision:'unevaluated',reason,gateReason:check.reason,pending:true,
      nextAction:{action,ids:matches.map(t=>t.id)},messages:check.reason==='green'?
        ['常规测试通过。'+hint]:[...(check.messages||[]),hint]}
  }
  if (!isSmart) return
  if (matches.length>1) {
    // 不能替用户选择任务，也不能因歧义漏掉现有项目的回归。
    const check=runGate(root,{workspace,session,force:true,full:true})
    if (check.decision==='block') return check
    return {decision:'unevaluated',reason:'ambiguous-task',runId:check.runId,
      messages:[...(check.messages||[]),'当前提交存在多个未完成任务，请按任务 id 选择并完整复验。']}
  }
  const task=matches[0] ?? recentTask(root,session)
  if (!task?.managed || head!==task.commit) return
  const ref = {id:task.id,revision:task.revision}
  try {
    const last = task.history.at(-1)
    const stopKey = typeof eventId === 'string' && eventId.trim() && eventId.length<=200
      ? hash(JSON.stringify([session,eventId,config.revision,task.id])) : undefined
    // 仅宿主重复投递同一事件时确认旧收据。无事件标识、代码变化或任何歧义均重新验证。
    if (stopKey && last?.stopKey === stopKey && last.stopRevision === task.revision && task.state === 'verified') {
      const current = callTask(root,session,'task_get',{id:task.id,view:'compact'})
      if (current.state === 'verified' && current.guidance?.changedFiles?.length === 0) {
        return {decision:'unevaluated',reason:'duplicate-stop',runId:last.runId,duplicate:true,
          messages:['重复收工事件，未发起新验收。原运行 '+last.runId]}
      }
    }
    const result = trackTask({root},session,'task_verify',ref,()=>callTask(root,session,'task_verify',ref,stopKey))
    const entry = result.history.at(-1)
    const ok = result.state === 'verified'
    const decision = ok ? 'pass' : (entry?.decision === 'block' && result.state !== 'completed-with-history') || result.reason === 'boundary-review'
      ? 'block' : 'unevaluated'
    const handoff = result.state==='repairable' ? '请在工作区修复后调用 task_verify 复验' : result.reason==='missing-evidence' ? '补齐未覆盖用例' :
      result.reason==='historical-dependency' ? '请核对历史失败与本次调用关系：'+result.assessment.dependencies.slice(0,3).join('、') :
      result.reason==='boundary-review' ? '已有方法改动涉及未覆盖边界，请核对是否为误改或补充独立边界测试' :
      result.reason==='expectation-conflict' ? '核对业务预期，保留历史证据' : null
    return { decision, reason:result.reason, runId:entry?.runId,
      messages:['任务 '+result.title+' · '+result.state+' · '+result.reason+' · '+(entry?.runId || '未取得运行记录')+(handoff?' · '+handoff:'')] }
  } catch (e) {
    if (e.details?.code==='task-entry-changed') {
      // Re-evaluate the current entry, without treating any previous green run as this task's result.
      return runGate(root,{workspace,session,force:true,full:true,entryChanged:true})
    }
    return {decision:e.details?.code === 'protected-file-changed'?'block':'unevaluated',
      reason:e.details?.code || 'task-verification-unavailable',messages:[e.message]}
  }
}
