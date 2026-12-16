import { settingsFor, projectIdentity } from './project-store.mjs'
import { callTask, recentTask } from './tasks.mjs'
import { trackTask } from './task-flow.mjs'
import { git } from './task-assets.mjs'

// 同一模块、同一提交、同一会话的显式任务优先。收工只允许复验，不替用户修复。
export function finishManaged(root, workspace, session) {
  if (!session || projectIdentity(root) !== projectIdentity(workspace)) return
  const config = settingsFor(root,session)
  if (config.values.deliveryMode !== 'adaptive' || !config.capabilities.automatic) return
  const task = recentTask(root,session)
  if (!task?.managed || git(root,'rev-parse','--verify','HEAD').trim() !== task.commit) return
  const ref = {id:task.id,revision:task.revision}
  try {
    const result = trackTask({root},session,'task_verify',ref,()=>callTask(root,session,'task_verify',ref))
    const entry = result.history.at(-1)
    const ok = result.state === 'verified'
    const decision = ok ? 'pass' : entry?.decision === 'block' && result.state !== 'completed-with-history'
      ? 'block' : 'unevaluated'
    return { decision, reason:result.reason, runId:entry?.runId,
      messages:['任务 '+result.title+' · '+result.state+' · '+result.reason+' · '+(entry?.runId || '未取得运行记录')] }
  } catch (e) {
    return {decision:e.details?.code === 'protected-file-changed'?'block':'unevaluated',
      reason:e.details?.code || 'task-verification-unavailable',messages:[e.message]}
  }
}
