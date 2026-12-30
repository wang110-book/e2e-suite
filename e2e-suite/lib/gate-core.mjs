#!/usr/bin/env node
/**
 * gate-core — 测试门禁共享内核。
 * 被三个薄壳复用：hooks/gate-hook.mjs（事件驱动拦截）、mcp/server.mjs（可查询能力面）、
 * lib/gate-cli.mjs（跨宿主/CI 命令行）。
 *
 * 判定语义：
 *   PostToolUse(Edit|Write 碰 src/tests/manifest) 记脏 → Stop 跑栈；
 *   修改前可显式准备保护基线。已改动且无历史证据时首红待核实，禁止把它当作历史失败。
 *
 * 三种决策：
 *   pass         — 绿 / 基线内 / 抖动放行 / 未改动；
 *   block        — 新增失败、回归、构建失败（打回）；
 *   unevaluated  — 门禁无法评估（测试器缺失、超时、输出溢出、输出不可解析）。
 *                  hook 对 unevaluated 放行会话（门禁坏了不卡人），但必须显式告警，
 *                  绝不再伪装成 pass——否则"超时/溢出"会被当成"全绿"。
 *
 * 状态目录 %TEMP%\zcode-test-gate\<项目路径哈希>，与全局版共享同一份基线。
 * 注意：本模块禁止顶层读取 stdin / 计算 cwd——stdin 归各薄壳自己管（MCP 用它传 JSON-RPC）。
 */
import { reviewedAssertions, unresolved } from './expectations.mjs'
import { inspectTests, guardEnvironment } from './test-safety.mjs'
import { captureQaFacts, afterGate, captureReviewSnapshot, persistRunEvidence } from './qa-assistant.mjs'
import { observeNode, observeUnittest, observePytest, nodeFailures, nodeFailCount, checkEvidence, passedNames, observedPassedNames, observedFailureNames } from './evidence.mjs'
import { observeMethods } from './method-evidence.mjs'
import { collectGitDiffChangedLines } from './diff-coverage.mjs'
import { nodeTargets } from './feedback.mjs'
import { inspectDelivery, deliveryResult } from './delivery.mjs'
import { count, measure } from './task-cost.mjs'
import {baselineAssertions,changedAssertions} from './assertion-history.mjs'
import {redactDiagnostic} from './diagnostics.mjs'
import { inheritedCoverage, stageSubsetCoverage } from './continuity.mjs'
import { testNames } from './fs-utils.mjs'
import { parseJsAst } from './code-ast.mjs'
import { getGitStatusSync, invalidateGitStatusCache, readGitHeadFast } from './git-status-cache.mjs'
import {
  computeTrackedConfigHash,
  semanticPackageJsonHash,
  discoverTestFiles,
  loadFileCache,
  updateFileCache,
  planFromFileCache,
  sliceBudget,
  clearFileCache,
} from './test-cache.mjs'
import {
  inspectTestHygiene,
  checkTestCoupling,
  checkTestSmells,
  checkTestRedundancy,
  computeCouplingMetrics,
} from './test-hygiene.mjs'
import {
  FULL_PASSED_DELIVERY_ESCALATIONS,
  backgroundHandoffThresholdMs,
  slowSuiteThresholdMs,
  typicalFullDurationMs,
  workspaceFileHashes,
  runtimeKey, workspaceEnvKey,
  workspaceContentKey,
  computeTreeDigest,
  isIgnorableUntrackedFile,
  matchesFullVerifiedSnapshot,
  computeIncrementalDelta,
  isSafeNodeSubsetEntry,
  isNewTestsOnly,
  collectSmartNodeTargets,
} from './smart-schedule.mjs'
import { appendRun, hostSession, projectIdentity, projectDir, stateFor, settingsFor, protectionFor, resolveProtectionForHead, publishProtection, capabilities as available,
  recordRecoveries, resetProtection, listRuns, runDetail, listProtectionHistory, atomicWriteFile, atomicWriteJson, withFileLock,
  findActiveRun, writeRunningProgress, clearRunningProgress } from './project-store.mjs'
import { maybeAutoAdvanceBaseline, registerRunGate } from './baseline-advance.mjs'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  isProjectAnchor, findRoot, FAKE_GREEN_REASONS, shouldBlockFakeGreen, checkNamespace, isCodePath,
  CODE_EXT, MANIFEST, NS_ROOT, NS_EXEMPT, NS_TEST_JS, NS_TEST_PY, NS_TEST_GO, NS_TEST_CS, NS_TEST_CPP,
  NS_IMPL, NS_PY_SPECIAL, TEST_SIGNATURES, looksLikeTestContent, TEMP_PROBE_FILE, readSample,
  readSampleIfSource, isNonTriggerDoc,
} from './gate-namespace.mjs'
import {
  UNITTEST_RUNNER_PATH, stripAnsi, cleanName, parseJest, parsePytest, parseCargo, parseGo, parseDotnet,
  parseUnitTests, parseVitest, parseMocha, parseGeneric, testCount, vitestFailCount, jestFailCount,
  parseUnittest, unittestFailCount, resolvePythonCommand, hasUnittestFiles, findUnrecognizedTests,
  selectUnittest, extractFailureTail, pytestFailCount, goFailCount, dotnetFailCount, detect,
  explicitSuiteFiles, quoteCmdArg,
  isPackageJsonSemanticChange, isSharedConfigEdit, selectVitest, selectJest, selectMonorepoAffected, selectPytest, countNodeTestFiles, selectNode, selectGo, isSafeTargetRel,
} from './runner-detect.mjs'
import {
  log, markEdit, loadBaseline, saveBaseline, FLAKY_HITS_TO_QUARANTINE, REINTEGRATE_GREEN_STREAK,
  loadQuarantine, saveQuarantine, quarantinedNames, gitChanges, headRevision, pruneStaleMarker,
  readSelectionRecall, recordSelectionRecall, hasAncestor, status, reset,
} from './gate-state.mjs'
export {
  stateFor, isProjectAnchor, findRoot, FAKE_GREEN_REASONS, shouldBlockFakeGreen, checkNamespace, isCodePath,
  resolvePythonCommand, extractFailureTail, detect, explicitSuiteFiles, quoteCmdArg,
  log, headRevision, hasAncestor, markEdit, readSelectionRecall, recordSelectionRecall, status, reset,
}

import {
  REUSABLE_PASSED_BLOCK_REASONS, REUSABLE_DETERMINISTIC_UNEVALUATED,
  detectDroppedPublicExports, planSmartMilestone, spawnFailure, riskReason, timeoutIdentity, buildHumanDecisionPrompt,
} from './gate-exports.mjs'
import { dirtyPaths, expectedTests, cleanRevision, estimateExpectedTotal, collectAdvisoryHygiene } from './gate-preflight.mjs'
import { evaluateCoverageProblem, evaluateStrictVerdict, evaluateStandardVerdict } from './gate-verdict.mjs'
export { detectDroppedPublicExports, planSmartMilestone }

const CLI_PATH = fileURLToPath(new URL('./gate-cli.mjs', import.meta.url))







// Native OSS runner delegation: let Vitest/Jest use their own import-graph TIA.
const sig = (s) => crypto.createHash('sha1').update(s).digest('hex')


export function runStep(projectRoot, s) {
  const isCmdShell = process.platform === 'win32' && /^(npm|pnpm|yarn|bun|npx)$/.test(s.cmd)
  const opts = {
    cwd: projectRoot, timeout: s.timeout || 300_000, encoding: 'utf8', windowsHide: true,
    // 测试输出可能很大（失败堆栈/verbose reporter）；默认 1MB 会 ENOBUFS，被误判成"工具缺失"
    maxBuffer: 64 * 1024 * 1024,
  }
  opts.env = { ...process.env, ...s.env }
  // 嵌套 node --test 不能继承外层测试进程标识，否则子运行器可能直接跳过；
  // 也不得继承外层 file-cache 注入的子进程 V8 覆盖目录（否则会冲突并禁用内层方法探针/覆盖收集）。
  delete opts.env.NODE_TEST_CONTEXT
  if (opts.env.NODE_V8_COVERAGE && opts.env.E2E_GATE_OWN_CHILD_COV &&
      opts.env.NODE_V8_COVERAGE === opts.env.E2E_GATE_OWN_CHILD_COV && !s.env?.NODE_V8_COVERAGE) {
    // Node forwards process.env.NODE_V8_COVERAGE unless explicitly overridden with an empty string.
    opts.env.NODE_V8_COVERAGE = ''
    delete opts.env.E2E_GATE_OWN_CHILD_COV
    opts.env.E2E_GATE_NO_CHILD_COV = '1'
  }
  const res = isCmdShell
    ? spawnSync([s.cmd, ...(s.args || []).map(quoteCmdArg)].join(' '), { ...opts, shell: true })
    : spawnSync(s.cmd, s.args || [], opts)
  if (process.platform === 'win32' && res.error?.code === 'ETIMEDOUT' && res.pid) {
    try { spawnSync('taskkill', ['/PID', String(res.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }) } catch {}
  }
  return res
}

// spawnSync 的 error 覆盖 ENOENT/ETIMEDOUT/ENOBUFS/EACCES——只有 ENOENT 才是"工具没装"





// 判定与测试结果分离。CI 不接受失败、不改变本地基线。
export function runGate(projectRoot, options = {}) {
  const workspace = options.workspace || projectRoot
  const session = options.session || hostSession()
  let config
  try { config = settingsFor(workspace, session, options.once) }
  catch (error) {
    return { decision: 'unevaluated', reason: 'invalid-settings', testResult: 'unknown', scope: 'none',
      messages: [error.message] }
  }
  const { values, sources, revision, capabilities } = config
  const gateMode = values.gateMode || 'smart'
  const delivery = !options.taskId && !options.prepare && !options.ci && !options.feedbackOnly &&
    (options.delivery === true || ((!options.force || options.trigger === 'background-card') && gateMode === 'smart'))
  let hasProtectionBaseline = false
  if (delivery && options.delivery !== true) {
    try { hasProtectionBaseline = Boolean(protectionFor(projectRoot)) } catch { hasProtectionBaseline = false }
  }
  const escalateAdaptiveStrict = delivery && (options.delivery === true || hasProtectionBaseline)
  const strict = options.entryChanged || escalateAdaptiveStrict || options.ci || !!options.taskId || gateMode === 'strict'
  // 不限时（UNLIMITED_BUDGET_MS）仅在手动运行 / 建基线 / 后台任务下生效；自动收工回落安全上限防卡死
  const UNL = 2147483647
  const canUnlimited = Boolean(options.force || options.prepare || options.ci || options.parentRunId || options.taskId)
  const effBudgetMs = values.foregroundBudgetMs === UNL ? (canUnlimited ? null : Math.max(600000, 1200000)) : values.foregroundBudgetMs
  const policy = { values, sources, revision, capabilities, strict: !!strict,
    budgetMs: options.ci ? null : effBudgetMs }
  const started = Date.now()
  const attempts = []
  const deadline = started + (policy.budgetMs == null ? (options.ci ? Infinity : 86400000) : policy.budgetMs)
  const context = { ...options, workspace, explicitDelivery: options.delivery === true, commit: undefined, delivery, strict, policy, attempts, deadline, startedAt: started, layers: config.layers }
  if (options.prepare) {
    context.full = context.force = true
    if (options.ci || typeof (options.requirement ?? '') !== 'string' || (options.requirement || '').length > 500) {
      return { decision: 'unevaluated', reason: 'invalid-preparation', testResult: 'not-run', scope: 'none',
        messages: ['请在开发环境准备基线，需求说明最多 500 字'] }
    }
  }
  const result = evaluateGate(projectRoot, context)
  if (context.schedule?.delivery?.status === 'checking') {
    Object.assign(context.schedule.delivery,{status:'unconfirmed',reason:result.reason})
  }
  result.policy = policy
  result.schedule = context.schedule
  result.pending = result.decision === 'unevaluated' && !options.prepare
  const protectedBy = context.protection
  if (protectedBy) {
    const { id, commit, at, requirement, total, failing } = protectedBy
    result.protection = { id, commit, at, requirement, total, failing }
  }
  if (!['skip-dirty-check', 'clean-turn', 'verified-unchanged', 'run-in-progress', 'background-handoff', 'deferred-full-run'].includes(result.reason) && !result.reused) {
    const { decision, reason, runner, scope, testResult, evidence, failing, fresh } = result
    const module = path.relative(workspace, projectRoot) || '.'
    try {
      // 仅合并相邻相同问题的提示。每次仍重新执行，重复硬拦截保留原退出码和独立证据。
      if (!context.force && !options.ci && (decision !== 'pass' || testResult === 'failed')) {
        result.issue = sig(JSON.stringify([module, runner, reason, context.commit, policy.values,
          [...(context.changedFiles || [])].sort(), [...(failing || fresh || [])].sort(), evidence?.missing]))
        const previous = listRuns(workspace, { limit: 1 }).items[0]
        if (!result.repeatOf && previous?.issue === result.issue) result.repeatOf = previous.id
      }
      const runData = { ...(options.taskId?{runtime:context.runtime}:{}), runner, decision, reason, scope, testResult, evidence,
        failing, fresh, policy, attempts, changedFiles: context.changedFiles, commit: context.commit,
        module, timeoutKey: context.timeoutKey, protection: result.protection, schedule: result.schedule, pending: result.pending,
        ...(result.duplicate ? { duplicate: true } : {}),
        ...(result.skippedRepeat ? { skippedRepeat: true } : {}),
        ...(result.redundancyWarnings?.length ? { redundancyWarnings: result.redundancyWarnings } : {}),
        ...(result.hygieneWarnings?.length ? { hygieneWarnings: result.hygieneWarnings } : {}),
        ...(result.couplingMetrics ? { couplingMetrics: result.couplingMetrics } : {}),
        issue: result.issue, repeatOf: result.repeatOf, missingCases: result.missingCases, changedAssertions:result.changedAssertions, assetChanges:result.assetChanges, parentRunId: options.parentRunId,
        referenceOnly: Boolean(context.runnerChangedBypass), messages: context.runnerChangedBypass ? [context.runnerChangedMessage, ...(result.messages || [])] : result.messages, protectedFile: result.protectedFile, reviewFiles:result.reviewFiles, nextAction:result.nextAction, hazards:result.hazards, nsWarnings:result.nsWarnings, taskId: options.taskId, passed: result.passed, methodEvidence: result.methodEvidence,
        durationMs: Date.now() - started, trigger: options.taskId ? 'task' : options.trigger ? options.trigger : options.parentRunId ? 'background' : options.prepare ? 'prepare'
          : options.ci ? 'ci' : options.force ? 'manual' : 'stop' }
      const canPersistVerified = !context.gitError && !context.runnerChangedBypass &&
        !context.feedbackOnly && context.verifiedKey &&
        ((testResult === 'passed' && (
          decision === 'pass' ||
          (decision === 'unevaluated' && scope === 'full' && (FULL_PASSED_DELIVERY_ESCALATIONS.has(reason) || reason === 'assertion-review')) ||
          (decision === 'block' && scope === 'full' && REUSABLE_PASSED_BLOCK_REASONS.has(reason))
        )) ||
        (decision === 'unevaluated' && scope === 'full' && REUSABLE_DETERMINISTIC_UNEVALUATED.has(reason)) ||
        (decision === 'block' && reason === 'frozen-test' && (testResult === 'passed' || testResult === 'not-run')))
      if (canPersistVerified) {
        runData.verifiedKey = context.verifiedKey
        if (context.treeDigest) runData.verifiedTreeDigest = context.treeDigest
        runData.verifiedGateMode = gateMode
        if (scope === 'full' && context.verifiedEnvKey) runData.verifiedEnvKey = context.verifiedEnvKey
        if (scope === 'full' && context.verifiedFiles) runData.verifiedFiles = context.verifiedFiles
        if (result.verifiedTargets?.length) runData.verifiedTargets = result.verifiedTargets
      } else if (scope === 'full' && testResult === 'failed' && !context.gitError && !context.runnerChangedBypass &&
        !context.feedbackOnly && context.verifiedFiles) {
        runData.verifiedFiles = context.verifiedFiles
      }
      if (context.failingFiles?.length) runData.failingFiles = context.failingFiles
      if (context.reviewSnapshot) runData.reviewSnapshot = context.reviewSnapshot
      if (result.tail) runData.tail = redactDiagnostic(result.tail).slice(0, 3000)
      if (!options.ci && !options.prepare && !options.feedbackOnly && !options.plan && attempts.length) {
        try { Object.assign(runData,captureQaFacts(projectRoot,context.changedFiles || [])) }
        catch { runData.qaUnavailable = true }
      }
      const run = measure('recordMs', () => appendRun(workspace, session, runData))
      if (!options.ci && !options.prepare && !options.feedbackOnly && !options.plan) {
        try { persistRunEvidence(workspace, projectRoot, run) } catch {}
      }
      result.runId = run.id
      if (context.runnerChangedBypass) { result.referenceOnly = true; result.messages = [context.runnerChangedMessage, ...(result.messages || [])] }
      result.changedFiles = run.changedFiles
      result.trigger = run.trigger
      try { afterGate(workspace,run) }
      catch { result.messages = [...(result.messages || []),'辅助分析不可用，门禁判定已保存。'] }
      if (!options.ci && !options.plan && !context.feedbackOnly && context.runtime && !context.gitError &&
          ['node-test', 'unittest', 'pytest'].includes(result.runner) &&
          (context.fileDeps || context.executedFiles?.length || context.lastCaseEvents?.length)) {
        try {
          updateFileCache(projectRoot, result.runner, {
            runtimeFingerprint: context.runtime,
            trackedConfigHash: context.trackedConfigHash || computeTrackedConfigHash(projectRoot),
            fileDeps: context.fileDeps || null,
            fileDurations: context.fileDurations || null,
            executedFiles: context.executedFiles || [],
            caseEvents: context.lastCaseEvents || [],
            truncatedFiles: context.truncatedFiles || [],
            runProblem: context.lastRunProblem || null,
          })
        } catch {}
      }
      if (!options.ci && !options.plan && !options.taskId && !context.feedbackOnly && !context.runnerChangedBypass &&
          result.decision === 'pass' && result.testResult === 'passed' && result.scope === 'subset' &&
          context.protection && context.commit && context.lastCaseEvents?.length && result.runId) {
        try {
          stageSubsetCoverage(projectRoot, context.protection, context.commit, context.lastCaseEvents, result.runId)
        } catch {}
      }
      if (context.clearMarker) {
        context.clearMarker()
        invalidateGitStatusCache(projectRoot)
      }
      const fullPassed = (scope === 'full' || context.schedule?.reason === 'smart-milestone-closure') && testResult === 'passed' &&
        (decision === 'pass' || (decision === 'unevaluated' && FULL_PASSED_DELIVERY_ESCALATIONS.has(reason)))
      if (fullPassed && !context.feedbackOnly && !context.gitError &&
          !context.runnerChangedBypass && !options.plan) {
        context.finishEdit?.()
        if (!options.ci && !options.prepare && !options.taskId && context.protection &&
            context.commit && context.commit !== context.protection.commit &&
            (context.committedEdit || options.trigger === 'pre-push')) {
          try {
            const adv = maybeAutoAdvanceBaseline(projectRoot, {
              session,
              verifiedTreeDigest: context.treeDigest,
              verifiedGateMode: gateMode,
              verifiedScope: scope === 'full' ? 'full' : 'closure',
            })
            if (adv?.advanced && adv.result?.protection) {
              const { id, commit, at, requirement, total, failing: pFailing } = adv.result.protection
              result.protection = { id, commit, at, requirement, total, failing: pFailing }
            }
          } catch {}
        }
      }
      if (!options.ci && !options.prepare && !options.feedbackOnly && !options.plan &&
          scope === 'full' && testResult === 'failed' && context.failingFiles?.length) {
        const recall = recordSelectionRecall(projectRoot, {
          failingFiles: context.failingFiles,
          workspace,
          moduleRel: module,
        })
        if (recall) {
          result.selectionRecall = recall
          if (gateMode === 'smart' && recall.total >= 3 && recall.recall < 0.9) {
            result.messages = [
              ...(result.messages || []),
              `[selectionRecall] 提示：当前仓库智能模式增量召回率为 ${Math.round(recall.recall * 100)}%（低于 90% 目标），建议切换至 standard 模式或检查隐式全局依赖。`,
            ]
          }
        }
      }
    } catch (error) {
      result.messages = [...(result.messages || []), '运行历史保存失败：' + error.message]
    }
  }
  return result
}


function evaluateGate(projectRoot, context) {
  const { skipDirtyCheck = false, force = false, ci = false, full = false,
    plan: injectedPlan, strict, policy, deadline, attempts } = context
  const st = stateFor(projectRoot)
  function executeStep(step, env) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { error: { code: 'ETIMEDOUT' }, status: null }
    // Honor configured/once budgets up to 1200s and allow background/CI runs at least 600s.
    // Preserve explicit runner step.timeout and the overall deadline (remaining).
    const stepCap = step.timeout || (
      policy.budgetMs != null
        ? Math.max(300000, policy.budgetMs)
        : Math.max(600000, policy.values?.foregroundBudgetMs || 0)
    )
    return measure('runnerMs', () => runStep(projectRoot, { ...step, env: guardEnvironment(projectRoot,plan.runner,{ ...step.env, ...env }),
      timeout: Math.min(stepCap, remaining) }))
  }
  let nsWarnings = [], selection = null, evidence = null
  const R = (decision, reason, extra = {}) => {
    const testResult = ['no-test-stack', 'unrecognized-test-stack', 'run-in-progress', 'background-handoff', 'deferred-full-run', 'skip-dirty-check', 'clean-turn', 'build-failed-first', 'build-failed'].includes(reason) ? 'not-run'
      : reason === 'verified-unchanged' ? 'passed'
      : reason === 'baseline-unknown' ? 'failed' : decision === 'unevaluated' ? 'unknown'
      : reason === 'green' || reason === 'subset-green' ? 'passed'
      : reason === 'flaky-rerun-clear' ? 'flaky' : 'failed'
    const scope = !evidence ? 'none' : selection ? 'subset' : 'full'
    const result = { decision, reason, testResult, scope, ...extra,
      ...(context.droppedExports?.length && !extra.droppedExports ? { droppedExports: context.droppedExports } : {}),
      ...(context.diffCoverage && !extra.diffCoverage ? { diffCoverage: context.diffCoverage } : {}),
      ...(context.redundancyWarnings?.length && !extra.redundancyWarnings ? { redundancyWarnings: context.redundancyWarnings } : {}),
      ...(context.hygieneWarnings?.length && !extra.hygieneWarnings ? { hygieneWarnings: context.hygieneWarnings } : {}),
      ...(context.couplingMetrics && !extra.couplingMetrics ? { couplingMetrics: context.couplingMetrics } : {}),
      ...(evidence ? { evidence } : {}), ...(nsWarnings.length ? { nsWarnings } : {}) }
    if (extra.runner && !ci) {
      try {
        fs.mkdirSync(st.stateDir, { recursive: true })
        fs.writeFileSync(st.lastRunPath, JSON.stringify({ at: new Date().toISOString(), runner: extra.runner,
          decision, reason, testResult, scope }))
      } catch (e) { log(st, '无法保存最近运行：' + e.message) }
    }
    return result
  }
  // 延迟至记录落盘后清理，保留测试运行期间追加的改动。
  let marker
  try { marker = fs.readFileSync(st.markerPath, 'utf8') } catch {}
  const clearMarker = () => {
    if (marker === undefined) return
    context.clearMarker = () => {
      try {
        const current = fs.readFileSync(st.markerPath, 'utf8')
        if (current === marker) {
          fs.unlinkSync(st.markerPath)
          try { fs.unlinkSync(st.markerHeadPath) } catch {}
        }
        else if (current.startsWith(marker)) atomicWriteFile(st.markerPath, current.slice(marker.length))
      } catch { /* 其他进程已处理 */ }
    }
  }

  if (skipDirtyCheck && !strict && !context.prepare) return R('pass', 'skip-dirty-check')
  let obligation
  try { obligation = fs.readFileSync(st.obligationPath, 'utf8') } catch {}
  const dirtyFiles = dirtyPaths(projectRoot, st, context)
  if (obligation && !ci && !context.prepare && !context.taskId) {
    const { since } = JSON.parse(obligation)
    const head = context.commit || context.gitSnap?.head || headRevision(projectRoot)
    if (head && head !== since) {
      const delta = spawnSync('git', ['diff', '--name-only', '--relative', '-z', since, head, '--', '.'],
        {cwd:projectRoot, encoding:'utf8', windowsHide:true, timeout:5000})
      if (delta.status !== 0) context.gitError = true
      else {
        const committed = delta.stdout.split('\0').filter(f => f && !isNonTriggerDoc(f))
        if (committed.length) {
          for (const file of committed) if (!dirtyFiles.includes(file)) dirtyFiles.push(file)
          context.committedEdit = true
          context.obligationSince = since
        }
      }
    }
    context.finishEdit = () => {
      try { if (fs.readFileSync(st.obligationPath, 'utf8') === obligation) fs.unlinkSync(st.obligationPath) } catch {}
    }
    if (!dirtyFiles.length && !context.gitError) context.finishEdit()
  }
  context.changedFiles = dirtyFiles
  if (context.gitError && !dirtyFiles.length && !force && !ci) {
    return R('unevaluated', 'git-status-failed', { messages: ['无法读取 Git 改动状态，本次未验证。'] })
  }
  if (!ci && !force && !dirtyFiles.length && !context.delivery) return R('pass', 'clean-turn')
  context.commit ??= context.gitSnap?.head || headRevision(projectRoot)
  const plan = injectedPlan || detect(projectRoot, { allowEmpty: !!context.bootstrap })
  const riskBaseRef = context.committedEdit && context.obligationSince ? context.obligationSince : 'HEAD'
  const risk = riskReason(dirtyFiles, projectRoot, riskBaseRef)
  const gateMode = policy.values.gateMode || 'smart'
  context.schedule = { risk: risk ? 'high' : 'normal', reason: 'unmapped' }
  try {
    if (!context.taskId && !context.prepare && !ci && context.commit) {
      context.protection = resolveProtectionForHead(projectRoot, context.commit, hasAncestor).protection
    } else {
      context.protection = protectionFor(projectRoot)
    }
  }
  catch (error) { return R('unevaluated', 'invalid-protection', { messages: [error.message] }) }
  const protection = context.protection
  const isDeliveryFull = Boolean(context.delivery && (context.explicitDelivery || protection))
  context.schedule.reason = context.prepare ? 'prepare' : gateMode === 'strict' ? 'strict'
    : full || isDeliveryFull || context.committedEdit ? 'full-requested' : risk || 'unmapped'
  if (context.delivery) {
    const check = inspectDelivery(projectRoot, protection, context.commit, risk, context.gitSnap)
    if (!force && !dirtyFiles.length && !context.explicitDelivery && ['no-current-delta','docs-only','missing-revision'].includes(check.issue)) return R('pass','clean-turn')
    context.check = check
    if (!context.explicitDelivery && (check.issue === 'baseline-required' || check.issue === 'missing-revision')) {
      context.adaptiveFallback = true
    }
    context.schedule.delivery = check.issue
      ? { status:'escalated', reason:check.issue, file:check.file }
      : { status:'checking', digest:check.digest, file:check.file, added:check.files }
  }
  policy.capabilities = available(policy.values, !!plan, !!protection && protection.runner === plan?.runner, context.layers)
  const bootstrap = context.taskId && context.bootstrap && !protection && context.baselineId === null
  if (context.taskId && !bootstrap && (!protection || protection.id !== context.baselineId)) {
    return R('unevaluated', 'task-baseline-changed')
  }
  if (context.entryChanged) return R('unevaluated','task-entry-changed',{
    runner:plan?.runner,testResult:'not-run',messages:['任务测试入口发生变化，已停止验收。请核对并恢复原入口后重新验证。'],
    nextAction:{action:'review-entry',tool:'project_run'}})
  if (context.prepare) {
    if (protection) return R('unevaluated', 'already-prepared', { messages: ['已有保护基线，未覆盖。'] })
    if (!context.commit || cleanRevision(projectRoot, st) !== context.commit) {
      return R('unevaluated', 'clean-revision-required', {
        messages: ['需要干净的 Git 提交且无待检查改动，未建立修改前基线。'],
        ...(context.commit ? { nextAction: { action: 'prepare-from-head', tool: 'baseline_prepare', fromHead: true } } : {}),
      })
    }
    if (!['node-test', 'pytest', 'unittest', 'vitest', 'jest'].includes(plan?.runner)) return R('unevaluated', 'unsupported-protection',
      { messages: ['当前支持有用例证据的 Node、pytest、unittest、Vitest 与 Jest 修改前基线。'] })
  }
  if (protection && !hasAncestor(projectRoot, protection.commit, context.commit)) return R('unevaluated', 'unrelated-baseline',
    { messages: ['无法确认保护基线属于当前提交的历史，请核对分支和 Git 历史。'] })
  if (protection && plan?.runner !== protection.runner) {
    const rcMsg = `测试入口与保护基线不一致（基线 ${protection.runner}，当前 ${plan?.runner || '未识别'}），本次结果仅作参考，不更新保护基线。`
    const rcNext = {
      action: 'rebuild-baseline',
      hint: '若确认当前测试入口是合法变更，可点击「重建保护基线并运行」按当前入口重新记录基线；否则恢复 package.json 的原测试入口。',
      askPrompt: buildHumanDecisionPrompt('runner-changed', { from: protection.runner, to: plan?.runner || '未识别' }),
    }
    if (!force && !ci && !context.taskId && !context.delivery) {
      return R('unevaluated', 'runner-changed', {
        runner: plan?.runner, testResult: 'not-run', pending: false, messages: [rcMsg, rcNext.hint], nextAction: rcNext,
      })
    }
    // 手动「运行全部测试」等主动验证：允许实际跑一次，但不更新保护基线（结果标记 referenceOnly）
    context.runnerChangedBypass = true
    context.runnerChangedMessage = rcMsg
  }
  if (policy.values.namespaceWarnings) {
    const explicitFiles = explicitSuiteFiles(projectRoot)
    nsWarnings = [...new Set(dirtyFiles.map(f => {
      const content = readSampleIfSource(path.join(projectRoot, f))
      return content === null ? checkNamespace(f, { explicitFiles }) : checkNamespace(f, { content, explicitFiles })
    }).filter(Boolean))]
  }
  if (nsWarnings.length) log(st, `命名空间警告 ${nsWarnings.length} 条：${nsWarnings.map(w => w.code).join(',')}`)
  if (!plan) {
    if (!ci) clearMarker()
    const unrecognized = findUnrecognizedTests(projectRoot)
    if (unrecognized.length) {
      return R(strict ? 'unevaluated' : 'pass', 'unrecognized-test-stack', {
        unrecognizedTests: unrecognized.slice(0, 10),
        messages: [`发现 ${unrecognized.length} 个疑似测试文件（如 ${unrecognized.slice(0, 3).join('、')}），但未识别到可执行的测试入口配置。`],
      })
    }
    return R(strict ? 'unevaluated' : 'pass', 'no-test-stack')
  }
  log(st, `${force ? 'RUN' : 'STOP'} 门禁启动 runner=${plan.runner} root=${projectRoot}`)

  if (!injectedPlan) {
    let hazards
    try { hazards=inspectTests(projectRoot) }
    catch (e) {return R('unevaluated','test-scan-unavailable',{runner:plan.runner,messages:[e.message]})}
    if (hazards.length) return R('block','unsafe-test-asset',{runner:plan.runner,testResult:'not-run',
      messages:['发现依赖 Git 内部文件或临时取证的测试，未执行。请移出测试入口，用 gate-cli diagnose 在隔离副本诊断。'],
      nextAction:{action:'isolate-diagnostic',files:hazards.map(h=>h.file)},hazards})
  }
  if (!ci && !context.prepare && !injectedPlan && !context.feedbackOnly) {
    context.reviewSnapshot = captureReviewSnapshot(context.workspace, projectRoot, dirtyFiles)
  }
  for (const b of plan.build || []) {
    const r = executeStep(b)
    attempts.push({ stage: 'build', status: r.status, error: r.error?.code })
    const fail = spawnFailure(r)
    if (fail) {
      log(st, `构建器不可用(${b.cmd}): ${fail.message} — unevaluated`)
      const reason = fail.kind === 'timeout' ? 'build-timeout'
        : fail.kind === 'output-overflow' ? 'build-output-overflow'
        : fail.kind === 'spawn-error' ? 'build-spawn-error'
        : 'build-tool-missing'
      return R('unevaluated', reason, { runner: plan.runner,
        messages: [`构建器不可用（${fail.message}），本次无法评估测试状态`] })
    }
    if (r.status !== 0) {
      const base0 = loadBaseline(st)
      const tail = redactDiagnostic((r.stderr || '') + (r.stdout || '')).slice(-3000)
      // 首红登记、之后打回——与测试基线同一生命周期。原实现"首放"但从不登记，
      // 导致构建永远失败的项目每回合都命中"首次"分支、永久放行。
      // 脏标记保留：构建红不因"本回合没再改文件"而变成 clean-turn 放行。
      if (!strict && !base0 && !protection && !fs.existsSync(st.everGreenPath)) {
        if (dirtyFiles.length) return R('unevaluated', 'build-baseline-unknown', { runner: plan.runner, tail,
          messages: ['修改前构建状态未知，未将本次失败登记为历史失败。'] })
        saveBaseline(st, projectRoot, { failing: [], buildOnly: true, signature: sig(String(r.status)) })
        log(st, '构建失败（首红）— 登记构建基线并放行一次，后续构建失败将打回')
        return R('pass', 'build-failed-first', { runner: plan.runner,
          messages: ['构建失败（首次）已登记为已知状态；再次构建失败将打回，修复后基线自动清除'],
          tail })
      }
      log(st, '构建失败 — 打回')
      return R('block', 'build-failed', { runner: plan.runner, tail })
    }
  }
  // 构建成功：构建基线作废（否则测试红会被当成"新增"而无法建立测试基线）
  if (!strict && loadBaseline(st)?.buildOnly) {
    try { fs.unlinkSync(st.baselinePath) } catch {}
  }

  const exportBaseRef = context.committedEdit && context.obligationSince ? context.obligationSince : 'HEAD'
  const droppedExports = (!ci && !context.prepare && !context.feedbackOnly && dirtyFiles.length > 0 && context.commit)
    ? detectDroppedPublicExports(projectRoot, dirtyFiles, exportBaseRef)
    : []
  if (droppedExports.length > 0) {
    context.droppedExports = droppedExports
    if (gateMode === 'strict' && !context.taskId && !context.prepare) {
      return R('block', 'public-api-removed', {
        runner: plan.runner,
        droppedExports,
        messages: [`严格模式拦截：检测到公开导出接口被移除且未重新导出：${droppedExports.slice(0, 6).join('、')}`],
      })
    }
  }
  const expected = expectedTests(projectRoot, dirtyFiles, plan.runner)
  if (ci && context.replayFile && !expected.includes(context.replayFile)) expected.push(context.replayFile)

  // TIA：pytest/go/node-test 能把脏文件映射到测试目标；映射不全 → 安全侧全量（只多跑不漏跑）
  let testStep = plan.test
  const moduleRel = path.relative(context.workspace || projectRoot, projectRoot) || '.'
  const isMilestone = Boolean(context.explicitDelivery || context.committedEdit)
  const isSmartMode = gateMode === 'smart'
  const isStandardMode = gateMode === 'standard'
  const isStrictMode = gateMode === 'strict'
  // Explicit verification scope takes precedence over all speculative shortcuts.
  const requireFull = Boolean(full || context.taskId || context.entryChanged || isStrictMode || (isStandardMode && isMilestone))
  const isAutoStop = Boolean(!requireFull && !force && !ci && !context.prepare && !context.taskId && !isMilestone && !injectedPlan && !context.feedbackOnly)
  const isSmartMilestone = Boolean(isSmartMode && isMilestone && !full && !context.taskId && !ci && !context.prepare && !injectedPlan && !context.feedbackOnly)
  const lastRunForSelect = plan.runner === 'node-test' ? listRuns(context.workspace || projectRoot, { limit: 1 }).items[0] : null
  const allowBaseSelect = plan.runner !== 'node-test' ||
    Boolean(protection || fs.existsSync(st.everGreenPath) || lastRunForSelect?.reason === 'test-timeout')
  // 预计算精确内容哈希与防重复指纹（零冗余读盘），并支持复核全量已绿快照
  const fileHashes = (!ci && !context.prepare && !context.feedbackOnly && !injectedPlan)
    ? workspaceFileHashes(projectRoot, dirtyFiles)
    : null
  context.verifiedFiles = fileHashes
  context.treeDigest = (!ci && !context.prepare && !context.feedbackOnly && !injectedPlan)
    ? computeTreeDigest(projectRoot, { gitSnap: context.gitSnap })
    : null
  context.runtime = (fileHashes || context.taskId || context.prepare) ? runtimeKey(projectRoot) : null
  context.trackedConfigHash = context.runtime ? computeTrackedConfigHash(projectRoot, plan.runner) : null
  context.verifiedEnvKey = context.runtime
    ? workspaceEnvKey(plan, policy, protection, context.commit, context.runtime, context.trackedConfigHash)
    : null
  context.verifiedKey = (!ci && !context.prepare && !context.feedbackOnly && !injectedPlan)
    ? workspaceContentKey(projectRoot, dirtyFiles, plan, policy, protection, context.commit, fileHashes, context.verifiedEnvKey, context.treeDigest)
    : null

  // Prioritize warm runtime dependency graph (file-cache) over naive filename-stem plan.select
  // for Python runners so transitive imports are never missed.
  const preferWarmFileCache = Boolean(
    (isAutoStop || isSmartMilestone) &&
    !requireFull &&
    (plan.runner === 'pytest' || plan.runner === 'unittest') &&
    context.runtime &&
    context.trackedConfigHash
  )
  let precomputedCachePlan = null
  if (preferWarmFileCache) {
    try {
      const allTestFiles = discoverTestFiles(projectRoot, plan.runner)
      if (allTestFiles.length > 0) {
        const cp = planFromFileCache(projectRoot, plan.runner, {
          runtimeFingerprint: context.runtime,
          trackedConfigHash: context.trackedConfigHash,
          allTestFiles,
          budgetMs: Number.isFinite(backgroundHandoffThresholdMs()) ? backgroundHandoffThresholdMs() : slowSuiteThresholdMs(),
          dirtyFiles,
        })
        // Preempt naive filename-stem plan.select only when warm runtime dep graph
        // genuinely narrows to a subset AND doesn't skip an explicitly marked-dirty test file.
        const hasMarkedFreshTest = dirtyFiles.some(f => cp.freshFiles.includes(f))
        if (cp?.ready && cp.staleFiles.length > 0 && cp.staleFiles.length < cp.allTestFiles.length && !hasMarkedFreshTest) {
          precomputedCachePlan = cp
        }
      }
    } catch {}
  }

  const baseSelected = !isSmartMilestone && !isStrictMode && !context.feedbackOnly && !precomputedCachePlan && context.schedule.reason === 'unmapped' && allowBaseSelect && plan.select
    ? plan.select(projectRoot, dirtyFiles, context.gitSnap) : null
  const selected = baseSelected
  if (selected && selected.args) {
    context.schedule.reason = 'affected'
    testStep = { ...plan.test, ...(selected.cmd ? { cmd: selected.cmd } : {}), args: selected.args }
    selection = selected
    log(st, `TIA 选择跑测：${selected.note}`)
  }

  const canReuseVerified = Boolean(!requireFull && context.verifiedKey && !force && !ci && !context.prepare && !context.taskId &&
    !context.explicitDelivery && !context.feedbackOnly && !injectedPlan &&
    !fs.existsSync(st.markerPath))

  const isReusablePrevSummary = s => Boolean(s && (
    (s.testResult === 'passed' && (
      s.decision === 'pass' ||
      (s.decision === 'unevaluated' && s.scope === 'full' && (FULL_PASSED_DELIVERY_ESCALATIONS.has(s.reason) || s.reason === 'assertion-review')) ||
      (s.decision === 'block' && s.scope === 'full' && REUSABLE_PASSED_BLOCK_REASONS.has(s.reason))
    )) ||
    (s.decision === 'unevaluated' && s.scope === 'full' && REUSABLE_DETERMINISTIC_UNEVALUATED.has(s.reason)) ||
    (s.decision === 'block' && s.reason === 'frozen-test' && (s.testResult === 'passed' || s.testResult === 'not-run'))
  ))

  const makeReuseResult = prev => {
    if (prev.decision === 'pass') {
      return R('pass', 'verified-unchanged', {
        runner: plan.runner,
        reuseRunId: prev.id,
        messages: ['工作区内容与上次通过的验证完全一致（无新增改动），已跳过重复跑测。'],
      })
    }
    if (prev.decision === 'block') {
      return R('block', prev.reason, {
        duplicate: true,
        reused: true,
        repeatOf: prev.id,
        runId: prev.id,
        testResult: prev.testResult || 'passed',
        runner: plan.runner,
        reuseRunId: prev.id,
        ...(prev.protectedFile ? { protectedFile: prev.protectedFile } : {}),
        ...(prev.nextAction ? { nextAction: prev.nextAction } : {}),
        messages: [...(prev.messages || []), `工作区内容与上次检查完全一致（${prev.reason}，无新增改动），已跳过重复跑测。`],
      })
    }
    if (prev.decision === 'unevaluated' && REUSABLE_DETERMINISTIC_UNEVALUATED.has(prev.reason)) {
      return R('unevaluated', prev.reason, {
        duplicate: true,
        reused: true,
        repeatOf: prev.id,
        runId: prev.id,
        testResult: prev.testResult || 'unknown',
        runner: plan.runner,
        reuseRunId: prev.id,
        ...(prev.evidence ? { evidence: prev.evidence } : {}),
        ...(prev.missingCases ? { missingCases: prev.missingCases } : {}),
        ...(prev.nextAction ? { nextAction: prev.nextAction } : {}),
        messages: [...(prev.messages || []), `工作区内容与上次检查完全一致（${prev.reason}，无新增改动），已跳过重复全量跑测。`],
      })
    }
    return R('unevaluated', 'verified-unchanged', {
      duplicate: true,
      testResult: 'passed',
      runner: plan.runner,
      reuseRunId: prev.id,
      priorReason: prev.reason,
      messages: [`工作区内容与上次全量通过的检查完全一致（${prev.reason}，无新增改动），已跳过重复全量跑测。`],
    })
  }

  // 互斥检查：同一项目已有匹配当前改动的后台/并发运行中 → 立即跳过重复启动
  if (!force && !ci && !context.prepare && !context.taskId && !injectedPlan && !context.feedbackOnly) {
    const activeRun = findActiveRun(projectRoot)
    if (activeRun && ((activeRun.verifiedKey && context.verifiedKey && activeRun.verifiedKey === context.verifiedKey) ||
      (activeRun.scope === 'full' && !fs.existsSync(st.markerPath)))) {
      return R('unevaluated', 'run-in-progress', {
        duplicate: true,
        runner: plan.runner,
        activeRun: { owner: activeRun.owner, pid: activeRun.pid, scope: activeRun.scope, startedAt: activeRun.startedAt },
        messages: ['当前改动的测试已在后台运行中，已跳过重复启动。'],
      })
    }
  }

  // 快路径：检查最近 5 条运行记录中是否存在匹配内容指纹 / 树摘要且满足当前模式要求的已绿快照
  const staleMarkerAllowed = !canReuseVerified && !requireFull && context.verifiedKey && !force && !ci && !context.prepare &&
    !context.taskId && !context.explicitDelivery && !context.feedbackOnly && !injectedPlan && fs.existsSync(st.markerPath)
  const allowDeterministicReuse = Boolean(context.verifiedKey && !force && !ci && !context.prepare &&
    !context.taskId && !context.explicitDelivery && !context.feedbackOnly && !injectedPlan)
  const reuseModeSatisfied = prev => {
    if (!prev) return false
    const prevScope = prev.scope
    const prevMode = prev.verifiedGateMode || prev.policy?.values?.gateMode || 'smart'
    if (gateMode === 'strict') return prevScope === 'full' && (prevMode === 'strict' || prev.policy?.strict === true)
    if (gateMode === 'standard') return prevScope === 'full'
    return prevScope === 'full' || prev.schedule?.reason === 'smart-milestone-closure' || prev.reason === 'frozen-test'
  }
  if (canReuseVerified || staleMarkerAllowed || allowDeterministicReuse || (context.committedEdit && context.treeDigest && !force && !ci && !context.prepare && !context.taskId && !injectedPlan)) {
    const recentSummaries = listRuns(context.workspace || projectRoot, { limit: 5 }).items || []
    for (const prevSummary of recentSummaries) {
      const eligibleSummary = canReuseVerified || (context.committedEdit && context.treeDigest)
        ? (isReusablePrevSummary(prevSummary) && (prevSummary.scope === 'full' || prevSummary.reason === 'frozen-test' || (gateMode === 'smart' && prevSummary.schedule?.reason === 'smart-milestone-closure')))
        : ((staleMarkerAllowed && prevSummary?.decision === 'block' && REUSABLE_PASSED_BLOCK_REASONS.has(prevSummary?.reason) &&
            ((prevSummary.scope === 'full' && prevSummary.testResult === 'passed') ||
             (prevSummary.reason === 'frozen-test' && (prevSummary.testResult === 'passed' || prevSummary.testResult === 'not-run')))) ||
           (allowDeterministicReuse && prevSummary?.decision === 'unevaluated' && prevSummary?.scope === 'full' && REUSABLE_DETERMINISTIC_UNEVALUATED.has(prevSummary?.reason)))
      if (!eligibleSummary) continue
      let prev = null
      try { prev = runDetail(context.workspace || projectRoot, prevSummary.id) } catch {}
      if (!prev || prev.module !== moduleRel) continue
      const treeMatched = Boolean(
        context.treeDigest &&
        prev.verifiedTreeDigest &&
        prev.verifiedTreeDigest === context.treeDigest &&
        prev.runner === plan.runner &&
        (!context.verifiedEnvKey || !prev.verifiedEnvKey || prev.verifiedEnvKey === context.verifiedEnvKey) &&
        reuseModeSatisfied(prev)
      )
      const sameBgCardFiles = (() => {
        const bgReusable = prev?.testResult === 'passed' ||
          (prev?.decision === 'unevaluated' && REUSABLE_DETERMINISTIC_UNEVALUATED.has(prev?.reason))
        if (!(prev?.trigger === 'background-card' && prev?.scope === 'full' && bgReusable &&
          prev?.commit === context.commit && prev?.runner === plan.runner && prev?.module === moduleRel &&
          prev?.verifiedFiles && fileHashes)) return false
        if ((prev.protection?.id || null) !== (protection?.id || null)) return false
        if (context.verifiedEnvKey && prev.verifiedEnvKey && prev.verifiedEnvKey !== context.verifiedEnvKey) return false
        if ((prev.policy?.values?.gateMode || 'smart') !== gateMode) return false
        const prevFiles = prev.verifiedFiles
        if (typeof prevFiles !== 'object' || Array.isArray(prevFiles)) return false
        for (const rel of dirtyFiles) {
          if (!Object.hasOwn(prevFiles, rel) || prevFiles[rel] !== fileHashes[rel]) return false
        }
        const extra = Object.keys(prevFiles).filter(f => !Object.hasOwn(fileHashes, f))
        if (extra.length > 0) {
          const extraHashes = workspaceFileHashes(projectRoot, extra)
          if (!extraHashes) return false
          for (const rel of extra) {
            if (extraHashes[rel] !== prevFiles[rel]) return false
          }
        }
        return true
      })()
      if (
        prev?.verifiedKey === context.verifiedKey ||
        treeMatched ||
        matchesFullVerifiedSnapshot(projectRoot, dirtyFiles, fileHashes, context.verifiedEnvKey, prev) ||
        sameBgCardFiles
      ) {
        if (context.committedEdit && treeMatched) {
          clearMarker()
          context.finishEdit?.()
        }
        return makeReuseResult(prev)
      }
    }
  }

  // 若存在同 commit / 同基线 / 同模块的全量已绿快照，计算本次增量变动 deltaFiles，避免旧已验核心文件拖累新小改动
  let prevFullRun = null
  let deltaFiles = null
  if (!ci && !context.prepare && !context.feedbackOnly && !injectedPlan && fileHashes) {
    try {
      const recent = listRuns(context.workspace || projectRoot, { limit: 10 }).items || []
      const candidate = recent.find(r =>
        (r.module || '.') === moduleRel &&
        r.scope === 'full' &&
        r.testResult === 'passed' &&
        (r.decision === 'pass' ||
          (r.decision === 'unevaluated' && (FULL_PASSED_DELIVERY_ESCALATIONS.has(r.reason) || r.reason === 'assertion-review')) ||
          (r.decision === 'block' && REUSABLE_PASSED_BLOCK_REASONS.has(r.reason))))
      if (candidate?.id) {
        prevFullRun = runDetail(context.workspace || projectRoot, candidate.id)
        if (context.verifiedEnvKey && context.verifiedEnvKey===prevFullRun.verifiedEnvKey) deltaFiles = computeIncrementalDelta(dirtyFiles, fileHashes, prevFullRun, {
          commit: context.commit, moduleRel, runner: plan.runner, protection, verifiedEnvKey: context.verifiedEnvKey,
        })
      }
    } catch {}
  }
  const activeSeedFiles = deltaFiles || dirtyFiles
  const effectiveRisk = deltaFiles ? riskReason(deltaFiles, projectRoot, riskBaseRef) : risk

  // Pillar 2：仅新增独立测试文件（零生产代码、零已有测试改动）→ 自动快验新用例，不触发无关全量回归
  if (!selection && isAutoStop && context.check?.issue !== 'frozen-test') {
    const newTests = isNewTestsOnly(projectRoot, dirtyFiles, context.gitSnap, plan, protection,
      deltaFiles && prevFullRun?.verifiedFiles
        ? { baseVerifiedFiles: prevFullRun.verifiedFiles, currentHashes: fileHashes, deltaFiles }
        : undefined)
    if (newTests?.length) {
      const ntSel = plan.runner === 'node-test'
        ? { cmd: process.execPath, args: ['--test', ...newTests.map(f => './' + f)], targets: newTests, note: `${newTests.length} 个新增独立测试` }
        : plan.runner === 'unittest'
          ? { args: [...plan.test.args, '--', ...newTests], targets: newTests, note: `${newTests.length} 个新增独立测试` }
          : { args: ['-m', 'pytest', '-vv', '--no-header', '-rf', '--', ...newTests], targets: newTests, note: `${newTests.length} 个新增独立测试` }
      selection = ntSel
      testStep = { ...plan.test, ...(ntSel.cmd ? { cmd: ntSel.cmd } : {}), args: ntSel.args }
      context.schedule.reason = 'new-tests-only'
      context.adaptiveFallback = true
      context.smartSubset = true
      log(st, `智能调度（new-tests-only）：${ntSel.note}`)
    }
  }

  // Pillar 4：按文件运行时依赖图 + 内容寻址缓存（file-cache-v1.json）作为单一事实来源
  const fullMs = (!ci && !context.prepare && !context.feedbackOnly && !injectedPlan)
    ? typicalFullDurationMs(context.workspace || projectRoot, moduleRel)
    : null
  const isSlowSuite = fullMs !== null && fullMs >= slowSuiteThresholdMs()
  const bgThreshold = backgroundHandoffThresholdMs()
  const rerunThreshold = Math.min(slowSuiteThresholdMs(), bgThreshold)

  let cachePlan = precomputedCachePlan
  const canUseFileCache = Boolean(
    !cachePlan &&
    !selection &&
    (isAutoStop || isSmartMilestone) &&
    !requireFull &&
    ['node-test', 'unittest', 'pytest'].includes(plan.runner) &&
    (plan.runner !== 'node-test' || isSafeNodeSubsetEntry(projectRoot)) &&
    context.runtime &&
    context.trackedConfigHash &&
    (!context.delivery || (isSmartMilestone && context.check?.issue !== 'frozen-test') || (context.check?.issue !== 'frozen-test' && (!context.explicitDelivery || context.check?.issue !== 'new-test-required')))
  )
  if (canUseFileCache) {
    try {
      const allTestFiles = discoverTestFiles(projectRoot, plan.runner)
      if (allTestFiles.length > 0) {
        cachePlan = planFromFileCache(projectRoot, plan.runner, {
          runtimeFingerprint: context.runtime,
          trackedConfigHash: context.trackedConfigHash,
          allTestFiles,
          budgetMs: Number.isFinite(bgThreshold) ? bgThreshold : slowSuiteThresholdMs(),
          dirtyFiles,
        })
      }
    } catch { cachePlan = null }
  }

  // 智能模式里程碑：6 条硬安全红线校验；全部通过则跑 100% staleFiles 闭环（绝不截断），否则安全升档全量
  if (!selection && isSmartMilestone) {
    const knownDeps = cachePlan?.knownDeps || new Set()
    const allTestSet = new Set(cachePlan?.allTestFiles || [])
    const hasUntrackedNonCodeAsset = dirtyFiles.some(f =>
      !isNonTriggerDoc(f) && !isIgnorableUntrackedFile(f) && !knownDeps.has(f) && !allTestSet.has(f) &&
      !/\.(?:[cm]?js|jsx|[cm]?ts|tsx|py)$/i.test(f)
    )
    const milestoneDecision = planSmartMilestone({
      protection,
      cachePlan,
      runner: plan.runner,
      safeSubsetEntry: plan.runner !== 'node-test' || isSafeNodeSubsetEntry(projectRoot),
      entryChanged: Boolean(context.entryChanged),
      effectiveRisk: risk,
      droppedExports,
      hasUntrackedNonCodeAsset,
      frozenTest: context.check?.issue === 'frozen-test',
      checkIssue: context.check?.issue || null,
      dirtyFiles,
      isNonTriggerDoc,
      isTestFile: f => NS_TEST_JS.test(f.split('/').pop() || '') || NS_TEST_PY.test(f.split('/').pop() || ''),
    })
    const buildMilestoneSel = (targets, note) => plan.runner === 'node-test'
      ? { cmd: process.execPath, args: ['--test', ...targets.map(f => './' + f)], targets, note }
      : plan.runner === 'pytest'
        ? { args: ['-m', 'pytest', '-vv', '--no-header', '-rf', '--', ...targets], targets, note }
        : { args: [...plan.test.args, '--', ...targets], targets, note }
    if (milestoneDecision.action === 'reuse') {
      clearMarker()
      context.finishEdit?.()
      return R('pass', 'verified-unchanged', {
        duplicate: true,
        runner: plan.runner,
        messages: [`智能里程碑校验通过：所有 ${(cachePlan?.freshFiles || []).length} 个测试文件的依赖内容、环境与配置均未变化（file-cache 闭环命中），已跳过重复跑测。`],
      })
    }
    if (milestoneDecision.action === 'closure' && milestoneDecision.targets?.length) {
      const note = `智能里程碑闭环：${milestoneDecision.targets.length}/${cachePlan.allTestFiles.length} 个受影响测试（100% 闭环执行，无预算截断）`
      const sel = buildMilestoneSel(milestoneDecision.targets, note)
      selection = sel
      testStep = { ...plan.test, ...(sel.cmd ? { cmd: sel.cmd } : {}), args: sel.args }
      context.schedule.reason = 'smart-milestone-closure'
      context.adaptiveFallback = true
      context.smartSubset = true
      log(st, `智能调度（smart-milestone-closure）：${note}`)
    } else {
      context.schedule.escalationReason = milestoneDecision.escalationReason
      log(st, `智能里程碑升档全量（${milestoneDecision.escalationReason}）`)
    }
  }

  if (!selection && !isSmartMilestone && cachePlan?.ready) {
    const { staleFiles, freshFiles, allTestFiles, budgetedFiles, estimatedMs, configChanged } = cachePlan
    const knownDeps = cachePlan.knownDeps || new Set()
    const hasUntrackedNonCodeAsset = dirtyFiles.some(f =>
      !isNonTriggerDoc(f) &&
      !isIgnorableUntrackedFile(f) &&
      !knownDeps.has(f) &&
      !allTestFiles.includes(f) &&
      !/\.(?:[cm]?js|jsx|[cm]?ts|tsx|py)$/i.test(f)
    )
    const buildFileSel = (targets, note) => plan.runner === 'node-test'
      ? { cmd: process.execPath, args: ['--test', ...targets.map(f => './' + f)], targets, note }
      : plan.runner === 'pytest'
        ? { args: ['-m', 'pytest', '-vv', '--no-header', '-rf', '--', ...targets], targets, note }
        : { args: [...plan.test.args, '--', ...targets], targets, note }
    if (staleFiles.length === 0 && !hasUntrackedNonCodeAsset) {
      if (context.delivery && context.check?.issue && context.check.issue !== 'frozen-test' && (context.explicitDelivery || !['new-test-required', 'additive-tests-only', 'baseline-required', 'missing-revision'].includes(context.check.issue))) {
        return R('unevaluated', 'verified-unchanged', {
          duplicate: true,
          testResult: 'passed',
          runner: plan.runner,
          priorReason: context.check.issue,
          messages: [`所有 ${freshFiles.length} 个测试文件的运行时依赖内容、环境与配置均未变化（file-cache 命中），已跳过重复跑测。`],
        })
      }
      return R('pass', 'verified-unchanged', {
        duplicate: true,
        runner: plan.runner,
        messages: [`所有 ${freshFiles.length} 个测试文件的运行时依赖内容、环境与配置均未变化（file-cache 命中），已跳过重复跑测。`],
      })
    }
    if (staleFiles.length === 0 && hasUntrackedNonCodeAsset) {
      log(st, '检测到未纳入运行时依赖图的非代码资产变更，已跳过 file-cache 复用')
    } else {
      const withinBlastRadius = staleFiles.length < allTestFiles.length &&
        (allTestFiles.length <= 2 || staleFiles.length / allTestFiles.length < 0.7)
      const effectiveStaleMs = Math.max(estimatedMs, Math.round((fullMs || 0) * (staleFiles.length / allTestFiles.length)))
      let effectiveBudgeted = budgetedFiles
      if (isSlowSuite && effectiveStaleMs > bgThreshold && !configChanged && Number.isFinite(bgThreshold) &&
          effectiveBudgeted.length >= staleFiles.length && staleFiles.length > 1) {
        const scale = effectiveStaleMs / Math.max(1, estimatedMs)
        const estOne = typeof cachePlan.estimateFileMs === 'function'
          ? cachePlan.estimateFileMs
          : (() => Math.max(50, cachePlan.serialEstimatedMs && staleFiles.length ? Math.round(cachePlan.serialEstimatedMs / staleFiles.length) : 1500))
        effectiveBudgeted = sliceBudget(staleFiles, cachePlan.staleReasons || {}, f => Math.max(1, Math.ceil(estOne(f) * scale)), cachePlan.parallelism || 1, bgThreshold, 8).budgetedFiles
      }
      if (withinBlastRadius && (!isSlowSuite || effectiveStaleMs <= bgThreshold)) {
        const note = `依赖缓存命中：${staleFiles.length}/${allTestFiles.length} 个受影响测试（跳过 ${freshFiles.length} 个未变）`
        const sel = buildFileSel(staleFiles, note)
        selection = sel
        testStep = { ...plan.test, ...(sel.cmd ? { cmd: sel.cmd } : {}), args: sel.args }
        context.schedule.reason = (isSlowSuite && !effectiveRisk && deltaFiles) ? 'smart-slow-suite' : 'file-cache-affected'
        context.adaptiveFallback = true
        context.smartSubset = true
        log(st, `智能调度（${context.schedule.reason}）：${note}`)
      } else if (isSmartMode && isSlowSuite && effectiveStaleMs > bgThreshold && !configChanged &&
                 effectiveBudgeted.length > 0 && effectiveBudgeted.length < staleFiles.length && effectiveBudgeted.length <= 8) {
        const note = `预算优先快验：${effectiveBudgeted.length}/${staleFiles.length} 个高优受影响测试`
        const sel = buildFileSel(effectiveBudgeted, note)
        selection = sel
        testStep = { ...plan.test, ...(sel.cmd ? { cmd: sel.cmd } : {}), args: sel.args }
        context.schedule.reason = 'file-cache-budgeted'
        context.adaptiveFallback = true
        context.smartSubset = true
        log(st, `智能调度（file-cache-budgeted）：${note}`)
      }
    }
  }

  // 冷缓存回退（!cachePlan?.ready）：仅在智能模式尚无按文件依赖缓存时启用静态直接关联/核心单测快验
  if (!selection && !cachePlan?.ready && isAutoStop && isSmartMode && isSlowSuite && !effectiveRisk &&
      Boolean(protection || fs.existsSync(st.everGreenPath)) &&
      (!context.delivery || (isSmartMilestone && context.check?.issue !== 'frozen-test') || (context.check?.issue !== 'frozen-test' && (!context.explicitDelivery || context.check?.issue !== 'new-test-required')))) {
    const baseDirect = plan.runner === 'node-test'
      ? collectSmartNodeTargets(projectRoot, activeSeedFiles, { mode: 'direct', maxRatio: 0.45, requireAllCovered: true, gitSnap: context.gitSnap })
      : (plan.runner === 'pytest' || plan.runner === 'unittest') ? plan.select?.(projectRoot, activeSeedFiles) : null
    const smartDirect = baseDirect
    if (smartDirect?.args) {
      selection = smartDirect
      testStep = { ...plan.test, ...(smartDirect.cmd ? { cmd: smartDirect.cmd } : {}), args: smartDirect.args }
      context.schedule.reason = 'smart-slow-suite'
      context.adaptiveFallback = true
      context.smartSubset = true
      log(st, `智能调度（smart-slow-suite）：${smartDirect.note}`)
    }
  }

  // 冷缓存回退（!cachePlan?.ready）：智能模式慢套件核心模块日常编辑 → 优先跑匹配的核心单测快验
  if (!selection && !cachePlan?.ready && isAutoStop && isSmartMode && fullMs !== null && fullMs >= rerunThreshold &&
      Boolean(protection || fs.existsSync(st.everGreenPath)) &&
      (!context.delivery || (isSmartMilestone && context.check?.issue !== 'frozen-test') || (context.check?.issue !== 'frozen-test' && (!context.explicitDelivery || context.check?.issue !== 'new-test-required')))) {
    const markedList = marker ? marker.split('\n').filter(Boolean) : []
    const smokeSeed = deltaFiles?.length
      ? deltaFiles
      : markedList.length
        ? markedList
        : (dirtyFiles.length <= 8 ? dirtyFiles : [])
    if (smokeSeed.length && riskReason(smokeSeed, projectRoot, riskBaseRef) !== 'shared-config') {
      const smokeSel = plan.runner === 'node-test' && isSafeNodeSubsetEntry(projectRoot)
        ? collectSmartNodeTargets(projectRoot, smokeSeed, { mode: 'unit-smoke', gitSnap: context.gitSnap })
        : (plan.runner === 'pytest' || plan.runner === 'unittest')
          ? plan.select?.(projectRoot, smokeSeed, context.gitSnap)
          : null
      if (smokeSel?.args) {
        selection = smokeSel
        testStep = { ...plan.test, ...(smokeSel.cmd ? { cmd: smokeSel.cmd } : {}), args: smokeSel.args }
        context.schedule.reason = 'smart-hub-smoke'
        context.adaptiveFallback = true
        context.smartSubset = true
        log(st, `智能调度（smart-hub-smoke）：${smokeSel.note}`)
      }
    }
  }

  // Pillar 1：子集防重复指纹（若本次选测与上次已通过的子集范围及全部内容哈希一致 → 跳过重复跑测）
  if (canReuseVerified && selection?.targets) {
    const prevSummary = listRuns(context.workspace || projectRoot, { limit: 1 }).items[0]
    if (isReusablePrevSummary(prevSummary)) {
      let prev = null
      try { prev = runDetail(context.workspace || projectRoot, prevSummary.id) } catch {}
      const selTargets = [...selection.targets].sort()
      const prevTargets = Array.isArray(prev?.verifiedTargets) ? [...prev.verifiedTargets].sort() : null
      const covered = prev?.scope === 'full' ||
        (prev?.scope === 'subset' && prevTargets &&
          selTargets.length === prevTargets.length && selTargets.every((t, i) => t === prevTargets[i]))
      if (prev?.module === moduleRel && prev?.verifiedKey === context.verifiedKey && covered) {
        return makeReuseResult(prev)
      }
    }
  }

  // 建议性测试卫生与重复重叠检查（绝不改变门禁 verdict）
  collectAdvisoryHygiene(projectRoot, dirtyFiles, plan, context, { ci })

  // frozen-test 前置快路径：命中受保护测试修改时优先只跑该冻结文件或立即拦截，避免先白等 10 分钟全量
  if (context.check?.issue === 'frozen-test' && !force && !ci && !context.prepare && !context.taskId && !requireFull && !injectedPlan && !context.feedbackOnly) {
    const file = context.check.file
    const frozenFiles = (Array.isArray(context.check.frozenFiles) && context.check.frozenFiles.length
      ? context.check.frozenFiles
      : (file ? [file] : [])).filter(Boolean)
    const existingFrozen = frozenFiles.filter(f => {
      try { return fs.existsSync(path.join(projectRoot, f)) } catch { return false }
    })
    const canSubsetFrozen = (plan.runner === 'node-test' && isSafeNodeSubsetEntry(projectRoot)) ||
      plan.runner === 'pytest' || plan.runner === 'unittest'
    const allForFrozen = canSubsetFrozen ? discoverTestFiles(projectRoot, plan.runner) : []
    let frozenEstMs = null
    if (existingFrozen.length > 0 && ['node-test', 'unittest', 'pytest'].includes(plan.runner)) {
      try {
        const fc = loadFileCache(projectRoot, plan.runner)
        let sum = 0, seenAny = false
        for (const f of existingFrozen) {
          const d = fc?.files?.[f]?.durationMs
          if (typeof d === 'number' && Number.isFinite(d) && d >= 0) { sum += d; seenAny = true }
        }
        if (seenAny) frozenEstMs = sum
      } catch {}
    }
    const fastBlock = existingFrozen.length === 0 ||
      (isSlowSuite && !canSubsetFrozen) ||
      (isSlowSuite && frozenEstMs !== null && Number.isFinite(bgThreshold) && frozenEstMs > bgThreshold)
    if (fastBlock) {
      const hint = file
        ? `请恢复受保护测试文件 ${file}，并在独立新测试文件中补充测试。`
        : '请恢复受保护测试文件，并在独立新测试文件中补充测试。'
      return R('block', 'frozen-test', {
        runner: plan.runner,
        ...(file ? { protectedFile: file } : {}),
        nextAction: { action: 'restore-protected-test', ...(file ? { file } : {}), hint, askPrompt: buildHumanDecisionPrompt('frozen-test', { file, failingCount: 0, testResult: 'not-run' }) },
        testResult: 'not-run',
        failing: [],
        messages: [file ? `受保护测试发生变化（${file}），已前置拦截（未执行全量测试）；请恢复原测试或确认后定向更新基线。` : '受保护测试发生变化，已前置拦截（未执行全量测试）；请保留原测试并在独立文件补测。'],
      })
    }
    if (canSubsetFrozen && existingFrozen.length > 0 && allForFrozen.length > 0 && existingFrozen.length < allForFrozen.length) {
      const frozenSel = plan.runner === 'node-test'
        ? { cmd: process.execPath, args: ['--test', ...existingFrozen.map(f => './' + f)], targets: existingFrozen, note: `冻结测试前置快检：${existingFrozen.length} 个文件` }
        : plan.runner === 'pytest'
          ? { args: ['-m', 'pytest', '-vv', '--no-header', '-rf', '--', ...existingFrozen], targets: existingFrozen, note: `冻结测试前置快检：${existingFrozen.length} 个文件` }
          : { args: [...plan.test.args, '--', ...existingFrozen], targets: existingFrozen, note: `冻结测试前置快检：${existingFrozen.length} 个文件` }
      selection = frozenSel
      testStep = { ...plan.test, ...(frozenSel.cmd ? { cmd: frozenSel.cmd } : {}), args: frozenSel.args }
      context.schedule.reason = 'frozen-test-preflight'
      log(st, `frozen-test 前置快检：仅跑 ${existingFrozen.join(', ')}（跳过无关 ${allForFrozen.length - existingFrozen.length} 个文件）`)
    }
  }

  // 静态 Fail-Fast：命名明显不可被默认运行器发现且未被任何脚本引用的测试文件，在拉起全量或后台交接前立即阻断
  if (!ci && !context.prepare && !context.taskId && !injectedPlan && !context.feedbackOnly &&
      ['node-test', 'pytest'].includes(plan.runner) && expected.length > 0) {
    const defaultExplicit = plan.runner === 'node-test' ? explicitSuiteFiles(projectRoot, { onlyDefault: true }) : new Set()
    const staticUndiscovered = expected.filter(f => {
      const norm = f.replace(/\\/g, '/')
      const base = path.posix.basename(norm)
      return plan.runner === 'node-test'
        ? (!NS_TEST_JS.test(base) && !defaultExplicit.has(norm))
        : !NS_TEST_PY.test(base)
    })
    if (staticUndiscovered.length > 0) {
      evidence = { total: null, skipped: 0, missing: staticUndiscovered }
      const hasTemp = staticUndiscovered.some(f => TEMP_PROBE_FILE.test(f))
      const hint = hasTemp
        ? `请删除或移出 tests/ 中的临时探针/调试脚本（${staticUndiscovered.slice(0, 3).join(', ')}），或改名为 *.test.* 后重跑。`
        : `请将未被发现的文件（${staticUndiscovered.slice(0, 3).join(', ')}）改名为测试框架可识别的文件名或移出 tests/ 后重跑。`
      return R('unevaluated', 'tests-not-discovered', {
        runner: plan.runner,
        scope: 'full',
        testResult: 'unknown',
        evidence,
        messages: [`无法确认测试结果（tests-not-discovered），缺少执行证据：${staticUndiscovered.join(', ')}；${hint}`],
        nextAction: { action: hasTemp ? 'remove-or-rename-temp-tests' : 'fix-test-discovery', files: staticUndiscovered.slice(0, 10), hint },
      })
    }
  }

  // 非阻塞移交：自动收工遇到重型全量测试时，交由宿主原生后台任务卡执行，不阻塞对话结束
  const estimatedTotalForHandoff = (context.allowBackgroundHandoff && !selection)
    ? estimateExpectedTotal(projectRoot, context.workspace || projectRoot, protection, selection, expected)
    : null
  const shouldHandoff = Boolean(
    context.allowBackgroundHandoff &&
    !force && !ci && !context.prepare && !context.taskId && !context.feedbackOnly && !injectedPlan &&
    !selection &&
    Number.isFinite(bgThreshold) &&
    ((fullMs !== null && fullMs >= bgThreshold) || (fullMs === null && estimatedTotalForHandoff !== null && estimatedTotalForHandoff >= 80))
  )
  if (shouldHandoff) {
    const isMilestoneFull = Boolean(
      isMilestone ||
      isStandardMode ||
      isStrictMode ||
      process.env.E2E_SUITE_AUTO_BG_FULL === '1'
    )
    if (!isMilestoneFull) {
      return R('unevaluated', 'deferred-full-run', {
        runner: plan.runner,
        scope: 'none',
        estimatedMs: fullMs,
        estimatedTotal: estimatedTotalForHandoff,
        messages: [`本次改动影响面较广且完整测试预计约 ${fullMs ? Math.round(fullMs / 1000) + ' 秒' : estimatedTotalForHandoff + ' 项'}，日常编辑已暂缓自动全量；提交代码、执行 task_verify 或手动运行 project_run 时将自动通过后台任务卡执行完整回归。`],
      })
    }
    return R('unevaluated', 'background-handoff', {
      runner: plan.runner,
      scope: 'full',
      estimatedMs: fullMs,
      estimatedTotal: estimatedTotalForHandoff,
      verifiedKey: context.verifiedKey || null,
      handoff: {
        cliPath: CLI_PATH,
        projectRoot,
        args: ['run', projectRoot, '--full', '--stream'],
        estimatedSec: fullMs ? Math.round(fullMs / 1000) : null,
      },
      messages: [`本次改动需要运行完整测试（${fullMs ? `预计约 ${Math.round(fullMs / 1000)} 秒` : `约 ${estimatedTotalForHandoff} 项`}），将交由会话原生后台任务卡执行以避免阻塞对话。`],
    })
  }

  // 首跑、补全和重跑使用相同的执行证据与异常检查。
  const diffChangedLines = (!ci && !context.prepare && !context.feedbackOnly && dirtyFiles.length > 0 && context.commit &&
    ['node-test', 'pytest', 'unittest'].includes(plan.runner))
    ? collectGitDiffChangedLines(projectRoot, 'HEAD')
    : null
  function attempt(step) {
    const execute = env => executeStep(step, (context.prepare || context.taskId) && (plan.runner === 'pytest' || plan.runner === 'unittest') ? { PYTHONDONTWRITEBYTECODE: '1', ...env } : env)
    const progressId = process.env.E2E_RUN_OWNER || crypto.randomUUID()
    const runProgressBase = {
      active: true,
      startedAt: new Date(context.startedAt || Date.now()).toISOString(),
      runner: plan.runner,
      scope: selection ? 'subset' : 'full',
      verifiedKey: context.verifiedKey || null,
      commit: context.commit || null,
      expectedTotal: estimateExpectedTotal(projectRoot, context.workspace || projectRoot, protection, selection, expected),
      cancellable: process.env.E2E_RUN_CANCELLABLE === '1',
    }
    let result
    if (plan.runner === 'node-test') {
      const hasMethodProbe = Boolean((context.check?.targets || context.methods)?.length)
      const outerGateCov = Boolean(process.env.NODE_V8_COVERAGE && process.env.E2E_GATE_OWN_CHILD_COV &&
        process.env.NODE_V8_COVERAGE === process.env.E2E_GATE_OWN_CHILD_COV)
      try {
        result = observeMethods(plan.runner, context.check?.targets || context.methods, env =>
          observeNode(extra => execute({ ...env, ...extra }), !!context.replayFile, {
            projectRoot,
            skipV8Coverage: hasMethodProbe || Boolean(process.env.NODE_V8_COVERAGE && !outerGateCov),
            changedLinesByFile: diffChangedLines,
            onTrace: casesFile => writeRunningProgress(projectRoot, { ...runProgressBase, casesFile },progressId),
          }), context.check?.testFiles)
      } finally {
        clearRunningProgress(projectRoot,progressId)
      }
    } else if (plan.runner === 'unittest') {
      try {
        result = observeMethods(plan.runner, context.check?.targets || context.methods, env =>
          observeUnittest(extra => execute({ ...env, ...extra }), {
            projectRoot,
            changedLinesByFile: diffChangedLines,
            onTrace: casesFile => writeRunningProgress(projectRoot, { ...runProgressBase, casesFile }, progressId),
          }), context.check?.testFiles)
      } finally {
        clearRunningProgress(projectRoot, progressId)
      }
    } else if (plan.runner === 'pytest') {
      const hasMethodProbe = Boolean((context.check?.targets || context.methods)?.length)
      if (hasMethodProbe) writeRunningProgress(projectRoot, runProgressBase, progressId)
      try {
        result = observeMethods(plan.runner, context.check?.targets || context.methods, env =>
          observePytest(extra => execute({ ...env, ...extra }), {
            projectRoot,
            skipDeps: hasMethodProbe,
            baseEnv: env,
            changedLinesByFile: diffChangedLines,
            onTrace: casesFile => writeRunningProgress(projectRoot, { ...runProgressBase, casesFile }, progressId),
          }), context.check?.testFiles)
      } finally {
        clearRunningProgress(projectRoot, progressId)
      }
    } else {
      writeRunningProgress(projectRoot, runProgressBase,progressId)
      try {
        result = observeMethods(plan.runner, context.check?.targets || context.methods, env => execute(env), context.check?.testFiles)
      } finally {
        clearRunningProgress(projectRoot,progressId)
      }
    }
    const out = (result.stdout || '') + '\n' + (result.stderr || '')
    const failure = spawnFailure(result)
    const targets = context.check?.files ? [...new Set([...expected,...context.check.files])] : expected
    const { evidence: observed, issue } = checkEvidence(projectRoot, plan.runner, result, out, selection?.targets || targets)
    evidence = observed
    const caseEvents = (plan.runner === 'node-test' || plan.runner === 'unittest') ? result.caseEvents : undefined
    const parsedFailRows = (plan.parse?.(out) || [])
    const names = (caseEvents && caseEvents.length)
      ? observedFailureNames(plan.runner, out, caseEvents, result.status)
      : [...new Set(parsedFailRows.map(x => x.name))]
    const failingFileSet = new Set()
    const rootAbs = path.resolve(projectRoot)
    const addFailFile = rawFile => {
      if (!rawFile || typeof rawFile !== 'string') return
      const rel = path.isAbsolute(rawFile)
        ? path.relative(rootAbs, rawFile).replaceAll('\\', '/')
        : rawFile.replaceAll('\\', '/').replace(/^\.\//, '')
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) failingFileSet.add(rel)
    }
    if (caseEvents?.length) {
      for (const ev of caseEvents) {
        if (ev?.outcome === 'failing' && ev.file) addFailFile(ev.file)
      }
    }
    if (!failingFileSet.size && plan.runner === 'pytest') {
      for (const row of parsedFailRows) {
        if (row?.file) addFailFile(row.file)
      }
    }
    const failingFiles = [...failingFileSet].sort()
    if (failingFiles.length) context.failingFiles = failingFiles
    const failedCount = plan.failCount?.(out) ?? null
    const parseIncomplete = failedCount !== null && failedCount > names.length
    const toolError = failure || result.signal || result.status === null ||
      (plan.runner === 'pytest' && [2, 3, 4].includes(result.status))
    const problem = failure?.kind === 'timeout' ? 'test-timeout'
      : failure?.kind === 'output-overflow' ? 'test-output-overflow'
      : failure?.kind === 'spawn-error' ? 'test-spawn-error'
      : failure ? 'test-tool-missing'
      : toolError ? 'runner-error' : issue ||
      (result.status === 0 && (names.length || failedCount > 0) ? 'inconsistent-result' : null)
    if (result.timing?.startupMs != null) {
      for (const key of ['startupMs','workersMs','drainMs']) count(key,result.timing[key])
    }
    count(selection?'subsetRuns':'fullRuns')
    if (result.fileDeps && typeof result.fileDeps === 'object') {
      context.fileDeps = Object.assign(context.fileDeps || Object.create(null), result.fileDeps)
    }
    if (result.fileDurations && typeof result.fileDurations === 'object') {
      context.fileDurations = Object.assign(context.fileDurations || Object.create(null), result.fileDurations)
    }
    if (result.diffCoverage && typeof result.diffCoverage === 'object') {
      context.diffCoverage = result.diffCoverage
    }
    if (Array.isArray(result.truncatedFiles) && result.truncatedFiles.length) {
      const prevTrunc = new Set(context.truncatedFiles || [])
      for (const f of result.truncatedFiles) prevTrunc.add(f)
      context.truncatedFiles = [...prevTrunc]
    }
    if (Array.isArray(result.files) && result.files.length) {
      const prevFiles = new Set(context.executedFiles || [])
      for (const f of result.files) prevFiles.add(f)
      context.executedFiles = [...prevFiles]
    }
    const cacheCaseEvents = plan.runner === 'pytest' ? result.caseEvents : caseEvents
    if (Array.isArray(cacheCaseEvents) && cacheCaseEvents.length) {
      context.lastCaseEvents = cacheCaseEvents
    }
    context.lastRunProblem = problem || null
    attempts.push({ stage: 'test', scope: selection ? 'subset' : 'full', status: result.status,
      ...(result.timing ? {timing:result.timing,entry:step.cmd===process.execPath?'node':step.cmd} : {}),
      problem, evidence: observed, failing: names,
      targets: selection && ['pytest', 'unittest', 'gotest', 'node-test'].includes(plan.runner)
        ? (selection.targets || (plan.runner === 'gotest' ? selection.args.slice(1).filter(a => a !== '-v' && a !== '-json') : selection.args.slice(plan.test.args.length))) : undefined })
    return { result, out, names, failingFiles, passed: [...observedPassedNames(plan.runner, out, caseEvents)], caseEvents, failedCount, parseIncomplete, problem, message: failure?.message }
  }
  const unknown = (run, reason = run.problem) => {
    const missing = evidence.missing || []
    let msg = run.message || '无法确认测试结果（' + reason + '）' +
      (missing.length ? '，缺少执行证据：' + missing.join(', ') : '')
    let nextAction
    if (reason === 'tests-not-discovered' && missing.length) {
      const hasTemp = missing.some(f => TEMP_PROBE_FILE.test(f))
      const hint = hasTemp
        ? `请删除或移出 tests/ 中的临时探针/调试脚本（${missing.slice(0, 3).join(', ')}），或改名为 *.test.* 后重跑。`
        : `请将未被发现的文件（${missing.slice(0, 3).join(', ')}）改名为测试框架可识别的文件名或移出 tests/ 后重跑。`
      msg += '；' + hint
      nextAction = { action: hasTemp ? 'remove-or-rename-temp-tests' : 'fix-test-discovery', files: missing.slice(0, 10), hint }
    } else if (reason === 'no-tests-executed' || reason === 'missing-test-summary') {
      const hint = '请核对 package.json 或测试命令是否真实执行了测试用例并输出标准汇总，而非占位打印脚本。'
      msg += '；' + hint
      nextAction = { action: 'fix-test-command', hint }
    }
    return R('unevaluated', reason, {
      runner: plan.runner, tail: redactDiagnostic(run.out).slice(-3000),
      messages: [msg],
      ...(nextAction ? { nextAction } : {}),
    })
  }
  const baseBefore = protection || loadBaseline(st)
  const incomplete = !baseBefore || baseBefore.partial || !baseBefore.failing?.length
  if (context.feedbackOnly && context.schedule.reason === 'unmapped' && plan.runner === 'node-test' &&
      ['npm',process.execPath].includes(plan.test.cmd) && !context.taskId && !ci && !context.prepare && !injectedPlan) {
    const targets = nodeTargets(projectRoot, dirtyFiles, context.gitSnap)
    if (targets?.length) {
      selection = { targets }
      const preview = attempt({cmd:process.execPath,args:['--test', ...targets.map(f=>'./'+f)]})
      attempts.at(-1).targets = targets
      if (!preview.problem && preview.result.status === 0 && evidence.total > 0 && !evidence.skipped && !evidence.missing.length) {
        context.schedule.reason = 'development-feedback'
        return R('unevaluated','feedback-only',{ runner:plan.runner, targets,
          messages:['关联测试通过，尚未全量验证。请用 task_verify 或正常项目运行完成验收。'] })
      }
      selection = null
      context.schedule.reason = 'subset-fallback'
    }
  }
  if (!force && !ci && !context.prepare && !context.taskId && !context.explicitDelivery && !context.feedbackOnly && !selection) {
    if (context.commit && !context.gitError) context.timeoutKey = timeoutIdentity(projectRoot, dirtyFiles, plan, policy, protection, context.runtime)
    const prevSummary = listRuns(context.workspace || projectRoot, { limit: 1 }).items[0]
    if (prevSummary?.trigger === 'stop' && prevSummary?.reason === 'test-timeout' && prevSummary?.scope === 'full') {
      let prev = null
      try { prev = runDetail(context.workspace || projectRoot, prevSummary.id) } catch {}
      const moduleRel = path.relative(context.workspace || projectRoot, projectRoot) || '.'
      const sameFiles = Array.isArray(prev?.changedFiles) &&
        prev.changedFiles.length === dirtyFiles.length &&
        [...prev.changedFiles].sort().every((f, i) => f === [...dirtyFiles].sort()[i])
      if (context.timeoutKey && prev?.timeoutKey === context.timeoutKey && prev.commit === context.commit && prev.policy?.budgetMs === policy.budgetMs &&
          prev.module === moduleRel && sameFiles) {
        return R('unevaluated', 'test-timeout', {
          runner: plan.runner,
          repeatOf: prev.id,
          duplicate: true,
          skippedRepeat: true,
          testResult: 'not-run',
          messages: [`与上次收工超时相同的改动仍超出前台预算（${Math.round((policy.budgetMs || 0) / 1000)} 秒），已跳过重复等待；请延长预算或使用后台完整复验。`],
        })
      }
    }
  }
  // Pillar 4B：慢套件需要跑全量时，先跑直接关联测试快筛；若命中真实失败立即拦截，避免白等全量
  let run = null
  if (!isStrictMode && !force && !context.taskId && !selection && !context.prepare && !ci && !context.feedbackOnly && !injectedPlan && isSlowSuite && plan.runner === 'node-test') {
    const ff = collectSmartNodeTargets(projectRoot, activeSeedFiles, { mode: 'direct', maxRatio: 0.35, maxTargets: 12, requireAllCovered: false, gitSnap: context.gitSnap })
    if (ff?.targets?.length) {
      const ffStep = { ...plan.test, ...(ff.cmd ? { cmd: ff.cmd } : {}), args: ff.args }
      let phase1
      selection = ff
      try {
        phase1 = attempt(ffStep)
      } finally {
        selection = null
      }
      if (!phase1.problem && phase1.result.status !== 0 && phase1.names.length > 0 && !phase1.parseIncomplete) {
        const baseFf = protection || loadBaseline(st)
        const freshFf = baseFf ? phase1.names.filter(n => !baseFf.failing?.includes(n)) : phase1.names
        const canFastBlock = strict || (protection && freshFf.length > 0) || (fs.existsSync(st.everGreenPath) && !baseFf) || (!incomplete && freshFf.length > 0)
        if (canFastBlock) {
          selection = ff
          run = phase1
          context.schedule.reason = 'fast-fail'
          context.schedule.fastFail = true
          log(st, `智能快筛（fast-fail）提前拦截 ${phase1.names.length} 项失败`)
        }
      }
    }
  }
  if (!run) run = attempt(testStep)
  if (run?.result?.diffCoverage) context.diffCoverage = run.result.diffCoverage
  if (!ci && !context.prepare && !context.feedbackOnly && process.env.TEST_GATE_HYGIENE !== '0' && dirtyFiles.length) {
    try {
      const fc = ['node-test', 'unittest', 'pytest'].includes(plan.runner) ? loadFileCache(projectRoot, plan.runner) : null
      const allTests = ['node-test', 'unittest', 'pytest'].includes(plan.runner) ? discoverTestFiles(projectRoot, plan.runner) : []
      const cm = computeCouplingMetrics(projectRoot, {
        dirtyFiles,
        fileDeps: run?.result?.fileDeps || context.fileDeps || null,
        cacheFiles: fc?.files || null,
        allTestFiles: allTests,
      })
      if (cm) context.couplingMetrics = cm
    } catch {}
  }
  if (context.check?.issue === 'frozen-test') {
    const file = context.check.file
    const frozenTestResult = run.problem ? 'unknown' : run.result.status === 0 ? 'passed' : 'failed'
    const frozenFailingCount = Array.isArray(run.names) ? run.names.length : 0
    const hint = file
      ? `请恢复受保护测试文件 ${file}，并在独立新测试文件中补充测试。`
      : '请恢复受保护测试文件，并在独立新测试文件中补充测试。'
    return R('block','frozen-test',{runner:plan.runner,
      ...(file ? { protectedFile: file } : {}),
      nextAction: { action: 'restore-protected-test', ...(file ? { file } : {}), hint, askPrompt: buildHumanDecisionPrompt('frozen-test', { file, failingCount: frozenFailingCount, testResult: frozenTestResult }) },
      testResult:frozenTestResult,failing:run.names,
      messages:[file ? `受保护测试发生变化（${file}），请恢复该原测试并在独立文件补测。` : '受保护测试发生变化，请保留原测试并在独立文件补测。']})
  }
  if (run.problem) return unknown(run)
  if (selection && run.result.status !== 0 && incomplete && !context.schedule.fastFail && context.schedule.reason !== 'new-tests-only' && !(context.schedule.reason === 'smart-milestone-closure' && run.names.length > 0 && !run.parseIncomplete)) {
    log(st, '子集红且基线不完整，回退全量')
    context.schedule.reason = 'subset-fallback'
    selection = null
    testStep = plan.test
    run = attempt(testStep)
    if (run.problem) return unknown(run)
  }
  const { result: t, out, names, failedCount, parseIncomplete } = run
  if (context.prepare) {
    if (t.status !== 0 && (!names.length || parseIncomplete)) return unknown(run, 'unparsable')
    if (cleanRevision(projectRoot, st) !== context.commit) return unknown(run, 'workspace-changed')
    const cases = [...new Set([...run.passed, ...names])]
    if (!evidence.total || cases.length !== evidence.total - evidence.skipped) return unknown(run, 'incomplete-case-evidence')
    const prior = loadBaseline(st)
    if (names.length && (strict || fs.existsSync(st.everGreenPath) || (prior && names.some(n => !prior.failing?.includes(n))))) {
      return R('block', 'prepare-failures', { runner: plan.runner, failing: names, messages: ['现有保护策略拒绝吸收本次失败。'] })
    }
    try {
      const caseFiles = {}
      if (Array.isArray(run.caseEvents)) {
        for (const ev of run.caseEvents) {
          if (!ev?.name || !ev?.file) continue
          const rel = path.relative(projectRoot, String(ev.file)).replaceAll('\\', '/')
          if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) caseFiles[String(ev.name)] = rel
        }
      }
      publishProtection(projectRoot, { commit: context.commit, runner: plan.runner, requirement: context.requirement || '',
        cases, failing: names, total: evidence.total, skipped: evidence.skipped,
        ...(Object.keys(caseFiles).length ? { caseFiles } : {}),
        assertions:baselineAssertions(projectRoot,run.passed) })
      context.protection = protectionFor(projectRoot)
    } catch (error) { return R('unevaluated', 'prepare-conflict', { messages: [error.message] }) }
    return R('pass', names.length ? 'prepared-failures' : 'green', { runner: plan.runner, failing: names,
      messages: ['已建立修改前基线，记录 ' + cases.length + ' 项，失败 ' + names.length + ' 项。'] })
  }
  if (protection && t.status===0 && !selection) {
    try {
      const conflicts=unresolved(projectRoot,protection,new Set(run.passed),context.deadline)
      if (conflicts.length) return R('block','expectation-conflict',{runner:plan.runner,testResult:'passed',
        messages:['已知业务样例仍有冲突，未认可当前测试预期。'],
        nextAction:{action:'review-expectation',tests:conflicts,askPrompt:buildHumanDecisionPrompt('expectation-conflict',{tests:conflicts})}})
    } catch {return R('unevaluated','expectation-unavailable',{messages:['无法核对历史预期冲突。']})}
  }
  let inherited=[]
  const assertions=[...(protection?.assertions || [])]
  if (protection) {
    try { inherited=inheritedCoverage(projectRoot,protection,context.commit,assertions,context.recovered) }
    catch { return R('unevaluated','coverage-unavailable',{messages:['无法核对跨轮保护记录，请检查提交历史和本地记录。']}) }
  }
  const coverageProblem = (attempted) => evaluateCoverageProblem(attempted, { projectRoot, protection, bootstrap: context.bootstrap, inherited, assertions, selection, evidence, plan, R, unknown })
  const coverage = coverageProblem(run)
  if (coverage) return coverage
  const strictOutcome = evaluateStrictVerdict({ projectRoot, context, protection, selection, plan, run, t, out, names, parseIncomplete, evidence, assertions, strict, ci, clearMarker, R, unknown })
  if (strictOutcome) return strictOutcome
  return evaluateStandardVerdict({ projectRoot, st, context, protection, plan, testStep, run, t, out, names, failedCount, parseIncomplete, selection, dirtyFiles, evidence, clearMarker, R, unknown, attempt, coverageProblem })
}

registerRunGate(runGate)

