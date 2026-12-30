import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { testNames } from './fs-utils.mjs'
import { reviewedAssertions } from './expectations.mjs'
import { changedAssertions } from './assertion-history.mjs'
import { deliveryResult } from './delivery.mjs'
import { passedNames } from './evidence.mjs'
import { extractFailureTail } from './runner-detect.mjs'
import { FULL_PASSED_DELIVERY_ESCALATIONS } from './smart-schedule.mjs'
import { recordRecoveries } from './project-store.mjs'
import { atomicWriteFile } from './store-primitives.mjs'
import { redactDiagnostic } from './diagnostics.mjs'
import { log, loadBaseline, saveBaseline, loadQuarantine, saveQuarantine, quarantinedNames, FLAKY_HITS_TO_QUARANTINE, REINTEGRATE_GREEN_STREAK } from './gate-state.mjs'
import { buildHumanDecisionPrompt } from './gate-exports.mjs'

const sig = (s) => crypto.createHash('sha1').update(s).digest('hex')

export function evaluateCoverageProblem(attempted, { projectRoot, protection, bootstrap, inherited, assertions, selection, evidence, plan, R, unknown }) {
    if (!protection && !bootstrap) return null
    const passed = new Set(attempted.passed || [...passedNames(plan.runner, attempted.out)])
    const seen = new Set([...passed, ...attempted.names])
    const selectedFiles = selection && new Set(selection.targets || selection.args.slice(plan.test.args.length))
    const all = bootstrap ? [] : [...new Set([...protection.cases, ...inherited])]
    let required
    let unmappedSelection = false
    if (!selection) {
      required = all
    } else if (plan.runner === 'node-test' && protection?.commit) {
      // 优先使用 protection.caseFiles 精确映射（含 Carryforward/定向批准推进的基线），未覆盖的文件回退 git show。
      const cf = protection.caseFiles && typeof protection.caseFiles === 'object' ? protection.caseFiles : null
      const cfOwnedFiles = new Set(cf ? Object.values(cf) : [])
      const selectedCases = new Set()
      for (const file of selectedFiles) {
        if (cf && cfOwnedFiles.has(file)) {
          for (const [caseName, owner] of Object.entries(cf)) {
            if (owner === file) selectedCases.add(caseName)
          }
          continue
        }
        const show = spawnSync('git', ['show', `${protection.commit}:${file}`], {
          cwd: projectRoot, encoding: 'utf8', timeout: 5000, windowsHide: true,
        })
        if (show.status === 0 && show.stdout) {
          for (const caseName of testNames(file, show.stdout)) selectedCases.add(caseName)
        }
      }
      // Also include inherited test cases belonging to selected files via assertion records.
      for (const rec of assertions || []) {
        if (rec?.file && selectedFiles.has(rec.file) && Array.isArray(rec.marks)) {
          for (const [caseName] of rec.marks) selectedCases.add(caseName)
        }
      }
      required = all.filter(name => selectedCases.has(name))
    } else {
      required = all.filter(name => selectedFiles.has(name.split('::')[0]))
      unmappedSelection = all.length > 0 && required.length === 0 && !all.some(n => String(n).includes('::'))
    }
    const missingCases = required.filter(name => !seen.has(name))
    if (unmappedSelection || missingCases.length || evidence.total == null || (protection && !selection && evidence.total - evidence.skipped < protection.total - protection.skipped)) {
      const fresh = attempted.names.filter(n => !protection?.failing?.includes(n) && !passed.has(n))
      const regression = attempted.result.status !== 0 && !attempted.parseIncomplete && fresh.length > 0
      return R(regression ? 'block' : 'unevaluated', 'coverage-reduced', { runner: plan.runner, missingCases, failing: attempted.names,
        ...(regression ? { testResult:'failed', fresh } : {}),
        ...(attempted.out ? { tail: extractFailureTail(attempted.out, attempted.names) } : {}),
        nextAction: {
          action: regression ? 'fix-regression-and-coverage' : 'review-coverage-drop',
          missingCases: missingCases.slice(0, 10),
          askPrompt: buildHumanDecisionPrompt('coverage-reduced', { missingCases, failingCount: attempted.names.length, testResult: regression ? 'failed' : 'unknown' }),
        },
        messages: [...(regression ? ['同时出现新增失败：' + fresh.join(', ')] : []), '受保护用例缺失或跳过，无法完成验证：' + (missingCases.slice(0, 6).join(', ') || '选测范围无法核对基线用例')] })
    }
    if (attempted.names.some(n => passed.has(n)) || seen.size !== evidence.total - evidence.skipped) {
      return unknown(attempted, 'ambiguous-test-identity')
    }
    return null
}

export function evaluateStrictVerdict({ projectRoot, context, protection, selection, plan, run, t, out, names, parseIncomplete, evidence, assertions, strict, ci, clearMarker, R, unknown }) {
  if (assertions.length && (t.status===0 || (!parseIncomplete && names.length))) {
    const assetChanges=[]
    const reviewFiles=[]
    const retained=reviewedAssertions(projectRoot,protection,assertions,reviewFiles)
    const changed=changedAssertions(projectRoot,retained,protection.commit,assetChanges)
    const newFailure = names.some(n=>!protection.failing.includes(n))
    if (changed.length) {
      const arFiles=[...new Set(reviewFiles.map(f=>f.file))].slice(0,5)
      const arTestResult=t.status===0?'passed':'failed'
      return R(newFailure ? 'block' : 'unevaluated','assertion-review',{
      runner:plan.runner,changedAssertions:changed,reviewFiles,assetChanges,failing:names,testResult:arTestResult,
      ...(out ? { tail: extractFailureTail(out, names) } : {}),
      nextAction:{action:'restore-or-confirm-assertion',files:arFiles,hint:'请恢复被弱化或修改的旧测试断言，或另建独立测试文件覆盖新预期。',askPrompt:buildHumanDecisionPrompt('assertion-review',{files:arFiles,failingCount:names.length,testResult:arTestResult})},
      messages:['旧测试的断言、输入范围、入口或位置发生变化，请核对原预期。未确认等价：'+changed.slice(0,5).join(', ')]})
    }
  }
  if (context.delivery && !context.adaptiveFallback && t.status === 0) {
    const check = context.check
    const issue = deliveryResult(projectRoot, check, new Set(run.passed || [...passedNames(plan.runner,out)]), evidence,t.methodEvidence)
    const info = context.schedule.delivery
    const skippableDaily = !context.explicitDelivery && (
      issue === 'new-test-required' ||
      issue === 'additive-tests-only' ||
      (!selection && (issue === 'no-current-delta' || issue === 'docs-only'))
    )
    if (issue && !skippableDaily) {
      Object.assign(info,{status:'escalated',reason:issue})
      const hard = issue === 'new-test-required'
      const message = hard ? '请新增独立测试文件并直接引用本轮实现，再完整验证。'
        : issue === 'missing-call-evidence' ? '未确认新增测试实际调用本轮实现，请检查测试或改用完整任务验收。'
        : '轻量交付证据不足，请使用完整任务流程核对需求与保护范围。'
      if (!hard && !selection && FULL_PASSED_DELIVERY_ESCALATIONS.has(issue)) {
        clearMarker()
      }
      return R(hard?'block':'unevaluated',issue,{runner:plan.runner,testResult:'passed',messages:[message],methodEvidence:t.methodEvidence})
    }
    if (skippableDaily) {
      info.status = 'skipped-daily'
    } else {
      info.status = 'checked'
      info.called = t.methodEvidence.methods.filter(m=>m.calls>0).map(m=>m.id)
    }
  }
  if (protection && !selection && !ci && !context.taskId && !parseIncomplete && (t.status === 0 || names.length)) {
    recordRecoveries(projectRoot, protection, new Set(run.passed || [...passedNames(plan.runner, out)]))
  }
  if (strict) {
    const taskEvidence = context.taskId || context.delivery || (ci && (context.replayFile || context.methods?.length)) ? { passed: run.passed || [...passedNames(plan.runner, out)], methodEvidence: t.methodEvidence } : {}
    if (ci && context.replayFile && plan.runner === 'node-test') {
      const canonReplay = p => {
        const abs = path.resolve(projectRoot, p)
        let real = abs
        try { real = fs.realpathSync.native(abs) } catch {}
        return process.platform === 'win32' ? real.toLowerCase() : real
      }
      const file = canonReplay(context.replayFile)
      taskEvidence.replayCases = (t.caseEvents || []).filter(e => e.file && canonReplay(e.file) === file && e.nesting === 0)
        .map(({name,outcome}) => ({name,outcome}))
    }
    if (ci && context.replayFile && plan.runner === 'jest') {
      const events = []
      let current
      for (const line of stripAnsi(out).split(/\r?\n/)) {
        const header = /^(?:PASS|FAIL)\s+(\S+)/.exec(line)
        if (header) current = header[1].replaceAll('\\','/').replace(/^\.\//,'')
        const m = /^\s{2}([✓✔√✕×✗✖])\s+(.+?)(?:\s+\([\d.]+\s*ms\))?\s*$/.exec(line)
        if (m && current === context.replayFile) events.push({name:m[2],outcome:/[✓✔√]/.test(m[1])?'passed':'failing'})
      }
      taskEvidence.replayCases = events
    }
    if (t.status === 0) {
      if (!ci && !context.taskId) clearMarker()
      if (selection && context.smartSubset) {
        return R('pass', 'subset-green', {
          runner: plan.runner,
          ...taskEvidence,
          verifiedTargets: selection.targets ? [...selection.targets].sort() : undefined,
          messages: [
            context.schedule.reason === 'smart-milestone-closure'
              ? `智能里程碑闭环通过（${selection.note}）；6 条安全红线全部满足，未截断任何受影响测试。`
              : context.schedule.reason === 'new-tests-only'
              ? `新增独立测试全部通过（${selection.note}）；未改动既有代码，已跳过无关全量回归。`
              : context.schedule.reason === 'file-cache-affected'
                ? `受影响测试全部通过（${selection.note}）；其余测试文件的运行时依赖内容未变化，已跳过重复执行。`
                : context.schedule.reason === 'file-cache-budgeted'
                  ? `已优先执行预算内高优受影响测试（${selection.note}）全部通过；剩余全量回归将在提交、触及配置或手动/任务验收时执行。`
                  : context.schedule.reason === 'rerun-failed'
                    ? `上次失败的测试文件已复验通过（${selection.note}）；其余已通过范围未改动，完整全量回归将在提交或手动验收时执行。`
                    : context.schedule.reason === 'smart-hub-smoke'
                      ? `已执行核心关联单测快验（${selection.note}）通过；完整全量回归将在提交代码或手动/任务验收时执行。`
                      : `已智能快验 ${selection.note}通过；完整全量回归将在提交、触及共享配置或手动/任务验收时自动执行。`,
          ],
        })
      }
      return R('pass', 'green', { runner: plan.runner, ...taskEvidence,
        ...(context.delivery ? { messages:['项目补测与完整回归通过，业务需求仍以任务验收为准。'] } : {}) })
    }
    if (!names.length || parseIncomplete) return unknown(run, 'unparsable')
    const diagnostic = redactDiagnostic(out)
    return R('block', ci ? 'ci-failures' : 'strict-failures', {
      runner: plan.runner, failing: names, ...taskEvidence, tail: extractFailureTail(out, names),
      ...(context.taskId ? { failureOutput: diagnostic.length<=65536 ? diagnostic : diagnostic.slice(0,32768)+'\n=== truncated ===\n'+diagnostic.slice(-32768) } : {})
    })
  }
  return null
}

export function evaluateStandardVerdict({ projectRoot, st, context, protection, plan, testStep, run, t, out, names, failedCount, parseIncomplete, selection, dirtyFiles, evidence, clearMarker, R, unknown, attempt, coverageProblem }) {
  const q = loadQuarantine(st)

  // 全绿
  if (t.status === 0) {
    clearMarker()
    // TIA 子集绿 ≠ 全量绿：未跑的用例状态未知，基线一律不动、也不写绿史。
    // （子集覆盖范围无法从失败名单反推——基线项可能恰好落在未跑的用例里。）
    if (selection) {
      const kept = (protection?.failing || loadBaseline(st)?.failing || []).length
      log(st, `TIA 子集全绿（${selection.note}）— 基线保留 ${kept} 项，不写绿史`)
      return R('pass', 'subset-green', { runner: plan.runner,
        verifiedTargets: selection.targets ? [...selection.targets].sort() : undefined,
        messages: [`子集跑测全绿（${selection.note}）；基线保留 ${kept} 项，未建立绿史（全量绿才收紧门禁）`] })
    }
    const had = fs.existsSync(st.baselinePath)
    if (had) { try { fs.unlinkSync(st.baselinePath) } catch {} }
    try { atomicWriteFile(st.everGreenPath, new Date().toISOString()) }
    catch (e) { log(st, '无法保存绿史：' + e.message) }
    const freshQ = loadQuarantine(st)
    let reintegrated = []
    let qChanged = false
    const nowMs = Date.now()
    const STALE_FLAKY_TTL_MS = 14 * 24 * 60 * 60 * 1000
    for (const name of Object.keys(freshQ)) {
      const entry = freshQ[name]
      if (!entry || typeof entry !== 'object') { delete freshQ[name]; qChanged = true; continue }
      if (!entry.quarantinedAt) {
        const lastMs = Date.parse(entry.lastHitAt || '')
        if (Number.isFinite(lastMs) && nowMs - lastMs > STALE_FLAKY_TTL_MS) {
          delete freshQ[name]
          qChanged = true
        }
        continue
      }
      entry.greenStreak = (entry.greenStreak || 0) + 1
      qChanged = true
      if (entry.greenStreak >= REINTEGRATE_GREEN_STREAK) { delete freshQ[name]; reintegrated.push(name) }
    }
    if (qChanged) saveQuarantine(st, freshQ)
    log(st, had ? '全绿 — 基线自动清除，绿史已立' : '全绿 — 脏标记已清，绿史已立')
    return R('pass', 'green', { runner: plan.runner, reintegrated,
      messages: [had ? '完整测试通过，基线已自动清除，门禁收紧为一红即拦' : '完整测试通过，业务需求以任务验收为准', ...reintegrated.map(n => `抖动测试 ${n} 连续 ${REINTEGRATE_GREEN_STREAK} 绿，已回炉主集`)] })
  }

  // 已有版本的签名基线仍可由全量结果补全。新的不可解析输出不能建立已知失败。
  if (!names.length || parseIncomplete) return unknown(run, 'unparsable')

  const outSig = sig(out.replace(/\s+/g, ' ').trim())
  const base = protection || loadBaseline(st)
  if (!base || (protection && !protection.failing.length)) {
    if (protection || fs.existsSync(st.everGreenPath)) {
      log(st, '有绿史且现红 — 回归，打回')
      return R('block', 'regression-after-green', { runner: plan.runner, failing: names,
        messages: ['出现回归，请检查本次改动和失败用例：' + names.join(', ')],
        tail: extractFailureTail(out, names) })
    }
    if (dirtyFiles.length) return R('unevaluated', 'baseline-unknown', { runner: plan.runner, failing: names,
      ...(out ? { tail: extractFailureTail(out, names) } : {}),
      messages: ['缺少修改前证据，本次失败待核实，不计入历史失败：' + names.join(', ')] })
    // 未检测到改动时兼容旧的本地观察基线。它不是显式的修改前证据。
    saveBaseline(st, projectRoot, { failing: names, signature: outSig, failedCount })
    clearMarker()
    log(st, `基线登记：${names.length} 个已知失败 — 首放`)
    return R('pass', 'baseline-created', { runner: plan.runner, failing: names,
      ...(out ? { tail: extractFailureTail(out, names) } : {}),
      messages: [`已记录首次完整观察的 ${names.length} 个失败，修改前状态未知`] })
  }

  // 基线不完整（旧版子集基线 / 只有输出签名的不可解析基线）：
  // 此刻拿到的是全量可解析红盘，用它补全基线，绝不把未纳入基线的既有红当成新增失败。
  if (base.partial || ((base.failing || []).length === 0 && base.signature)) {
    if (dirtyFiles.length) return R('unevaluated', 'baseline-unknown', { runner: plan.runner, failing: names,
      ...(out ? { tail: redactDiagnostic(out).slice(-3000) } : {}),
      messages: ['旧基线证据不完整，未用改动后的失败覆盖历史记录。'] })
    saveBaseline(st, projectRoot, { failing: names, signature: outSig, failedCount })
    clearMarker()
    const why = base.partial ? '原有基线仅覆盖 TIA 子集' : '原有基线只有输出签名、无失败名'
    log(st, `基线补全（${why}）→ ${names.length} 个已知失败`)
    return R('pass', 'baseline-completed', { runner: plan.runner, failing: names,
      messages: [`${why}；已用本次全量结果补全为 ${names.length} 个已知失败，只拦后续新增`] })
  }

  const known = new Set(base.failing || [])
  const quarantined = new Set(protection ? [] : quarantinedNames(q))
  const fresh = names.filter(n => !known.has(n) && !quarantined.has(n))

  // 基线外新增失败 → 先重跑一次甄别抖动（QAPractices 三信号里 hook 场景能做的：确定性复现）
  if (fresh.length) {
    log(st, `新增失败 ${fresh.length} 个 — 重跑一次甄别抖动`)
    const second = attempt(testStep)
    if (second.problem) return unknown(second, 'rerun-' + second.problem)
    const retryCoverage = coverageProblem(second)
    if (retryCoverage) return retryCoverage
    const still = second.names
    if (second.result.status !== 0 && (!still.length || second.parseIncomplete)) {
      return unknown(second, 'rerun-unparsable')
    }
    const realFresh = still.filter(n => !known.has(n) && !quarantined.has(n))
    // 重跑仍红时不能从失败名消失推断恢复，更不能遗漏第二轮新出现的失败。
    if (realFresh.length) return R('block', 'new-failures', { runner: plan.runner, failing: still,
      fresh: realFresh, tail: extractFailureTail(second.out, realFresh), messages: ['重跑出现基线外失败：' + realFresh.join(', ')] })
    const passed = new Set(second.passed || [...passedNames(plan.runner, second.out)])
    if (!fresh.every(name => passed.has(name))) return unknown(second, 'rerun-inconclusive')
    const recovered = fresh
    let nowQ = []
    if (!protection && recovered.length) {
      const freshQ = loadQuarantine(st)
      const hitIso = new Date().toISOString()
      for (const n of recovered) {
        freshQ[n] = (freshQ[n] && typeof freshQ[n] === 'object') ? freshQ[n] : { flakyHits: 0, greenStreak: 0, quarantinedAt: null }
        freshQ[n].flakyHits = (freshQ[n].flakyHits || 0) + 1
        freshQ[n].lastHitAt = hitIso
        if (freshQ[n].flakyHits >= FLAKY_HITS_TO_QUARANTINE && !freshQ[n].quarantinedAt) freshQ[n].quarantinedAt = hitIso
      }
      saveQuarantine(st, freshQ)
      nowQ = recovered.filter(n => freshQ[n] && freshQ[n].quarantinedAt)
    }
    if (recovered.length) {
      clearMarker()
      log(st, `重跑翻绿 ${recovered.length} 个 — 判抖动放行${nowQ.length ? `（隔离：${nowQ.join(', ')}）` : ''}`)
      return R('pass', 'flaky-rerun-clear', { runner: plan.runner, flaky: recovered, quarantined: nowQ,
        messages: [`重跑翻绿 ${recovered.length} 个，判为抖动放行`, ...nowQ.map(n => `${n} 抖动累计 2 次以上，已隔离登记（连续 ${REINTEGRATE_GREEN_STREAK} 绿自动回炉）`)] })
    }
  }

  clearMarker()
  log(st, `失败 ${names.length} 个均在基线/隔离内 — 放行`)
  return R('pass', 'known-failures', { runner: plan.runner, failing: names,
    ...(out ? { tail: extractFailureTail(out, names) } : {}) })
}
