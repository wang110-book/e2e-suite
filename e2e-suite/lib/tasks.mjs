import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { detect, runGate } from './gate-core.mjs'
import { capabilities, projectDir, protectionFor, publish, publishProtection, runDetail, sessionKey, settingsFor } from './project-store.mjs'
import { generateCase, renderGenerated, git, hash, isTest, ignoredFiles, inventory, localFile, readExample, renderCase, templateMethod } from './task-assets.mjs'
import { guidance, missingCheck, projectHints, refuse } from './task-guidance.mjs'
import { describeTestChange } from './frozen-delta.mjs'
import { assetPage, compactTask, conditional, relatedAssets } from './compact.mjs'
import { probeBehavior } from './behavior-probe.mjs'
import { bindPlans, samplingPlan, combinations, historyInputs, mergeHistory, correctedSamples, expected, verifyRules } from './behavior-plan.mjs'
import { candidateRunner, confirmDynamic } from './candidate.mjs'
import { planBehavior, behaviorSummary } from './behavior.mjs'
import { checkExample, decodedExample } from './example-input.mjs'
import { methodTargets, methodWasCalled } from './method-evidence.mjs'
import { measure } from './task-cost.mjs'
import { progress, repairBrief, repairRequest, selectTarget, patchResults } from './repair.mjs'
import { handoffStatus, handoffInventory, taskEntries, publicEntry } from './task-assets.mjs'
import {baselineAssertions} from './assertion-history.mjs'
import { rememberCoverage, matchingRun, stageCoverage } from './continuity.mjs'
import { diffInputsForMethod } from './diff-inputs.mjs'
import { extractFaultEvidence, recordFaultInputs, inheritedFaults } from './fault-history.mjs'

function required(text, max = 300) {
  if (typeof text !== 'string' || !text.trim() || text.length > max || /[\r\n\0]/.test(text)) throw Error('请填写有效的单行任务字段')
  return text.trim()
}

const dir = root => path.join(projectDir(root), 'tasks')
const version = n => String(n).padStart(8, '0') + '.json'
function readTask(root, id) {
  if (typeof id !== 'string' || !/^\d{13}-[0-9a-f-]{36}$/.test(id)) throw Error('无效任务 ID')
  const folder = path.join(dir(root), id)
  if (!fs.existsSync(folder)) throw Error('当前项目找不到该任务')
  const latest = fs.readdirSync(folder).filter(n => /^\d{8}\.json$/.test(n)).sort().pop()
  if (!latest) throw Error('当前项目找不到该任务')
  const task = JSON.parse(fs.readFileSync(path.join(folder, latest), 'utf8'))
  if (task.id !== id || version(task.revision) !== latest) throw Error('任务版本不一致')
  return task
}

const used = task => task.attempts + (task.externalAttempts || 0)
function report(task) {
  const { initial, frozen, snapshot, owner, pendingCorrection, writer, rules, originals, recoveredFiles, observedFaults, inheritedFaults: faultList, ...view } = task
  if (recoveredFiles?.length) view.recoveredCount=recoveredFiles.length
  if (faultList?.length) view.faultProtection={inherited:faultList.length}
  if (task.bootstrap) {
    const { source, ...summary } = task.bootstrap
    view.bootstrap = { ...summary, initialDigest: source.files }
  }
  if (!task.testPlan && task.autoBackfill!==false && !task.history.length && !task.added.length &&
      task.level>=3 && task.checks.length===1 && task.methods.length===1 &&
      task.methods[0].sideEffects===false && task.files.includes(task.methods[0].file) &&
      !task.protectedCases.includes(task.checks[0].test) && !task.existing.includes(task.checks[0].test)) {
    view.testPlan=[{test:task.checks[0].test,method:task.methods[0].id,strategy:'supply-matrix',tool:'task_verify'}]
  }
  const behavior=behaviorSummary(task)
  const last=task.history.at(-1)
  if (last?.related.length && !last.missing.length && !last.regressions.length && !last.unrelated.length) {
    const review=task.added.find(a=>!a.passedRun && originals?.[a.file] && last.related.includes(a.test))
    if (review && task.reason!=='awaiting-verification' && !last.conflicts?.length) {
      try {
        const {changed}=correctedSamples(rules[review.test],originals[review.file])
        view.expectationReview={file:review.file,changed:changed.length,fromPlan:true,tool:'task_correct_test'}
      } catch { /* 无可证明的预期差异，沿用正常诊断 */ }
    }
  }
  return { ...view, ...(behavior?{behavior}:{}), protectedFiles: Object.keys(frozen), used: used(task), externalAttempts: task.externalAttempts || 0,
    ...(pendingCorrection ? { pendingCorrection: pendingCorrection.change } : {}) }
}

export function recentTask(root, session) {
  const folder = dir(root)
  if (!fs.existsSync(folder)) return null
  for (const id of fs.readdirSync(folder).filter(i => /^\d{13}-[0-9a-f-]{36}$/.test(i)).sort().reverse()) {
    const task = readTask(root, id)
    if (task.owner === sessionKey(session)) return report(task)
  }
  return null
}

export function resumable(root,session) {
  if (!session) throw Error('无稳定会话标识，请显式提供任务 id')
  const folder=dir(root), matches=[]
  if (!fs.existsSync(folder)) return {matches}
  const status=handoffStatus(root)
  const head=status?.head ?? git(root,'rev-parse','--verify','HEAD').trim()
  const owner=sessionKey(session)
  for (const id of fs.readdirSync(folder).filter(i=>/^\d{13}-[0-9a-f-]{36}$/.test(i)).sort().reverse()) {
    const task=readTask(root,id)
    if (task.owner===owner && task.commit===head && !['verified','completed-with-history'].includes(task.state)) {
      matches.push(task)
      if (matches.length===6) break
    }
  }
  return {matches,head,status}
}

function save(root, task, assets, level = task.level) {
  task.revision++
  task.updated = new Date().toISOString()
  measure('saveMs', () => publish(path.join(dir(root), task.id), version(task.revision), task))
  const result = report(task)
  if (assets) result.guidance = suggest(root, task, assets, level)
  return result
}

// 只返回当前快照的建议，不存入任务。提示计算失败不能导致已完成的写入被重试。
function suggest(root, task, assets, level) {
  const reason = task.bootstrap?.status === 'unprotected' ? 'characterization-required'
    : task.pendingEdit || task.pendingCorrection || task.pendingTest ? 'verification-required'
    : Math.min(level, task.level) < 3 ? 'level-required' : null
  try { return guidance(root, task, assets, reason) }
  catch { return guidance(root, task, null, 'guidance-unavailable') }
}

function currentGuidance(root, session, task, assets, token) {
  try {
    const baseline = protectionFor(root)
    if ((baseline?.id ?? null) !== task.baselineId) return guidance(root, task, null, 'baseline-changed')
    assets ||= taskInventory(root, task)
    const current = inspect(root, task, assets)
    const config = policy(root, session, baseline)
    if (token) Object.assign(token,{files:current.files,policy:config.revision})
    return { ...suggest(root, task, assets, config.level),
      changedFiles: changedFiles(task, current) }
  } catch (e) {
    const result = guidance(root, task, null, e.details?.code || 'guidance-unavailable')
    if (e.details?.code === 'protected-file-changed') result.recovery = e.details.recovery
    return result
  }
}

// 保存有运行证据的方法说明。按符号和源码摘要检索，不会给改变后的实现套用旧验证。
function methodDir(root, method) {
  return path.join(projectDir(root), 'methods', hash(method.id), method.digest)
}
function lookupMethod(root, method) {
  const folder = methodDir(root, method)
  if (!fs.existsSync(folder)) return method
  const latest = fs.readdirSync(folder).filter(f => /^\d{13}-[a-f0-9-]+\.json$/.test(f)).sort().pop()
  if (!latest) return method
  const saved = JSON.parse(fs.readFileSync(path.join(folder, latest), 'utf8'))
  // 旧版本只有静态候选，不追认成运行证据；保留旧文件供审计。
  return saved.verifiedRun === latest.slice(0, -5) && saved.id === method.id && saved.digest === method.digest &&
    saved.runtimeEvidence?.runId === saved.verifiedRun && methodWasCalled(saved.runtimeEvidence, method)
    ? { ...saved, ...method } : method
}

function snapshot(root, assets, readHead) {
  const entry = taskEntries.map(file => {
    const p = path.join(root, file)
    return fs.existsSync(p) ? hash(fs.readFileSync(p)) : null
  })
  return { files: hash(JSON.stringify(assets.hashes)), entry: hash(JSON.stringify(entry)),
    hashes: assets.hashes, tests: assets.tests.map(t => t.file),
    head: readHead ?? git(root, 'rev-parse', '--verify', 'HEAD').trim() }
}

function policy(root, session, baseline, allowEmpty = false) {
  const { values, layers, revision } = settingsFor(root, session)
  const runner = detect(root, { allowEmpty })?.runner
  const allowed = capabilities(values, !!runner, !!baseline && baseline.runner === runner, layers)
  return { level: allowed.level, limit: values.repairLimit, revision, budgetMs:values.foregroundBudgetMs,
    managed:!!session && allowed.automatic && values.deliveryMode === 'adaptive' }
}

function start(root, session, args) {
  const title = required(args.title)
  if (!Array.isArray(args.checks) || !args.checks.length || args.checks.length > 50) throw Error('需要 1 至 50 项验收条件')
  const checks = args.checks.map(c => ({ behavior: required(c.behavior), test: required(c.test, 500), status: 'pending' }))
  if (new Set(checks.map(c => c.test)).size !== checks.length) throw Error('验收用例重复')
  if (!Array.isArray(args.files) || args.files.length > 50) throw Error('请列出本任务允许修复的实现文件')
  const files = [...new Set(args.files)]
  if (git(root, 'status', '--porcelain', '--untracked-files=all', '--', '.').trim()) throw Error('请在修改前从干净的模块开始任务')
  const assets = inventory(root)
  for (const f of files) {
    localFile(root, f)
    if (!assets.hashes[f] || assets.tests.some(t => t.file === f) || /(^|\/)(tests?|spec|__tests__|fixtures|mocks|harness)\/|(^|\/)conftest\.py$|\.config\./i.test(f)) {
      throw Error('修复范围仅允许实现文件：' + f)
    }
  }
  const knownTests = new Set([...checks.map(c => c.test), ...assets.tests.flatMap(t => t.names)])
  if (args.methods !== undefined && !Array.isArray(args.methods)) throw Error('methods 应为方法列表')
  // 只接受显式纯函数声明。以一个唯一、已授权的现有方法缩短登记流程。
  let declared=args.methods || []
  if (args.checks.some(c=>c.pure!==undefined)) {
    const runner=detect(root)?.runner
    const candidates=assets.methods.filter(m=>files.includes(m.file) && templateMethod(runner,m))
    if (declared.length || checks.length!==1 || args.checks[0].pure!==true || candidates.length!==1) {
      refuse('ambiguous-pure-method','请明确登记唯一无副作用的方法。','review-methods','task_assets')
    }
    declared=[{id:candidates[0].id,purpose:checks[0].behavior,output:'按验收约定',sideEffects:false}]
  }
  const methods = declared.map(item => {
    const found = assets.methods.find(m => m.id === item.id)
    if (item.planned !== undefined && typeof item.planned !== 'boolean') throw Error('planned 必须是布尔值')
    const [file, name, extra] = typeof item.id === 'string' ? item.id.split('#') : []
    if (item.planned) {
      if (found || extra !== undefined || !files.includes(file) || !name || !/^[a-zA-Z_]\w*$/.test(name)) {
        refuse('invalid-plan', '计划方法必须位于已授权的现有实现文件内，符号尚未定义。已有方法请按完整 ID 登记。',
          'review-methods', 'task_assets')
      }
    } else if (!found) {
      const symbol = String(item.id).split('#').pop()
      const methodIds = assets.methods.filter(m => m.name === symbol).map(m => m.id).slice(0, 100)
      refuse('unknown-method', '找不到声明的共享方法。使用完整 ID，已授权实现文件中的新函数可显式填 planned: true。',
        'review-methods', 'task_assets', { methodIds })
    }
    if (item.sideEffects !== false && typeof item.sideEffects !== 'string') throw Error('sideEffects 需要填写副作用或布尔值 false')
    const cleanup = item.cleanup == null ? null : required(item.cleanup, 500)
    if (item.sideEffects !== false && !cleanup) refuse('missing-cleanup-test',
      '有副作用的方法需要指定清理验证用例。请引用已有用例或在 checks 中声明清理条件。', 'review-cleanup', 'task_assets')
    if (cleanup && !knownTests.has(cleanup)) {
      const error = Error('cleanup 应引用已有用例或 checks 中声明的清理用例 ID，说明文字请填 cleanupNote')
      error.details = { code: 'unknown-cleanup-test', retryable: true, method: item.id, cleanup,
        recovery: { action: 'review-cleanup', tool: 'task_assets' } }
      throw error
    }
    const identity = found || { id:item.id, file, name, callers:[], planned:true, status:'planned' }
    return { ...identity, purpose: required(item.purpose), output: required(item.output),
      sideEffects: item.sideEffects === false ? false : required(item.sideEffects), cleanup,
      cleanupNote: item.cleanupNote == null ? null : required(item.cleanupNote, 500) }
  })
  if (new Set(methods.map(m => m.id)).size !== methods.length) throw Error('方法声明重复')
  const before = snapshot(root, assets)
  let baseline = protectionFor(root)
  let initialRun
  if (!baseline) {
    initialRun = runGate(root, { prepare: true, session, requirement: title, bootstrap: true })
    baseline = protectionFor(root)
    const empty = !baseline && initialRun.reason === 'no-tests-executed' && initialRun.evidence?.total === 0 &&
      !assets.tests.length && ['node-test', 'pytest'].includes(initialRun.runner)
    if (!initialRun.runId || (!empty && (!baseline || initialRun.decision !== 'pass'))) throw Error('无法准备保护基线：' + initialRun.reason)
  }
  const id = Date.now() + '-' + randomUUID()
  const recovered={hashes:assets.hashes,files:new Set()}
  const verifyOptions = { taskId: id, baselineId: baseline?.id ?? null, session, force: true, full: true, recovered }
  if (!initialRun) {
    initialRun = runGate(root, verifyOptions)
    if (!initialRun.runId || !initialRun.passed || initialRun.failing?.some(name => !baseline.failing.includes(name))) {
      throw Error('已有回归或保护证据不足，先核实任务开始状态：' + initialRun.reason)
    }
  }
  if (JSON.stringify(before) !== JSON.stringify(snapshot(root, inventory(root)))) throw Error('采集期间项目变化，请重新核对')
  rememberCoverage(root,baseline,before.head,initialRun,assets.hashes)
  const existing = initialRun.failing || []
  const protectedCases = [...new Set([...(baseline?.cases || []), ...(initialRun.passed || [])])].filter(n => !existing.includes(n))
  const runner = baseline?.runner || initialRun.runner
  const { level, limit, managed } = policy(root, session, baseline || { runner }, !baseline)
  const methodIds=new Set(methods.map(m=>m.id))
  const faults=baseline && methodIds.size ? inheritedFaults(root,baseline,before.head,{methodIds}) : []
  const task = { id, title, owner: sessionKey(session), baselineId: baseline?.id ?? null, beforeRun: initialRun.runId,
    ...(managed ? {managed:true} : {}),
    ...(baseline ? {} : { bootstrap: { status: 'unprotected', levelCeiling: level, source: before } }),
    commit: before.head,
    checks, methods, files, protectedCases, existing, runner, revision: 0,
    ...(recovered.files.size?{recoveredFiles:[...recovered.files]}:{}),
    ...(faults.length?{inheritedFaults:faults}:{}),
    initial: { head: before.head, entry: before.entry }, snapshot: before, level: baseline ? level : Math.min(2,level), limit, attempts: 0,
    externalAttempts: 0, externalBatches: 0, stalled: 0, history: [], added: [],
    frozen: Object.fromEntries(assets.tests.map(t => [t.file, assets.hashes[t.file]])),
    state: 'planned', reason: baseline ? 'awaiting-verification' : 'characterization-required' }
  if (args.autoBackfill!==undefined && typeof args.autoBackfill!=='boolean') throw Error('autoBackfill 应为布尔值')
  bindPlans(root,task)
  if (args.autoBackfill===false) task.autoBackfill=false
  const related = relatedAssets(task, assets)
  const result=save(root,task,assets)
  if (result.testPlan?.[0].strategy==='supply-matrix' && !missingCheck(task,assets,checks[0].test)) delete result.testPlan
  return { ...result, relatedAssets: related }
}

function blockFrozen(file, change) {
  refuse('protected-file-changed',
    '受保护测试已修改或缺失：' + file + '。保留现场并核对差异，新增用例请使用独立文件，禁止自动覆盖。',
    'review-protected-file', 'task_get', { file, change }, false)
}

function taskInventory(root, task, status) {
  if (status?.head===task.commit && task.state==='repairable') {
    try {
      const first=JSON.parse(fs.readFileSync(path.join(dir(root),task.id,version(1)),'utf8'))
      if (first.id===task.id && first.commit===task.commit && first.snapshot.hashes) {
        return handoffInventory(root, first.snapshot.hashes, status.paths)
      }
    } catch { /* 旧记录或复杂文件变化时使用完整索引 */ }
  }
  try { return inventory(root) }
  catch (e) {
    // Git 仍会列出工作树中已删除的跟踪文件，此时索引可能在 inspect 前中断。
    for (const file of Object.keys(task.frozen)) {
      try { localFile(root, file) }
      catch { blockFrozen(file, { kind:'missing-or-inaccessible' }) }
    }
    throw e
  }
}

function inspect(root, task, assets, readHead) {
  verifyRules(root,task)
  const current = snapshot(root, assets, readHead)
  if (current.head !== task.initial.head || current.entry !== task.initial.entry) throw Error('任务提交或测试入口已变动，请重新核对')
  for (const [file, digest] of Object.entries(task.frozen)) {
    if (assets.hashes[file] !== digest) blockFrozen(file, describeTestChange(root, task, file, assets.hashes[file]))
  }
  return current
}

// 特征测试仅允许新增文件。保留零用例运行和源码摘要，独立记录何时取得了保护证据。
function characterize(root, session, task) {
  if (task.bootstrap?.status !== 'unprotected' || task.baselineId !== null) throw Error('仅零测试受限任务可以建立特征保护')
  const checkSource = assets => {
    const current = inspect(root, task, assets)
    const original = task.bootstrap.source.hashes
    const paths = git(root, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', '.')
      .split('\0').filter(Boolean)
    const tests = new Set(assets.tests.map(t => t.file))
    const prefix = git(root, 'rev-parse', '--show-prefix').trim()
    if (Object.keys(original).some(f => original[f] !== current.hashes[f]) ||
        paths.some(p => !['??','A '].includes(p.slice(0,2)) || !p.slice(3).startsWith(prefix) || !tests.has(p.slice(3+prefix.length)))) {
      throw Error('特征保护只能在原实现上添加测试，检测到其他改动')
    }
    if (!tests.size) throw Error('请先给原实现新增独立的特征测试文件')
    return current
  }
  const assets = inventory(root)
  const before = checkSource(assets)
  const result = runGate(root, { session, taskId:task.id, baselineId:null, bootstrap:true, force:true, full:true })
  if (!result.runId) throw Error('未取得特征测试运行证据')
  const after = checkSource(inventory(root))
  const ids = result.passed || []
  const names = new Set(assets.tests.flatMap(t => t.names))
  const covered = ids.length && ids.every(n => names.has(n)) && [...names].every(n => ids.includes(n))
  const overlaps = ids.some(n => task.checks.some(c => c.test === n))
  const ok = before.files === after.files && result.runner === task.runner && result.decision === 'pass' &&
    result.scope === 'full' && result.evidence?.skipped === 0 && result.evidence.total === ids.length && covered && !overlaps
  task.bootstrap.runs = [...(task.bootstrap.runs || []), { runId:result.runId, accepted:!!ok, reason:result.reason }]
  if (!ok) {
    task.state = 'pending'
    task.reason = overlaps ? 'characterization-overlap' : 'characterization-incomplete'
    return save(root,task)
  }
  publishProtection(root, { commit:task.commit, runner:task.runner, requirement:task.title, cases:ids,
    assertions:baselineAssertions(root,ids,assets.tests.map(t=>t.file)), failing:[], total:ids.length, skipped:0, origin:'characterization', runId:result.runId, initialRun:task.beforeRun })
  const baseline = protectionFor(root)
  task.bootstrap.status = 'characterized'
  task.bootstrap.runId = result.runId
  task.protectedCases = ids
  task.baselineId = baseline.id
  task.level = Math.min(task.bootstrap.levelCeiling, policy(root,session,baseline).level)
  task.snapshot = after
  for (const t of assets.tests) task.frozen[t.file] = after.hashes[t.file]
  task.state = 'planned'
  task.reason = 'awaiting-verification'
  delete task.assessment
  return save(root,task,assets)
}

function changedFiles(task, current) {
  const previous = task.snapshot.hashes
  if (!previous) return null
  return [...new Set([...Object.keys(previous), ...Object.keys(current.hashes)])]
    .filter(file => previous[file] !== current.hashes[file]).sort()
}

// 相邻验证的净变化按批次计算。不能从文件摘要推断修改者，也不按保存次数扣费。
function changeBatch(task, current, edit, correction, limit) {
  const previous = task.snapshot
  if (!previous.hashes) {
    if (task.attempts || edit) task.hasImplementation = true
    return { kind: 'untracked', charged: false }
  }
  const changed = changedFiles(task, current)
  const tests = new Set([...previous.tests, ...current.tests])
  const patches=edit?.edits ?? (edit ? [edit] : [])
  const external = changed.filter(f => !patches.some(p=>f===p.file && current.hashes[f]===p.after) &&
    f !== correction?.file && !task.added.some(t => t.file === f && t.digest === current.hashes[f]))
  const implementation = external.filter(f => task.files.includes(f))
  const outside = external.filter(f => !task.files.includes(f) && !tests.has(f))
  const testFiles = external.filter(f => !task.files.includes(f) && tests.has(f))
  let kind = 'none'
  if (implementation.length) {
    task.externalBatches = (task.externalBatches || 0) + 1
    if (!task.hasImplementation) kind = 'initial'
    else if (!task.openFailures?.length) kind = 'development'
    else if (used(task) >= limit || task.stalled >= 2) kind = 'after-stop'
    else kind = 'external-repair'
  }
  if (implementation.length || edit) task.hasImplementation = true
  if (kind === 'external-repair') task.externalAttempts = (task.externalAttempts || 0) + 1
  return { kind, implementation, outside, testFiles, charged: kind === 'external-repair' }
}

function verifiedReceipt(root,session,task,args,baseline) {
  if (typeof args.reuseRunId!=='string' || !/^\d{13}-[a-f0-9-]{36}$/.test(args.reuseRunId) ||
      args.requestId!==undefined) throw Error('请单独提供有效的 reuseRunId，不与 requestId 混用')
  if (task.state!=='verified' || task.history.at(-1)?.runId!==args.reuseRunId) return
  const assets=taskInventory(root,task)
  if (!assets.inputsCovered) return
  const current=inspect(root,task,assets)
  if (!matchingRun(root,session,task,args.reuseRunId,baseline,policy(root,session,baseline),current)) return
  if (readTask(root,task.id).revision!==task.revision) return
  return {id:task.id,revision:task.revision,runId:args.reuseRunId,duplicate:true,executed:false,
    message:'已核对上次完整通过的证据。本次未运行，若需新验收请省略 reuseRunId。'}
}

function verify(root, session, task, {edit, correction, requestHash, stopKey, brief, inputRevision=task.revision} = {}) {
  const assets = taskInventory(root, task)
  const before = inspect(root, task, assets)
  const current = policy(root, session, protectionFor(root))
  const limit = Math.min(task.limit, current.limit)
  const changes = changeBatch(task, before, edit, correction, limit)
  if (edit?.edits) changes.patches=patchResults(edit,before.hashes)
  const restricted = task.bootstrap?.status === 'unprotected'
  const started=performance.now()
  const result = runGate(root, { taskId: task.id, baselineId: task.baselineId, bootstrap: restricted, session, force: true, full: true,
    methods: methodTargets(root, assets, task.methods) })
  const elapsedMs=Math.round(performance.now()-started)
  if (!result.runId) throw Error('没有可保存的运行证据：' + result.reason)
  const afterAssets = taskInventory(root, task)
  const after = inspect(root, task, afterAssets)
  const valid = before.files === after.files && result.scope === 'full' && !!result.passed && !result.pending
  const passed = new Set(valid ? result.passed : [])
  const failing = valid ? result.failing || [] : []
  const requirements = new Set(task.checks.map(c => c.test))
  for (const m of task.methods) if (m.cleanup) requirements.add(m.cleanup)
  const requiredCases = new Set([...requirements, ...task.protectedCases])
  if (!task.history.length) {
    task.coverageSource=task.added.length ? [...new Set(task.added.map(a=>a.origin||'explicit'))].join('+')
      : task.autoBackfill===false?'disabled':Math.min(current.level,task.level)<3?'level'
      : task.checks.every(c=>passed.has(c.test)||failing.includes(c.test))?'existing'
      : task.testPlan?'not-applicable':'missing-rule'
  }
  // 新增测试须执行并通过，但其失败不会扩大自动修复的授权范围。
  const missing = [...requiredCases,...(task.supplemental||[])].filter(n => !passed.has(n) && !failing.includes(n))
  for (const plan of task.testPlan||[]) if (plan.sameAs) {
    const inputs=test=>task.added.find(a=>a.test===test && a.origin==='plan')?.matrixDigest
    if (!inputs(plan.test) || inputs(plan.test)!==inputs(plan.sameAs)) missing.push('sameAs:'+plan.test)
  }
  const related = failing.filter(n => requiredCases.has(n))
  const unrelated = failing.filter(n => !requiredCases.has(n))
  const historical = unrelated.filter(n => task.existing.includes(n))
  const unexpected = unrelated.filter(n => !task.existing.includes(n))
  for (const c of task.checks) c.status = passed.has(c.test) ? 'passed' : failing.includes(c.test) ? 'failed' : 'pending'
  // 测试与实现可能同错。已通过的文件仍然冻结，但不能据此签发业务验收。
  const conflicts=[]
  for (const added of task.added) {
    const samples=task.originals?.[added.file]
    if (!samples || !passed.has(added.test)) continue
    const rule=task.rules[added.test]
    if (samples.some(row=>{
      try { return expected(rule,row.args)!==row.expected }
      catch { return true }
    })) {
      conflicts.push(added.test)
      task.checks.find(c=>c.test===added.test).status='failed'
    }
  }
  const missingMethods = task.methods.filter(m => {
    const entry = assets.methods.find(a => a.id === m.id)
    delete m.verifiedRun
    delete m.runtimeEvidence
    if (m.planned) {
      m.status = entry ? 'implemented' : 'planned'
      m.callers = entry?.callers || []
      delete m.digest
    }
    return !entry || !valid || !methodWasCalled(result.methodEvidence, entry)
  })
  missing.push(...missingMethods.map(m => m.id))
  for (const m of task.methods) if (m.cleanup) {
    m.cleanupStatus = passed.has(m.cleanup) ? 'passed' : failing.includes(m.cleanup) ? 'failed' : 'pending'
  }
  const regressions = related.filter(n => task.protectedCases.includes(n))
  const assessment = {
    requirements: task.checks.some(c => c.status === 'failed') ? 'failed'
      : missing.some(n=>n.startsWith('sameAs:')) ? 'pending'
      : task.checks.every(c => c.status === 'passed') ? 'passed' : 'pending',
    protection: restricted || !task.protectedCases.length ? 'unknown' : regressions.length ? 'failed'
      : task.protectedCases.every(n => passed.has(n)) ? 'passed' : 'pending',
    health: !valid ? 'unknown' : result.decision === 'pass' && result.testResult === 'passed' ? 'passed' : 'failed',
    historical, unexpected, regressions, runId:result.runId
  }
  task.assessment = assessment
  const previous = task.openFailures || task.history.at(-1)?.related
  if ((edit || changes.charged) && previous?.length) {
    const improved = valid && !missing.length && related.length < previous.length && related.every(n => previous.includes(n))
    task.stalled = improved ? 0 : task.stalled + 1
  }
  if (valid && (related.length || !missing.length)) task.openFailures = related
  for (const added of task.added) {
    if (passed.has(added.test)) {
      added.passedRun ||= result.runId
      if (added.behavior && valid && !conflicts.includes(added.test) && !missingMethods.some(m=>m.id===added.method)) added.behaviorRun=result.runId
    }
  }
  const faultEvidence = valid && result.policy?.strict && !missing.length && related.length && result.failureOutput
    ? extractFaultEvidence(task.runner, result.failureOutput, related, task) : []
  if (faultEvidence.length) {
    task.observedFaults ??= []
    const existingKeys = new Set(task.observedFaults.map(f => f.test + '\0' + JSON.stringify(f.args)))
    for (const item of faultEvidence) {
      const key = item.test + '\0' + JSON.stringify(item.args)
      if (!existingKeys.has(key) && task.observedFaults.length < 32) {
        existingKeys.add(key)
        task.observedFaults.push({ ...item, failedRun: result.runId })
      }
    }
  }
  const entry = { runId: result.runId, elapsedMs, at: new Date().toISOString(), decision: result.decision, reason: result.reason,
    progress:previous?.length || edit || changes.charged ? progress(previous,related,valid,missing) : undefined,
    total:result.evidence?.total, skipped:result.evidence?.skipped,
    sourceDigest:before.files, changedAssertions:result.changedAssertions,
    ...(assets.inputsCovered && afterAssets.inputsCovered ? {inputsCovered:true} : {}),
    ...(task.history.at(-1)?.sourceDigest === before.files ? {sameSourceAs:task.history.at(-1).runId} : {}),
    ...(faultEvidence.length ? {faultEvidence} : {}),
    ...(requestHash ? {requestHash, inputRevision,outputRevision:task.revision+1} : {}),
    ...(stopKey ? {stopKey,stopRevision:task.revision+1} : {}),
    related, unrelated, missing, regressions, assessment, edit, correction, changes, methodEvidence: result.methodEvidence }
  task.history.push(entry)
  task.snapshot = before
  task.effectiveLimit = limit
  entry.budget = { plugin: task.attempts, external: task.externalAttempts || 0, used: used(task), limit }
  task.state = 'pending'
  if (conflicts.length) {
    task.reason='expectation-conflict'
    entry.conflicts=conflicts
  } else if (restricted) task.reason = 'characterization-required'
  else if (!valid || missing.length) task.reason = !valid ? (before.files !== after.files ? 'changed-during-run' : result.reason) : 'missing-evidence'
  else if (related.length) {
    if (task.stalled >= 2) task.reason = 'no-improvement'
    else if (used(task) >= limit) task.reason = 'budget-exhausted'
    else if (!task.files.length || Math.min(task.level, current.level) < 4) task.reason = 'manual-repair'
    else { task.state = 'repairable'; task.reason = 'task-failures' }
  } else if (unexpected.length) task.reason = 'unexpected-failures'
  else if (historical.length) {
    task.state = 'completed-with-history'
    task.reason = 'unrelated-failures'
  }
  else if (result.decision === 'pass' && result.testResult === 'passed') {
    task.state = 'verified'
    task.reason = 'all-verified'
    for (const m of task.methods) {
      const currentMethod = assets.methods.find(a => a.id === m.id)
      if (currentMethod) {
        if (m.planned) m.status = 'verified'
        Object.assign(m, currentMethod, { verifiedRun: result.runId,
          runtimeEvidence: { ...result.methodEvidence, runId: result.runId,
            methods: result.methodEvidence.methods.filter(e => e.id === m.id) } })
        publish(methodDir(root, m), result.runId + '.json', m)
      }
    }
  } else task.reason = 'incomplete'
  if (task.state==='verified' || task.state==='completed-with-history') {
    try {
      const staged=stageCoverage(root,task,afterAssets,passed,result.runId)
      if (task.state==='verified' && result.policy?.strict && task.observedFaults?.length && task.baselineId) {
        const corrected=new Set(task.history.map(h=>h.correction?.file).filter(Boolean))
        const verifiedFaults=task.observedFaults.filter(f=>passed.has(f.test) && !corrected.has(f.file) && staged?.has(f.file))
          .map(f=>({...f,blobs:staged.get(f.file)}))
        if (verifiedFaults.length) recordFaultInputs(root,task.baselineId,task.commit,verifiedFaults,result.runId)
      }
    }
    catch {
      task.state='pending'
      task.reason='coverage-record-unavailable'
    }
  }
  const prevHistory = task.history.at(-2)
  if (prevHistory && related.length && prevHistory.sourceDigest === entry.sourceDigest &&
      prevHistory.decision === entry.decision && JSON.stringify(prevHistory.unrelated) === JSON.stringify(unrelated) &&
      JSON.stringify(prevHistory.faultEvidence) === JSON.stringify(entry.faultEvidence) &&
      prevHistory.reason === entry.reason && prevHistory.assessment?.requirements === entry.assessment?.requirements &&
      JSON.stringify(prevHistory.related) === JSON.stringify(related) &&
      JSON.stringify(prevHistory.missing) === JSON.stringify(missing)) {
    entry.repeatFailure = { ofRun: prevHistory.runId, count: (prevHistory.repeatFailure?.count || 1) + 1 }
  }
  const saved=save(root, task, brief ? undefined : afterAssets, current.level)
  if (!brief) return saved
  return repairBrief(saved,brief.binding,current,afterAssets,{changedFiles:changedFiles(task,after)})
}

const RISK_ORDER = ['none', 'docs-comments', 'refactor', 'unknown', 'arithmetic-change', 'branch-change', 'public-entry']
function mergeRisk(list) {
  let tier = 'none', isMoneyOrStock = false
  for (const r of list) {
    if (!r) continue
    if (r.isMoneyOrStock) isMoneyOrStock = true
    if (RISK_ORDER.indexOf(r.tier) > RISK_ORDER.indexOf(tier)) tier = r.tier
  }
  return { tier, isMoneyOrStock }
}

function methodFaults(task, entry, via) {
  return (task.inheritedFaults || []).filter(f => f.method === entry.id && f.entry === (via ?? entry.file)).map(f => f.args)
}

function applyPlans(root,task,config) {
  if (!task.testPlan || task.autoBackfill===false || Math.min(config.level,task.level)<3) return
  let assets=taskInventory(root,task)
  inspect(root,task,assets)
  const hints=suggest(root,task,assets,config.level)
  const shared=new Map()
  for (const primary of new Set(task.testPlan.map(p=>p.sameAs).filter(Boolean))) {
    const group=task.testPlan.filter(p=>p.test===primary || p.sameAs===primary)
    const entries=group.map(p=>assets.methods.find(m=>m.id===p.method))
    if (entries.some((e,i)=>!e || !hints.methodIds.includes(e.id) ||
        assets.methods.filter(m=>m.id===e.id).length!==1 ||
        e.inputs.split(',').length!==task.rules[primary].domains.length || !e.inputs.trim() ||
        !(hints.recommendations.some(r=>r.test===group[i].test) ||
          task.added.some(a=>a.test===group[i].test && a.origin==='plan' && a.matrixDigest)))) {
      refuse('consistency-unavailable','跨模块条件需两个可验证的独立纯函数与未占用的测试名。','review-checks','task_get')
    }
    const rule=task.rules[primary]
    const asyncCall=entries.some(e=>/\basync\b/.test(fs.readFileSync(localFile(root,e.file),'utf8').split('\n')[e.definition.line-1]))
    const routes=entries.map(e=>task.runner==='node-test'?publicEntry(root,task.files,assets,e):undefined)
    const faultInputs=entries.flatMap((e,i)=>methodFaults(task,e,routes[i]))
    const diffs=entries.map((e,i)=>diffInputsForMethod(root,task,e,rule,64,task.checks.find(c=>c.test===group[i].test)?.behavior))
    const diffInputs=[]
    for (let i=0;i<64;i++) for (const d of diffs) if (d.inputs[i]) diffInputs.push(d.inputs[i])
    const risk={...mergeRisk(diffs.map(d=>d.risk)),hasHistoryFaults:faultInputs.length>0}
    const sampling=samplingPlan(config.budgetMs/task.testPlan.length,asyncCall,rule.perCallUs,risk)
    const byMethod=entries.map((e,i)=>historyInputs(root,task,assets,e,routes[i],rule,sampling.limit))
    const history=mergeHistory(byMethod,256)
    const batch={...combinations(rule,sampling.limit,sampling.sampleLimit,history,{diffInputs,faultInputs}),sampling,primary}
    for (const p of group) shared.set(p.test,batch)
  }
  for (const plan of task.testPlan) {
    const rec=hints.recommendations.find(r=>r.test===plan.test)
    if (!rec || !hints.methodIds.includes(plan.method)) continue
    const entry=assets.methods.find(m=>m.id===plan.method)
    if (!entry || assets.methods.filter(m=>m.id===plan.method).length!==1) continue
    const rule=plan.strategy==='property' ? task.rules[plan.test] : null
    if (entry.inputs.split(',').length!==(rule?.domains.length??1) || !entry.inputs.trim()) continue
    const asynchronous=/\basync\b/.test(fs.readFileSync(localFile(root,entry.file),'utf8').split('\n')[entry.definition.line-1])
    let generated=shared.get(plan.test)
    const via=task.runner==='node-test' && task.files.length>1 ? publicEntry(root,task.files,assets,entry) : undefined
    if (!generated && rule) {
      const faultInputs=methodFaults(task,entry,via)
      const checkBehavior=task.checks.find(c=>c.test===plan.test)?.behavior || ''
      const {inputs:diffInputs,risk:rawRisk}=diffInputsForMethod(root,task,entry,rule,64,checkBehavior)
      const risk={...rawRisk,hasHistoryFaults:faultInputs.length>0}
      const sampling=samplingPlan(config.budgetMs/task.testPlan.length,asynchronous,rule?.perCallUs,risk)
      const history=historyInputs(root,task,assets,entry,via,rule,sampling.limit)
      generated={...combinations(rule,sampling.limit,sampling.sampleLimit,history,{diffInputs,faultInputs}),sampling}
    }
    if (generated?.missingFaults) {
      refuse('fault-budget-exceeded','本次抽样无法容纳全部域内故障点，请拆分验收范围或调整预算。',
        'review-budget','task_get',{test:plan.test,missingFaults:generated.missingFaults})
    }
    const matrix=generated ? {examples:generated.examples} : {auto:true}
    backfill(root,task,{...rec,method:plan.method,matrix,via},assets,config,generated,true)
    // 最后一个文件由紧接着的完整验收重新枚举和检查。
    if (plan!==task.testPlan.at(-1)) {
      assets=taskInventory(root,task)
      inspect(root,task,assets)
    }
  }
}

function backfill(root, task, args, assets, config, generated, integrated=false) {
  const check = missingCheck(task, assets, args.test)
  if (!check) {
    const { eligibleChecks } = suggest(root, task, assets, task.level)
    refuse('ineligible-check', '只能补充未覆盖的本任务验收条件。已有同名用例请复用，其他条件请核对 task_get 的 eligibleChecks。',
      'review-checks', 'task_get', { eligibleChecks }, eligibleChecks.length > 0)
  }
  const declared = task.methods.find(m => m.id === args.method)
  if (!declared || declared.sideEffects !== false ||
      !assets.methods.some(m => m.id === args.method && templateMethod(task.runner, m))) {
    const { methodIds } = suggest(root, task, assets, task.level)
    refuse('ineligible-method', '只有明确声明无副作用的方法可使用自动模板。请核对 task_get 的完整方法 ID，复杂用例请单独编写。',
      'review-methods', 'task_get', { methodIds }, methodIds.length > 0)
  }
  let matrix
  if (args.matrix!==undefined) {
    const entry=assets.methods.find(m=>m.id===args.method)
    if (integrated && args.manualMatrix && task.runner==='node-test' && task.files.length>1) {
      args={...args,via:publicEntry(root,task.files,assets,entry)}
    }
    const line=fs.readFileSync(localFile(root,entry.file),'utf8').split('\n')[entry.definition.line-1]
    // 只有提交中绑定的有界整数与布尔规则可超过外部样例上限。
    if (generated && generated.examples.length>64) {
      matrix={samples:generated.examples.map(([args,expected])=>({args,expected})),
        summary:{count:generated.examples.length,partitions:[],explicit:0}}
    } else matrix=planBehavior(args,check,{async:/\basync\b/.test(line),budgetMs:config.budgetMs,
      risky:task.history.some(h=>h.regressions.length) || /金额|折扣|计费|计价|运费|积分|配额|price|charge|quota/i.test(check.behavior+' '+declared.purpose)})
  }
  if (generated) {
    matrix.summary.exhaustive=generated.size===matrix.samples.length
    if (generated.pairs) matrix.summary.pairs=generated.pairs
    if (generated.reused) matrix.summary.reused=generated.reused
    if (generated.diffMatched) matrix.summary.diffMatched=generated.diffMatched
    if (generated.faultReused) matrix.summary.faultReused=generated.faultReused
    if (generated.businessMatched) matrix.summary.businessMatched=generated.businessMatched
    matrix.summary.sampling=generated.sampling.reason
    if (generated.sampling.tier) matrix.summary.riskTier=generated.sampling.tier
    matrix.summary.strategy='property'
    matrix.summary.source='commit'
    matrix.summary.remaining=Number.isSafeInteger(generated.size)?generated.size-matrix.samples.length:null
  }
  if (args.via!==undefined && (!matrix || !task.files.includes(args.via))) throw Error('via 仅可引用本任务授权的公开入口并与 matrix 一起使用')
  const preview=matrix ? {behavior:matrix.summary,...(matrix.spans?{spans:matrix.spans}:{samples:matrix.samples})} : checkExample(args)
  let content
  try {
    content = generateCase(root, task.runner, assets, check, matrix ? {...args,samples:matrix.samples,spans:matrix.spans} : args)
    if (ignoredFiles(root, [args.file]).size) throw Error('忽略文件不能作为补测目标')
  } catch (e) {
    const item = suggest(root, task, assets, task.level).recommendations.find(x => x.test === args.test)
    const file = item?.file ?? null
    refuse('invalid-test-target', e.message + (file ? '。请使用独立文件 ' + file : '。请核对测试路径与用例 ID。'),
      'review-target', 'task_get', { test: args.test, file }, !!file && file !== args.file)
  }
  const target = localFile(root, args.file, true)
  if (args.previewOnly) return { ...report(task), preview: { ...preview, file: args.file, method: args.method, test: args.test } }
  // 先争用下一版本，避免两个并发补测都写入后只有一个被记录。
  task.state = 'pending'
  task.reason = 'backfill-in-progress'
  if (matrix?.samples && task.testPlan?.some(p=>p.test===args.test && p.method===args.method && p.strategy==='property') && !generated) {
    task.originals ??= Object.create(null)
    task.originals[args.file]=matrix.samples
  }
  task.pendingTest = { file: args.file, method: args.method, test: args.test, digest: hash(content),
    ...(generated?.primary?{matrixDigest:hash(JSON.stringify(generated.examples)),sharedRule:generated.primary}:{}),
    origin:generated || (integrated && !args.manualMatrix) ? 'plan' : integrated ? 'combined' : 'explicit',
    ...(matrix ? {behavior:matrix.summary,via:args.via,taggedInputs:true} : {}) }
  save(root, task)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(localFile(root, args.file, true), content, { flag: 'wx' })
  task.added.push(task.pendingTest)
  delete task.pendingTest
  task.frozen[args.file] = hash(content)
  task.reason = 'awaiting-verification'
  return save(root, task, integrated ? undefined : assets)
}

function replaceFile(root, file, before, content) {
  const target = localFile(root, file)
  const temp = target + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', mode: fs.statSync(target).mode })
    if (hash(fs.readFileSync(localFile(root, file))) !== before) throw Error('写入前源码已变化')
    fs.renameSync(temp, target)
  } finally { fs.rmSync(temp, { force: true }) }
}

function recheck(root,session,task,current,minLevel) {
  const baseline=protectionFor(root)
  const config=policy(root,session,baseline)
  if (baseline?.id!==task.baselineId || config.level<minLevel ||
      (minLevel===4 && used(task)>=config.limit) || readTask(root,task.id).revision!==task.revision ||
      inspect(root,task,taskInventory(root,task)).files!==current.files) throw Error('候选复核期间任务、授权或工作区变化')
}

function correct(root, session, task, args, assets) {
  const added = task.added.find(t => t.file === args.file)
  if (!added || task.frozen[added.file] !== added.digest || task.protectedCases.includes(added.test) ||
      task.existing.includes(added.test)) throw Error('只允许纠正本任务生成的测试')
  if (args.fromPlan!==undefined && (args.fromPlan!==true || args.decode!==undefined ||
      args.literalStrings!==undefined || args.argTypes!==undefined || args.expectedType!==undefined)) throw Error('业务纠错只能使用已绑定的规则')
  if (added.behavior && !args.fromPlan) throw Error('多样本测试保留原断言，不适用单例解码纠错')
  if (added.passedRun || task.history.some(h => runDetail(root, h.runId).passed?.includes(added.test))) {
    throw Error('用例已经通过验证，禁止自动纠错')
  }
  const entry = assets.methods.find(m => m.id === added.method)
  if (!entry || !task.methods.some(m => m.id === added.method && m.sideEffects === false)) throw Error('方法绑定已失效')
  const original = fs.readFileSync(localFile(root, added.file), 'utf8')
  if (args.fromPlan) {
    const last=task.history.at(-1)
    const samples=task.originals?.[added.file]
    const rule=task.rules?.[added.test]
    const current=inspect(root,task,assets)
    if (!samples || !rule || rule.method!==added.method || !last?.related.includes(added.test) ||
        last.sourceDigest!==current.files || task.snapshot.files!==current.files ||
        last.missing.length || last.regressions.length || last.unrelated.length ||
        task.history.some(h=>h.correction?.file===added.file)) throw Error('缺少独立业务依据、最新失败或稳定快照')
    const evidence=runDetail(root,last.runId)
    if (!evidence.policy?.strict || evidence.scope!=='full' || evidence.pending ||
        !evidence.failing?.includes(added.test)) throw Error('缺少完整失败证据')
    const render=rows=>renderGenerated(root,task.runner,
      {...assets,tests:assets.tests.filter(t=>t.file!==added.file)},added,{...added,samples:rows})
    if (hash(original)!==added.digest || render(samples)!==original) throw Error('生成矩阵与登记摘要不一致')
    const {fixed,changed}=correctedSamples(rule,samples)
    const content=render(fixed)
    const config=policy(root,session,protectionFor(root))
    const names=candidateRunner(root,assets,config.budgetMs)(added.file,new Map([[added.file,content]]))
    if (names?.length!==1 || names[0]!==added.test) {
      refuse('candidate-failed','独立预期未通过，保留原测试并核对实现或运行环境。','review-evidence','task_get',{},false)
    }
    recheck(root,session,task,current,3)
    const change={file:added.file,test:added.test,method:added.method,reason:required(args.reason),
      before:added.digest,after:hash(content),previousRun:last.runId,source:task.ruleDigest,changed}
    return applyCorrection(root,session,task,original,content,change)
  }
  const example = readExample(original)
  const render = values => renderCase(task.runner, entry, added.test, { ...values, file: added.file })
  if (hash(original) !== added.digest || render(example) !== original) throw Error('原始生成模板与登记摘要不一致')
  const fixed = decodedExample(example, args.decode)
  checkExample({ ...args, ...fixed })
  const content = render(fixed)
  const change = { file: added.file, test: added.test, method: added.method, reason: required(args.reason),
    decode: args.decode, before: added.digest, after: hash(content), previousRun: task.history.at(-1)?.runId }
  return applyCorrection(root,session,task,original,content,change)
}

function applyCorrection(root,session,task,original,content,change) {
  // 发布的中间版本永久保留原始模板。中断后只承认两个已知摘要。
  task.pendingCorrection = { original, change }
  task.state = 'pending'
  task.reason = 'correction-in-progress'
  save(root, task)
  replaceFile(root, change.file, change.before, content)
  return finishCorrection(root, session, task)
}

function finishCorrection(root, session, task, requestHash, brief) {
  const { change } = task.pendingCorrection
  const digest = hash(fs.readFileSync(localFile(root, change.file)))
  delete task.pendingCorrection
  if (digest === change.before) {
    task.reason = 'correction-not-applied'
    const saved=save(root, task)
    return brief ? repairBrief(saved,brief.binding,null,null,{reason:task.reason}) : saved
  }
  if (digest !== change.after) throw Error('纠错文件与记录不一致，请核对')
  const added = task.added.find(t => t.file === change.file)
  added.digest = task.frozen[change.file] = digest
  if (change.source) {
    added.behavior.source='commit'
    delete task.originals[change.file]
  }
  return verify(root, session, task, {correction:change,requestHash,brief})
}

// 仅允许已经检查过的源码、原有测试全部不变，且新增内容是可识别的独立用例。
function inspectIndependentTests(root,task,current,assets) {
  const files=changedFiles(task,current)
  if (!files?.length) return { extra: null }
  if (files.length>8) return { extra: null, diagnostic: { issue: 'too-many-files', count: files.length,
    detail: '新增或变更了 ' + files.length + ' 个文件，超出单次修复附带上限（8 个），请先调用 task_verify。' } }
  const names=new Set([...task.protectedCases,...task.existing,...task.checks.map(c=>c.test),
    ...(task.supplemental||[]),...assets.tests.filter(t=>!files.includes(t.file)).flatMap(t=>t.names)])
  const extra=[]
  for (const file of files) {
    if (Object.hasOwn(task.snapshot.hashes,file)) {
      return { extra: null, diagnostic: { issue: 'modified-existing-file', file,
        detail: '已验证快照中的文件 ' + file + ' 发生变更，请先调用 task_verify 重新验证。' } }
    }
    if (!/^(?:tests?|spec|__tests__)\//.test(file) || !isTest(file) || (task.runner==='pytest')!==file.endsWith('.py')) {
      return { extra: null, diagnostic: { issue: 'invalid-test-path', file,
        detail: '变更文件 ' + file + ' 不是当前运行器可识别的独立测试文件，请先调用 task_verify。' } }
    }
    const found=assets.tests.find(t=>t.file===file)?.names
    const dynamic=task.runner==='node-test' && /\b(?:test|it)\s*\(\s*(?![\s'"])/.test(fs.readFileSync(localFile(root,file),'utf8'))
    if (!found || (!dynamic && !found.length)) {
      return { extra: null, diagnostic: { issue: 'unregistered-test-file', file,
        detail: '新增测试文件 ' + file + ' 未注册正式测试用例（JS 需使用 test()/it()，Python 需使用 def test_...），不会作为用例执行。' } }
    }
    if (found.length>32) {
      return { extra: null, diagnostic: { issue: 'too-many-cases', file, count: found.length,
        detail: '新增测试文件 ' + file + ' 包含超过 32 条用例，请先调用 task_verify。' } }
    }
    for (const name of found) {
      if (!name || name.length>500 || names.has(name)) {
        return { extra: null, diagnostic: { issue: 'duplicate-test-name', file, test: name || null,
          detail: '新增测试文件 ' + file + ' 的用例名“' + (name || '') + '”与已有用例冲突或无效。' } }
      }
      names.add(name)
    }
    extra.push({file,names:found,...(dynamic?{dynamic:true}:{})})
  }
  // 配置、夹具和其他未进入源码快照的改动需要先复验。
  const prefix=fs.existsSync(path.join(root,'.git')) && !process.env.GIT_DIR && !process.env.GIT_WORK_TREE
    ? '' : git(root,'rev-parse','--show-prefix').replace(/\r?\n$/,'')
  const dirty=git(root,'status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--','.').split('\0').filter(Boolean)
  // 未跟踪且受忽略规则隐藏的新文件不能成为下一轮的持久保护。
  const ignored=ignoredFiles(root,files)
  if (ignored.size) {
    const file=[...ignored][0]
    return { extra: null, diagnostic: { issue: 'ignored-test-file', file,
      detail: '新增测试文件 ' + file + ' 被 .gitignore 忽略，无法作为持久测试资产。' } }
  }
  const nonTestRow=dirty.find(row=>!row.slice(3).startsWith(prefix) ||
    !Object.hasOwn(current.hashes,row.slice(3+prefix.length)))
  if (nonTestRow) {
    const file=nonTestRow.slice(3)
    return { extra: null, diagnostic: { issue: 'non-test-dirty-file', file,
      detail: '检测到未纳入测试验证的工作区改动 ' + file + '，请先调用 task_verify。' } }
  }
  return { extra }
}

function repair(root, session, task, args, assets, current, request, config) {
  const last = task.history.at(-1)
  if (task.state==='repairable' && last?.related.length) args=selectTarget(args,last,task)
  if (task.state !== 'repairable' || !last?.related.includes(args.failure)) refuse('unrelated-failure',
    '没有可自动修复的关联失败。请核对任务状态，勿改动无关模块。', 'review-failures', 'task_get', {}, false)
  const patches=args.edits ?? [args]
  if (patches.some(p=>!task.files.includes(p.file) || task.frozen[p.file])) refuse('out-of-scope',
    '超出任务修复范围。请保留原文件并核对允许修复的实现文件。', 'review-scope', 'task_get', {}, false)
  const checked=task.snapshot.files===current.files ? { extra: [] } : inspectIndependentTests(root,task,current,assets)
  if (!checked.extra) {
    const diag=checked.diagnostic
    const message=diag?.issue==='unregistered-test-file'
      ? '运行后源码已变化：' + diag.detail + '请补全用例注册后再调用 task_repair 或 task_verify。'
      : diag?.detail ? '运行后源码已变化：' + diag.detail
      : '运行后源码已变化，请先重新验证。调用 task_verify 后重新检查关联失败和剩余预算。'
    const action=diag?.issue==='unregistered-test-file' ? 'fix-test-file' : 'verify-first'
    const tool=diag?.issue==='unregistered-test-file' ? 'task_get' : 'task_verify'
    refuse('snapshot-changed', message, action, tool,
      { changedFiles: changedFiles(task, current), ...(diag ? { diagnostic: diag } : {}) })
  }
  const extra=checked.extra
  // 整批预检后才登记预算；原文和替换后的源码不写入历史。
  const targetHashes={...current.hashes}
  const writes=patches.map(({file,before,after})=>{
    const source=fs.readFileSync(localFile(root,file),'utf8')
    if (typeof before !== 'string' || !before.trim() || typeof after !== 'string' || before === after ||
        before.length > 8192 || after.length > 8192 || source.indexOf(before)<0 || source.indexOf(before)!==source.lastIndexOf(before)) {
      refuse('invalid-patch','补丁需要唯一匹配的原文和不同的替换内容，最多各 8192 字',
        'review-patch','task_repair',{file})
    }
    const digest=hash(source)
    if (digest!==assets.hashes[file]) throw Error('仅支持未发生变化的 UTF-8 源文件')
    const next=source.replace(before,()=>after)
    targetHashes[file]=hash(next)
    return {next,change:{file,before:digest,after:targetHashes[file]}}
  })
  if (extra.some(e=>e.dynamic)) {
    let ok=false
    try {ok=confirmDynamic(root,assets,task,extra,writes,config.budgetMs)}
    catch { /* 副本不支持的项目仍可在原完整入口复验 */ }
    if (!ok) refuse('dynamic-unverified','无法确认新增测试名或候选补丁，请先完整复验。','verify-first','task_verify')
    recheck(root,session,task,current,4)
  }
  const edit={failure:args.failure,reason:required(args.reason),
    ...(args.edits ? {edits:writes.map(w=>w.change)} : writes[0].change)}
  if (extra.length) {
    edit.includedTests=extra
    task.supplemental=[...new Set([...(task.supplemental || []),...extra.flatMap(t=>t.names)])]
    for (const {file} of extra) task.frozen[file]=assets.hashes[file]
  }
  if (request) edit.request=request
  const targetDigest=hash(JSON.stringify(targetHashes))
  // 仅识别同一轮连续失败。已经通过或证据中断后，不沿用旧结论拒绝新的补丁。
  let prior
  for (let i=task.history.length-1; i>=0; i--) {
    const h=task.history[i]
    if (h.missing.length || !h.related.includes(edit.failure)) break
    if (h.sourceDigest===targetDigest) { prior=h; break }
  }
  if (prior) refuse('repeat-failed-snapshot','该补丁会回到同一用例已失败的源码版本，请调整方案。',
    'review-patch','task_get',{id:task.id,runId:prior.runId,file:edit.file})
  // 写入前先消耗一次预算并留下意图。进程中断后必须重新验证，不能重复应用同一补丁。
  task.attempts++
  task.state = 'pending'
  task.reason = 'repair-in-progress'
  task.pendingEdit = edit
  const writer=task.writer={id:randomUUID(),pid:process.pid}
  const marker=writerPath(root,task)
  fs.writeFileSync(marker,'',{flag:'wx',mode:0o600})
  try {
    save(root, task)
    for (const {change,next} of writes) replaceFile(root,change.file,change.before,next)
    delete task.pendingEdit
    delete task.writer
    return verify(root, session, task, {edit,brief:args.view==='repair'?args:null})
  } finally {
    try { fs.unlinkSync(marker) } catch { /* 已完成版本不再引用标记 */ }
  }
}

function writerPath(root,task) {
  const {id,pid}=task.writer
  if (!/^[0-9a-f-]{36}$/.test(id) || !Number.isSafeInteger(pid) || pid<=0) throw Error('无效修复进程记录')
  return path.join(dir(root),task.id,id+'.writing')
}

function writing(root,task) {
  if (!task.pendingEdit || !task.writer || !fs.existsSync(writerPath(root,task))) return false
  try { process.kill(task.writer.pid,0); return true }
  catch(e) { return e.code!=='ESRCH' }
}

export function implicitTask(name,args) {
  if (name==='task_get') return args.id===undefined
  if (name==='task_verify') return args.id===undefined && args.requestId===undefined && args.reuseRunId===undefined
  return false
}

export function callTask(root, session, name, args, stopKey) {
  if (name === 'task_start') return start(root, session, args)
  const brief=args.view==='repair'?args:null
  let task, readHead, readStatus
  const autoVerify=name==='task_verify' && implicitTask(name,args)
  if (implicitTask(name,args)) {
    // 只在本次只读续接内复用刚解析的提交，写入和验收仍独立检查。
    const {matches,head,status}=resumable(root,session)
    readStatus=status
    readHead=head
    if (matches.length!==1) return {binding:args.binding,next:matches.length?'select-task':'no-open-task',
      candidates:matches.slice(0,5).map(({id,title,state,revision})=>({id,title,state,revision})),more:matches.length>5}
    task=matches[0]
    if (autoVerify) args={revision:task.revision,...args,id:task.id}
  } else task = name === 'task_assets' && args.id === undefined ? null : readTask(root, args.id)
  if (task && task.owner !== sessionKey(session)) throw Error('当前会话无法操作该任务')
  if (name === 'task_assets') {
    const assets = task ? taskInventory(root, task) : inventory(root)
    const blank = typeof args.query === 'string' && /^[ \t]{0,300}$/.test(args.query)
    const query = args.query == null || blank ? '' : required(args.query).toLowerCase()
    const match = value => JSON.stringify(value).toLowerCase().includes(query)
    const hints = task ? { id: task.id, revision: task.revision, guidance: currentGuidance(root, session, task, assets) }
      : projectHints(root, assets, detect(root, { allowEmpty: true })?.runner)
    if (args.view === 'compact' || args.offset !== undefined || args.limit !== undefined) {
      return assetPage(assets, m => lookupMethod(root, m), match, args, hints)
    }
    const { tests, methods } = assets
    return { ...hints, tests: tests.filter(match).slice(0, 100),
      methods: methods.map(m => lookupMethod(root, m)).filter(match).slice(0, 100) }
  }
  if (name === 'task_get') {
    const scope = {binding:args.binding,owner:task.owner}
    if (brief) {
      try {
        if (writing(root,task)) return {binding:args.binding,id:task.id,revision:task.revision,
          state:'pending',reason:'repair-in-progress',next:'wait'}
        const baseline=protectionFor(root)
        if ((baseline?.id ?? null)!==task.baselineId) {
          return repairBrief(report(task),args.binding,null,null,{reason:'baseline-changed'})
        }
        if (args.id!==undefined && task.state==='repairable') readStatus=handoffStatus(root)
        const assets=taskInventory(root,task,readStatus)
        const current=inspect(root,task,assets,readHead ?? readStatus?.head)
        const config=policy(root,session,baseline)
        if (current.files!==task.snapshot.files && !task.snapshot.hashes) {
          return repairBrief(report(task),args.binding,null,null,{reason:'snapshot-changed'})
        }
        const changes=changedFiles(task,current)
        const checked=changes?.length && task.state==='repairable' ? inspectIndependentTests(root,task,current,assets) : null
        const extra=checked?.extra || null
        const out=repairBrief(report(task),args.binding,config,assets,
          {changedFiles:extra ? [] : changes, ...(checked?.diagnostic ? {diagnostic:checked.diagnostic} : {})})
        if (extra) { out.pendingTests=extra.map(t=>t.file); delete out.behavior }
        return out
      } catch(e) {
        return repairBrief(report(task),args.binding,null,null,{reason:e.details?.code,recovery:e.details?.recovery})
      }
    }
    const value = { ...report(task), guidance: currentGuidance(root, session, task, undefined, scope) }
    if (args.view !== 'compact') return value
    const compact = compactTask(name, value)
    if (task.history.length && scope.files !== task.snapshot.files) {
      compact.recordedState = compact.state
      compact.state = 'pending'
      compact.reason = scope.files ? 'snapshot-changed' : value.guidance.reason
      compact.verificationRequired = true
      delete compact.assessment
      delete compact.behavior
      delete compact.expectationReview
    }
    if (!scope.files) return compact
    return conditional(compact, args, scope)
  }
  // 只确认同一次已完成请求。回执不含通过状态，不能当作当前工作区的验证。
  if (name==='task_verify' && args.reuseRunId!==undefined && args.requestId!==undefined) throw Error('reuseRunId 不与 requestId 混用')
  if (name==='task_verify' && args.matrix!==undefined && (args.reuseRunId!==undefined || args.requestId!==undefined)) {
    throw Error('合并补测不与历史收据或请求标识混用')
  }
  const requestHash = name === 'task_verify' && args.requestId !== undefined ? hash(required(args.requestId,100)) : null
  if (requestHash) {
    const last = task.history.at(-1)
    if (last?.requestHash === requestHash && last.inputRevision === args.revision && (last.outputRevision??args.revision+1)===task.revision) {
      return {duplicate:true,executed:false,id:task.id,revision:task.revision,runId:last.runId,
        message:'已处理同一请求，本次未执行。新验收请使用最新版本和新请求标识。'}
    }
    if (task.history.some(h=>h.requestHash===requestHash)) {
      refuse('request-reused','请求标识已使用，请核对最新任务后为新复验提供新标识。','refresh-task','task_get')
    }
  }
  const request=name==='task_repair'?repairRequest(task,args):null
  if (writing(root,task)) {
    if (request?.receipt) return {...request.receipt,next:'wait',message:'修复尚在执行，请等待后读取最新任务。'}
    refuse('repair-in-progress','修复仍在执行，暂勿重复写入或复验。','wait','task_get',{id:task.id})
  }
  if (request?.receipt) return request.receipt
  if (task.revision !== args.revision) refuse('stale-revision', '任务已变化，请重新读取 task_get 并核对最新结果，勿直接重放写入。',
    'refresh-task', 'task_get', { id: task.id, currentRevision: task.revision, state: task.state, next: task.state==='verified'?'done':'task_get' })
  const baseline = protectionFor(root)
  const restricted = task.bootstrap?.status === 'unprotected' && task.baselineId === null && !baseline
  if (!restricted && (!baseline || baseline.id !== task.baselineId)) throw Error('保护基线已变动')
  if (name === 'task_characterize') return characterize(root, session, task)
  if (restricted && name !== 'task_verify') refuse('characterization-required',
    '无修改前保护，先在原实现上新增测试并调用 task_characterize', 'characterize-first', 'task_characterize')
  if (name==='task_verify' && args.reuseRunId!==undefined) {
    const receipt=verifiedReceipt(root,session,task,args,baseline)
    if (receipt) return receipt
  }
  if (task.pendingCorrection) {
    if (name !== 'task_verify') throw Error('纠错尚未完成，先调用 task_verify 核对')
    return finishCorrection(root, session, task, requestHash, brief)
  }
  if (task.pendingTest) {
    if (name!=='task_verify' || args.matrix!==undefined) refuse('resume-verification','补测写入尚未确认，请不带矩阵调用 task_verify 继续。','verify-first','task_verify')
    const { file, digest } = task.pendingTest
    if (fs.existsSync(localFile(root, file, true))) {
      if (hash(fs.readFileSync(localFile(root, file))) !== digest) throw Error('补测文件与记录不一致，请核对')
      task.added.push(task.pendingTest)
      task.frozen[file] = digest
      task.resumedTest={file,revision:task.revision}
    } else {
      // 上次未落盘的手动矩阵不能由另一份规则自动替换。
      if (task.pendingTest.origin!=='plan') {
        delete task.pendingTest
        if (task.originals) delete task.originals[file]
        task.reason='backfill-not-applied'
        task.state='pending'
        return save(root,task,taskInventory(root,task))
      }
    }
    delete task.pendingTest
  }
  if (task.pendingEdit && name !== 'task_verify') throw Error('上次修复尚未完成，请先重新验证')
  if (name === 'task_verify') {
    const edit = task.pendingEdit
    delete task.writer
    delete task.pendingEdit
    const inputRevision=task.revision
    if (args.matrix!==undefined) {
      const config=policy(root,session,baseline)
      if (edit || restricted || stopKey || task.history.length || Math.min(task.level,config.level)<3 ||
          task.autoBackfill===false || task.checks.length!==1 || task.methods.length!==1) {
        refuse('plan-unavailable','合并补测仅支持首次验收且有唯一纯函数的 L3 任务。','review-checks','task_get')
      }
      const assets=taskInventory(root,task)
      inspect(root,task,assets)
      const hints=suggest(root,task,assets,config.level)
      if (hints.recommendations.length!==1 || hints.methodIds.length!==1 ||
          assets.methods.filter(m=>m.id===hints.methodIds[0]).length!==1) {
        refuse('plan-unavailable','已有用例或方法不明确，先核对验收计划。','review-checks','task_get')
      }
      backfill(root,task,{...hints.recommendations[0],method:hints.methodIds[0],matrix:args.matrix,manualMatrix:true},assets,config,undefined,true)
    } else if (!edit && !stopKey && !args.reuseRunId && task.testPlan && !task.history.length) {
      applyPlans(root,task,policy(root,session,baseline))
    }
    return verify(root, session, task, {edit, requestHash, stopKey, brief,inputRevision})
  }
  const config = policy(root, session, baseline)
  const assets = taskInventory(root, task)
  const current = inspect(root, task, assets)
  if (name==='task_probe') {
    if (Math.min(task.level,config.level)<3) throw Error('验证补测有效性需要 L3 及以上')
    if (task.snapshot.files!==current.files) throw Error('源码已变化，请先执行完整验证')
    const result=probeBehavior(root,task,args,assets,config)
    if (readTask(root,task.id).revision!==task.revision ||
        inspect(root,task,taskInventory(root,task)).files!==current.files) throw Error('复核期间任务或工作区有变动')
    return result
  }
  if (name === 'task_backfill' || name === 'task_correct_test') {
    if (Math.min(task.level, config.level) < 3) refuse('level-required',
      '补测需要 L3 及以上。停止自动写入，保留当前设置。', 'stop-writing', 'task_get', {}, false)
    if (name === 'task_correct_test') return correct(root, session, task, args, assets)
    return backfill(root, task, args, assets, config)
  }
  if (name !== 'task_repair' || Math.min(task.level, config.level) < 4 || used(task) >= Math.min(config.limit, task.limit) || task.stalled >= 2) {
    refuse('repair-stopped', '任务修复未授权或预算已用尽。停止自动修复，保留当前任务和预算。',
      'stop-writing', 'task_get', { used: used(task), limit: Math.min(config.limit, task.limit) }, false)
  }
  return repair(root, session, task, args, assets, current, request, config)
}
