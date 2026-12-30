// 只裁剪返回副本，验收始终使用完整的任务、运行与冻结清单。
import { hash } from './task-assets.mjs'

const take = (obj, keys) => Object.fromEntries(keys.filter(k => obj?.[k] !== undefined).map(k => [k,obj[k]]))
function bounded(obj, keys, max = 10) {
  const result = {...obj}
  for (const key of keys) {
    const list = obj?.[key]
    if (!Array.isArray(list) || list.length <= max) continue
    result[key] = list.slice(0,max)
    result.truncated = {...result.truncated, [key]:list.length}
  }
  return result
}

export function conditional(value, args, scope) {
  const etag = hash(JSON.stringify([scope,value])).slice(0,32)
  if (args.ifNoneMatch !== etag) return {...value,etag}
  return {unchanged:true,etag, ...take(value,['project','id','revision'])}
}

const methodFields = ['id','inputs','purpose','output','sideEffects','cleanup','cleanupStatus','planned','status','verifiedRun','callers']
function methodView(m) {
  return bounded(take(m,methodFields),['callers'],4)
}

function hintView(hints) {
  if (!hints) return
  const g = bounded(hints,['protectedFiles','methodIds','eligibleChecks','recommendations','changedFiles','boundaryTargets'])
  if (g.truncated?.protectedFiles) g.notice = '冻结清单已截断。仅新增独立测试文件，完整清单用 task_get view=full。'
  return g
}

export function assetPage(assets, lookup, match, args, hints) {
  const { offset = 0, limit = 10 } = args
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw Error('资产分页参数无效，offset 从 0 开始，limit 为 1 至 100')
  }
  // 大文件按用例计数，空文件仍保留一个位置，避免漏掉动态测试文件。
  const tests = [], methods = []
  let testCount = 0, methodCount = 0
  for (const t of assets.tests) {
    const fileMatches = match(t.file)
    let item
    for (const name of t.names.length ? t.names : [null]) {
      if (!fileMatches && !(name && match(name))) continue
      const index = testCount++
      if (index < offset || index >= offset + limit) continue
      if (!item) { item = {file:t.file,names:[]}; tests.push(item) }
      if (name !== null) item.names.push(name)
    }
  }
  for (const m of assets.methods) {
    const detail = args.query?.trim() ? lookup(m) : m
    if (!match(detail)) continue
    const index = methodCount++
    if (index >= offset && index < offset + limit) {
      const value = detail === m ? lookup(m) : detail
      methods.push(args.view === 'full' ? value : methodView(value))
    }
  }
  const next = offset + limit < Math.max(testCount,methodCount) ? offset + limit : null
  const info = args.view === 'full' ? hints : hints.guidance
    ? {...hints,guidance:hintView(hints.guidance)} : bounded(hints,['testFiles'])
  return {...info,tests,methods,page:{offset,limit,testCount,methodCount,next}}
}

export function relatedAssets(task, assets) {
  const scope = new Set(task.files)
  const ids = new Set(task.methods.map(m => m.id))
  const relevant = assets.methods.filter(m => scope.has(m.file) || ids.has(m.id))
  const callers = new Set(relevant.flatMap(m => m.callers))
  const checks = new Set(task.checks.map(c => c.test))
  const tests = assets.tests.filter(t => callers.has(t.file) || t.names.some(n => checks.has(n)))
  return {
    methods:relevant.slice(0,6).map(m => m.id),
    tests:tests.slice(0,4).map(t => bounded(t,['names'],3)),
    more:relevant.length > 6 || tests.length > 4
  }
}

const taskFields = ['readOnly','expectationBasis','id','revision','state','reason','used','limit','effectiveLimit','stalled','managed']
function assessment(a) {
  if (a) return bounded(a,['issues','regressions','historical','unexpected','committedRegressions','dependencies','boundaryGaps','recovered','recurring'])
}

export function compactTask(name, task) {
  if (task.duplicate || task.next==='select-task' || task.next==='no-open-task') return task
  const result = take(task,taskFields)
  if (task.behavior) result.behavior=task.behavior
  if (task.expectationReview) result.expectationReview=task.expectationReview
  if (task.coverageSource && task.added.length) result.coverageSource=task.coverageSource
  if (task.faultProtection) result.faultProtection=task.faultProtection
  if (task.resumedTest) result.resumedTest=task.resumedTest.file
  if (name === 'task_start' && task.committedRegressions?.length) {
    result.committedRegressions = task.committedRegressions.slice(0, 5)
    result.hint = `当前提交已有 ${task.committedRegressions.length} 项提交前历史失败（已隔离且保留原基线），其余 ${task.protectedCases.length} 项绿灯用例继续受保护；请专注完成本任务，勿盲目修改无关代码。`
  }
  if (task.testPlan && name!=='task_verify') {
    result.testPlan=task.testPlan.slice(0,5)
  }
  const last = task.history.at(-1)
  const success = task.state === 'verified' && name === 'task_verify'
  if (task.reason !== 'awaiting-verification') result.assessment = assessment(task.assessment)
  result.protectedCount = task.protectedCases.length
  if (last) {
    const item = take(last,['runId','decision','reason','total','skipped','budget','correction','sameSourceAs','repeatFailure'])
    if (last.progress) item.progress = bounded(last.progress,['cleared','introduced'],5)
    if (last.changes) item.changes = success && !last.changes.outside?.length
      ? {kind:last.changes.kind,charged:last.changes.charged}
      : bounded(last.changes,['implementation','outside','testFiles'])
    if (!success) Object.assign(item,bounded(take(last,['related','unrelated','missing','regressions']),
      ['related','unrelated','missing','regressions']))
    result.history = [item]
    result.historyCount = task.history.length
    result.runId = last.runId
  }
  if (success) {
    result.next = 'done'
    if (task.assessment?.basis==='tests') result.hint='仅指定测试通过，业务预期未独立复核。'
    if (task.assessment?.boundaryGaps?.length) {
      result.hint = '存在未覆盖边界（见 assessment.boundaryGaps），建议在工作区按独立业务预期补充边界测试后复验。'
    }
    return result
  }
  if (task.reason==='check-evidence') {
    result.next='check-evidence'
    result.hint='请在指定用例中实际调用目标并按独立预期断言，再执行 task_verify。'
  }
  if (last?.repeatFailure && name === 'task_verify') {
    result.repeatFailure = last.repeatFailure
    result.next = 'review'
    return result
  }
  Object.assign(result,take(task,['title','level','beforeRun','commit','runner','preview','relatedAssets','pendingCorrection']))
  if (task.bootstrap) {
    result.bootstrap = take(task.bootstrap,['status','runId'])
    if (task.bootstrap.runs?.length) result.bootstrap.lastAttempt = task.bootstrap.runs.at(-1)
  }
  result.guidance = hintView(task.guidance)
  if (task.existing.length) result.existing = task.existing
  if (task.added.length) result.added = task.added.map(a => take(a,['test','file','method','digest','passedRun','behavior']))
  result.files = task.files
  result.checks = task.checks.map(c=>take(c,['test','status']))
  result.methods = task.methods.map(m=>take(m,['id','status','cleanup','cleanupStatus','sideEffects']))
  return bounded(result,['files','checks','methods','added','existing'])
}

export function compactOverview(page) {
  const {project,revision,runner,capabilities,protection,task,lastRun,background} = page
  return {project,revision,runner,capabilities,protection:protection && take(protection,['id','total','failing','skipped']),
    task:task && {...take(task,[...taskFields,'title','commit']),recorded:true,
      assessment:task.reason === 'awaiting-verification' ? undefined : assessment(task.assessment)},
    lastRun:lastRun && take(lastRun,['id','decision','reason','testResult','pending','module']),
    background,message:page.message || undefined}
}

function compactHygiene(list) {
  if (!Array.isArray(list) || !list.length) return undefined
  return list.slice(0, 5).map(w => take(w, ['code', 'file', 'msg']))
}

function compactCoupling(cm) {
  if (!cm || typeof cm !== 'object') return undefined
  const highFanIn = (cm.testFanIn || []).filter(x => x?.high).slice(0, 5)
  const highBlast = (cm.sourceBlast || []).filter(x => x?.high).slice(0, 5)
  if (!highFanIn.length && !highBlast.length) return undefined
  return {
    ...(highFanIn.length ? { testFanIn: highFanIn } : {}),
    ...(highBlast.length ? { sourceBlast: highBlast } : {}),
  }
}

export function compactRun(run) {
  if (run.decision !== 'pass' || run.testResult !== 'passed' || run.pending) return run
  const hygieneWarnings = compactHygiene(run.hygieneWarnings)
  const redundancyWarnings = compactHygiene(run.redundancyWarnings)
  const couplingMetrics = compactCoupling(run.couplingMetrics)
  return {...take(run,['runId','runner','decision','reason','scope','testResult','durationMs']),
    ...(run.schedule?.delivery ? {delivery:run.schedule.delivery} : {}),
    evidence:take(run.evidence,['total','skipped']),
    ...(hygieneWarnings ? { hygieneWarnings } : {}),
    ...(redundancyWarnings ? { redundancyWarnings } : {}),
    ...(couplingMetrics ? { couplingMetrics } : {})}
}
