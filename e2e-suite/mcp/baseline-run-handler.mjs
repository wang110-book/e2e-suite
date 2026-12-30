import { Worker } from 'node:worker_threads'
import { runGate } from '../lib/gate-core.mjs'
import { reset } from '../lib/gate-state.mjs'
import { advanceBaseline, approveBaselineFiles } from '../lib/baseline-advance.mjs'
import { ensureAutoBaseline, prepareBaselineFromHead, readAutoBaselineState } from '../lib/auto-baseline.mjs'
import { shouldAutoDeliverBrief } from '../lib/qa-assistant.mjs'
import { settingsFor, listRuns, runDetail } from '../lib/project-store.mjs'
import { compactRun } from '../lib/compact.mjs'

export const background = new Map()
const bgWorkers = new Set()
export function resume(root, session, id) {
  const last = listRuns(root, { limit: 1 }).items[0]
  if (!last || last.id !== id || last.module !== '.' || !last.pending || last.trigger === 'background' ||
      !/(?:-timeout|^retry-pending)$/.test(last.reason)) throw Error('只能复验最近超时或待复验的项目根目录运行')
  if (background.get(root)?.active) return background.get(root)
  const bgBudgetMs = Math.max(600_000, settingsFor(root, session).values.foregroundBudgetMs || 0)
  const job = { active: true, kind: 'background', parentRunId: id, startedAt: new Date().toISOString(), budgetMs: bgBudgetMs }
  const worker = new Worker(new URL('../lib/background.mjs', import.meta.url), {
    workerData: { root, session, id }, execArgv: [] })
  bgWorkers.add(worker)
  background.set(root, job)
  worker.once('message', result => {
    if (!result.runId) job.error = '后台验证未能生成记录：' + result.reason
  })
  worker.once('error', error => { job.error = error.message })
  worker.once('exit', code => {
    bgWorkers.delete(worker)
    job.active = false
    if (code && !job.error) job.error = '后台验证中断'
    if (!job.error) background.delete(root)
  })
  return job
}
export function clearBackgroundError(root) {
  const job = background.get(root)
  if (job && !job.active) background.delete(root)
}
export function terminateBackground() {
  for (const w of bgWorkers) {
    try { w.terminate() } catch {}
  }
  bgWorkers.clear()
}

export function handleProjectReset(root, project, refreshPage) {
  clearBackgroundError(root)
  const removed = reset(root).removed
  let page
  try { page = refreshPage() } catch { /* keep reset result even if refresh fails */ }
  return { project, removed, ...(page ? { page } : {}) }
}

export function handleBaselinePrepare(root, session, args) {
      if (Array.isArray(args.files) && args.files.length > 0) {
        return approveBaselineFiles(root, {
          session,
          files: args.files,
          reason: args.reason,
          budgetMs: settingsFor(root, session).values.foregroundBudgetMs,
        })
      }
      if (args.advance === true) {
        return advanceBaseline(root, {
          session,
          requirement: args.requirement,
          reason: args.reason,
          budgetMs: settingsFor(root, session).values.foregroundBudgetMs,
        })
      }
      if (args.background === true) {
        const res = ensureAutoBaseline(root, { session, requirement: args.requirement, force: true })
        const ab = readAutoBaselineState(root)
        return {
          decision: 'pass',
          reason: res.status === 'ready' ? 'already-prepared' : res.triggered || res.status === 'running' ? 'auto-baseline-started' : res.reason || res.status,
          autoBaseline: ab,
          messages: [
            res.status === 'ready' ? '已有保护基线，未覆盖。'
              : res.triggered || res.status === 'running' ? '已启动后台基于干净 HEAD 建立保护基线。'
              : '未能启动自动基线：' + (res.reason || res.status),
          ],
        }
      }
      if (args.fromHead === true) {
        return prepareBaselineFromHead(root, {
          session,
          requirement: args.requirement,
          trigger: 'prepare',
          budgetMs: settingsFor(root, session).values.foregroundBudgetMs,
        })
      }
      return runGate(root, { prepare: true, session, requirement: args.requirement })
}

export function handleProjectRun(root, session, args, { compact, refreshPage }) {
      if (args.feedbackOnly !== undefined && typeof args.feedbackOnly !== 'boolean') throw Error('feedbackOnly 必须是布尔值')
      if (args.delivery !== undefined && typeof args.delivery !== 'boolean') throw Error('delivery 必须是布尔值')
      if (args.delivery && args.feedbackOnly) throw Error('交付与局部反馈不能同时请求')
      const result = runGate(root, { force:true, full:!args.feedbackOnly && !args.delivery, feedbackOnly:args.feedbackOnly, delivery:args.delivery, session })
      if (result.runId) clearBackgroundError(root)
      // 非阻塞确定性盲区与目标偏离评估，绝不改判 result.decision。
      let blindSpotBrief = null
      try {
        if (result.runId && !args.feedbackOnly) blindSpotBrief = shouldAutoDeliverBrief(root, { ...runDetail(root,result.runId), explicitDelivery: args.delivery === true })
      } catch { /* 辅助模块异常不阻断主流程 */ }
      if (args.view === 'panel') {
        // A failed refresh must never cause the UI to repeat a completed run.
        try { return { ...result, ...(blindSpotBrief ? { blindSpotBrief } : {}), page:refreshPage() } }
        catch { return { ...result, ...(blindSpotBrief ? { blindSpotBrief } : {}) } }
      }
      const out = compact ? compactRun(result) : result
      return blindSpotBrief ? { ...out, blindSpotBrief: { digest: blindSpotBrief.digest, oneShotPrompt: blindSpotBrief.oneShotPrompt, count: blindSpotBrief.items.length } } : out
}
