/**
 * Incremental Carryforward Baseline Advancement & Scoped Per-File Approval.
 *
 * Aligns e2e-suite with Codecov Carryforward Flags, Bazel/Nx CAS, and
 * Chromatic/Playwright per-file approval:
 *   - advanceBaseline(): advances protection.json to clean HEAD by carrying
 *     forward verified untouched test files from file-cache-v1.json and
 *     re-running ONLY stale/new/previously-failing test files.
 *   - approveBaselineFiles(): approves exact content hashes for user-confirmed
 *     test files, re-runs ONLY those files, and merges their slice into
 *     protection.json without touching unrelated protected tests.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { baselineAssertions } from './assertion-history.mjs'
import { observeNode, observeUnittest, observePytest } from './evidence.mjs'
let defaultRunGate = null
export function registerRunGate(fn) { defaultRunGate = fn }
import { detect } from './runner-detect.mjs'
import { getGitStatusSync } from './git-status-cache.mjs'
import { protectionFor, publishProtection, listRuns, runDetail } from './project-store.mjs'
import { stateFor } from './store-primitives.mjs'
import { runtimeKey, isSafeNodeSubsetEntry, isIgnorableUntrackedFile, computeTreeDigest, FULL_PASSED_DELIVERY_ESCALATIONS } from './smart-schedule.mjs'
import { git, hash, localFile, testNames } from './fs-utils.mjs'
import {
  computeTrackedConfigHash,
  discoverTestFiles,
  loadFileCache,
  updateFileCache,
  planFromFileCache,
} from './test-cache.mjs'
import { guardEnvironment } from './test-safety.mjs'

const isWin = process.platform === 'win32'
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024
const DEFAULT_BUDGET_MS = 600_000
const MAX_BUDGET_MS = 3_600_000
const SUPPORTED_RUNNERS = new Set(['node-test', 'unittest', 'pytest'])

function realpathSafe(p) {
  let resolved = path.resolve(p)
  try { resolved = fs.realpathSync.native(resolved) } catch {
    try { resolved = fs.realpathSync(resolved) } catch {}
  }
  return resolved
}

function headRevision(root) {
  try {
    const rev = git(root, 'rev-parse', '--verify', 'HEAD').trim()
    return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(rev) ? rev : null
  } catch {
    return null
  }
}

function cleanRevision(root, st) {
  try {
    const snap = getGitStatusSync(root, { fresh: true, needPrefix: true })
    if (!snap.ok || !snap.isRepo || snap.unparsed) return null
    const onlyIgnorable = snap.clean || (Array.isArray(snap.entries) && snap.entries.length > 0 &&
      snap.entries.every(e => e.xy === '??' && isIgnorableUntrackedFile(e.relPath || e.repoPath || '')))
    if (!onlyIgnorable) return null
    if (snap.head && process.env.TEST_GATE_GIT_CHECK !== '0' && fs.existsSync(st.markerPath)) {
      try { fs.unlinkSync(st.markerPath) } catch {}
      try { fs.unlinkSync(st.markerHeadPath) } catch {}
    }
    if (fs.existsSync(st.markerPath)) return null
    return snap.head || headRevision(root)
  } catch {
    return null
  }
}

function hasAncestor(root, older, newer) {
  if (!older || !newer) return false
  if (older === newer) return true
  const r = spawnSync('git', ['merge-base', '--is-ancestor', older, newer], {
    cwd: root,
    windowsHide: true,
    timeout: 5000,
    stdio: 'ignore',
  })
  return r.status === 0
}

function toRepoRel(rootReal, filePath) {
  if (!filePath || typeof filePath !== 'string') return null
  const trimmed = filePath.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  const abs = path.isAbsolute(trimmed) ? realpathSafe(trimmed) : realpathSafe(path.join(rootReal, trimmed))
  const rootCmp = (isWin ? rootReal.toLowerCase() : rootReal).replace(/[\\/]+$/, '')
  const absCmp = isWin ? abs.toLowerCase() : abs
  if (!absCmp.startsWith(rootCmp + path.sep)) return null
  const rel = path.relative(rootReal, abs).replace(/\\/g, '/')
  return rel || null
}

function isCarryforwardEligible(entry) {
  return Boolean(
    entry &&
    entry.outcome === 'passed' &&
    typeof entry.cases === 'number' &&
    entry.cases > 0 &&
    Array.isArray(entry.passedCases) &&
    entry.passedCases.length > 0 &&
    entry.passedCases.length === entry.cases - (entry.skipped || 0) &&
    Array.isArray(entry.deps) &&
    entry.deps.length > 0,
  )
}

function buildFileStats(rootReal, caseEvents) {
  const stats = new Map()
  const allFailing = []
  if (!Array.isArray(caseEvents)) return { stats, allFailing }
  for (const ev of caseEvents) {
    if (!ev || typeof ev !== 'object') continue
    const rel = ev.file ? toRepoRel(rootReal, ev.file) : null
    if (!rel) continue
    let s = stats.get(rel)
    if (!s) {
      s = { total: 0, passed: 0, failing: 0, skipped: 0, passedCases: [], failingCases: [], seenPassed: new Set() }
      stats.set(rel, s)
    }
    s.total += 1
    if (ev.outcome === 'passed') {
      s.passed += 1
      if (typeof ev.name === 'string' && ev.name && !s.seenPassed.has(ev.name)) {
        s.seenPassed.add(ev.name)
        s.passedCases.push(ev.name)
      }
    } else if (ev.outcome === 'skipped') {
      s.skipped += 1
    } else if (ev.outcome === 'failing') {
      s.failing += 1
      if (typeof ev.name === 'string' && ev.name) {
        s.failingCases.push(ev.name)
        allFailing.push(ev.name)
      }
    }
  }
  return { stats, allFailing: [...new Set(allFailing)] }
}

function normalizeBudget(budgetMs) {
  if (typeof budgetMs === 'number' && Number.isFinite(budgetMs) && budgetMs > 0) {
    return Math.min(MAX_BUDGET_MS, Math.max(5000, Math.floor(budgetMs)))
  }
  return DEFAULT_BUDGET_MS
}

function runSubsetFiles(projectRoot, plan, files, budgetMs) {
  const rootReal = realpathSafe(projectRoot)
  let cmd, args
  if (plan.runner === 'node-test') {
    cmd = process.execPath
    args = ['--test', ...files.map(f => './' + f)]
  } else if (plan.runner === 'unittest') {
    cmd = plan.test.cmd
    args = [...plan.test.args, '--', ...files]
  } else if (plan.runner === 'pytest') {
    cmd = plan.test.cmd
    args = ['-m', 'pytest', '-vv', '--no-header', '-rf', '--', ...files]
  } else {
    throw Error(`不支持按文件增量运行的运行器：${plan.runner}`)
  }

  const timeout = normalizeBudget(budgetMs)
  const execute = extraEnv => {
    const merged = {
      ...process.env,
      ...(plan.runner === 'pytest' || plan.runner === 'unittest' ? { PYTHONDONTWRITEBYTECODE: '1' } : {}),
      ...(extraEnv || {}),
    }
    delete merged.NODE_TEST_CONTEXT
    const env = guardEnvironment(projectRoot, plan.runner, merged)
    return spawnSync(cmd, args, {
      cwd: projectRoot,
      env,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: MAX_OUTPUT_BYTES,
      timeout,
    })
  }

  const result = plan.runner === 'node-test'
    ? observeNode(execute, false, {
      projectRoot,
      skipV8Coverage: Boolean(process.env.NODE_V8_COVERAGE),
    })
    : plan.runner === 'unittest'
      ? observeUnittest(execute, { projectRoot })
      : observePytest(execute, { projectRoot })

  const { stats, allFailing } = buildFileStats(rootReal, result.caseEvents || [])
  return { result, stats, allFailing }
}

function spawnProblem(result) {
  if (result?.error?.code === 'ETIMEDOUT') return 'test-timeout'
  if (result?.error?.code === 'ENOBUFS' || result?.error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'test-output-overflow'
  if (result?.error?.code === 'ENOENT') return 'test-tool-missing'
  if (result?.error) return 'test-spawn-error'
  if (result?.signal || result?.status === null) return 'runner-error'
  return null
}

function normalizeApprovedTarget(root, rawFile, allSet) {
  if (typeof rawFile !== 'string' || !rawFile.trim()) return null
  const rel = rawFile.trim().replaceAll('\\', '/').replace(/^\.\//, '')
  if (!rel || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || /[\0\r\n]/.test(rel)) return null
  const parts = rel.split('/')
  if (parts.some(p => !p || p === '.' || p === '..')) return null
  if (!allSet.has(rel)) return null
  try {
    const abs = localFile(root, rel)
    const st = fs.lstatSync(abs)
    if (!st.isFile() || st.isSymbolicLink()) return null
  } catch {
    return null
  }
  return rel
}

function mapLegacyFailingOwners(existing, allSet) {
  const owners = new Set()
  const failing = Array.isArray(existing.failing) ? existing.failing : []
  if (!failing.length) return { owners, unmapped: false }
  const cf = existing.caseFiles && typeof existing.caseFiles === 'object' ? existing.caseFiles : null
  for (const name of failing) {
    if (cf && typeof cf[name] === 'string' && allSet.has(cf[name])) {
      owners.add(cf[name])
      continue
    }
    const idx = String(name).indexOf('::')
    if (idx > 0) {
      const candidate = String(name).slice(0, idx).replaceAll('\\', '/')
      if (allSet.has(candidate)) {
        owners.add(candidate)
        continue
      }
    }
    return { owners, unmapped: true }
  }
  return { owners, unmapped: false }
}

function clearStaleMarkers(st) {
  try { fs.rmSync(st.markerPath, { force: true }) } catch {}
  try { fs.rmSync(st.obligationPath, { force: true }) } catch {}
}

export function advanceBaseline(projectRoot, options = {}) {
  const root = path.resolve(projectRoot)
  const st = stateFor(root)
  let existing
  try { existing = protectionFor(root) } catch (err) {
    return { decision: 'unevaluated', reason: 'invalid-protection', messages: [err.message] }
  }
  const execGate = options.runGateFn || defaultRunGate
  if (!existing) {
    if (!execGate) return { decision: 'unevaluated', reason: 'run-gate-unavailable', messages: ['未注册门禁执行器，无法建立保护基线。'] }
    return execGate(root, { prepare: true, session: options.session, requirement: options.requirement })
  }

  const head = headRevision(root)
  if (!head || cleanRevision(root, st) !== head) {
    return {
      decision: 'unevaluated',
      reason: 'clean-revision-required',
      messages: ['增量推进基线需要干净的 Git 提交且无待检查改动。'],
    }
  }
  if (!hasAncestor(root, existing.commit, head)) {
    return {
      decision: 'unevaluated',
      reason: 'unrelated-baseline',
      messages: ['无法确认现有保护基线属于当前提交的历史，未推进基线。'],
    }
  }

  const plan = detect(root)
  if (!plan) {
    return { decision: 'unevaluated', reason: 'no-test-stack', messages: ['未识别到可运行的测试栈。'] }
  }
  if (plan.runner !== existing.runner) {
    return {
      decision: 'unevaluated',
      reason: 'runner-changed',
      messages: [`测试入口与保护基线不一致（基线 ${existing.runner}，当前 ${plan.runner}），未推进基线。`],
    }
  }

  if (!SUPPORTED_RUNNERS.has(plan.runner) || (plan.runner === 'node-test' && !isSafeNodeSubsetEntry(root))) {
    if (!execGate) return { decision: 'unevaluated', reason: 'run-gate-unavailable', messages: ['未注册门禁执行器，无法推进保护基线。'] }
    const r = execGate(root, { force: true, full: true, session: options.session })
    if (r.decision === 'pass' && r.testResult === 'passed' && cleanRevision(root, st) === head && r.passed?.length) {
      const cases = [...new Set(r.passed)]
      const total = r.evidence?.total ?? cases.length
      const skipped = r.evidence?.skipped ?? 0
      if (cases.length !== total - skipped) {
        return {
          decision: 'unevaluated',
          reason: 'ambiguous-test-identity',
          runner: plan.runner,
          messages: ['存在重复或无法唯一标识的测试名称，未推进保护基线。'],
        }
      }
      const caseFiles = Object.create(null)
      if (plan.runner === 'pytest' || plan.runner === 'unittest') {
        for (const name of cases) {
          const sep = String(name).indexOf('::')
          if (sep > 0) caseFiles[name] = String(name).slice(0, sep)
        }
      }
      publishProtection(root, {
        commit: head,
        runner: plan.runner,
        requirement: options.requirement || existing.requirement || '',
        cases,
        failing: [],
        total,
        skipped,
        ...(Object.keys(caseFiles).length === cases.length ? { caseFiles } : {}),
        assertions: baselineAssertions(root, cases),
        origin: 'full-advance',
        previousBaselineId: existing.id,
      }, { overwrite: true })
      clearStaleMarkers(st)
      return {
        decision: 'pass',
        reason: 'baseline-advanced',
        runner: plan.runner,
        scope: 'full',
        testResult: 'passed',
        protection: protectionFor(root),
        messages: [`已通过全量运行推进保护基线至 ${head.slice(0, 8)}（${cases.length} 项）。`],
      }
    }
    return r
  }

  const allTestFiles = discoverTestFiles(root, plan.runner)
  if (!allTestFiles.length) {
    return { decision: 'unevaluated', reason: 'no-tests-executed', messages: ['未发现可执行的测试文件。'] }
  }
  const allSet = new Set(allTestFiles)
  const rt = runtimeKey(root)
  const cfg = computeTrackedConfigHash(root)
  const cache = loadFileCache(root, plan.runner)
  const cachePlan = planFromFileCache(root, plan.runner, {
    runtimeFingerprint: rt,
    trackedConfigHash: cfg,
    allTestFiles,
  })
  const { owners: failingOwners, unmapped: forceAllRun } = mapLegacyFailingOwners(existing, allSet)
  let untrackedAssetChanged = false
  if (cachePlan.ready && existing.commit && existing.commit !== head && /^[0-9a-f]{40,64}$/i.test(existing.commit)) {
    try {
      const diffOut = spawnSync('git', ['--no-optional-locks', 'diff', '--name-only', '-z', existing.commit, head, '--', '.'], {
        cwd: root, encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
      })
      if (diffOut.status === 0 && diffOut.stdout) {
        const knownDeps = cachePlan.knownDeps || new Set()
        for (const f of diffOut.stdout.split('\0').filter(Boolean)) {
          if (/^(?:README(?:\.[\w-]+)?|CHANGELOG(?:\.[\w-]+)?|LICENSE(?:\.\w+)?|docs\/)/i.test(f)) continue
          if (isIgnorableUntrackedFile(f)) continue
          if (!knownDeps.has(f) && !allSet.has(f) && !/\.(?:[cm]?js|jsx|[cm]?ts|tsx|py)$/i.test(f)) {
            untrackedAssetChanged = true
            break
          }
        }
      }
    } catch {}
  }
  const freshSet = new Set(cachePlan.ready && !untrackedAssetChanged ? cachePlan.freshFiles : [])

  const carriedFiles = []
  const runFiles = []
  for (const rel of allTestFiles) {
    if (!forceAllRun && freshSet.has(rel) && !failingOwners.has(rel) && isCarryforwardEligible(cache.files[rel])) {
      carriedFiles.push(rel)
    } else {
      runFiles.push(rel)
    }
  }

  const freshStats = new Map()
  if (runFiles.length > 0) {
    const { result, stats, allFailing } = runSubsetFiles(root, plan, runFiles, options.budgetMs)
    const prob = spawnProblem(result)
    if (prob) {
      return { decision: 'unevaluated', reason: prob, runner: plan.runner, messages: [`增量推进执行异常（${prob}），未更新保护基线。`] }
    }
    if (cleanRevision(root, st) !== head) {
      return { decision: 'unevaluated', reason: 'workspace-changed', runner: plan.runner, messages: ['执行期间工作区发生变化，未更新保护基线。'] }
    }
    if (result.status !== 0 || allFailing.length > 0) {
      return {
        decision: 'block',
        reason: 'advance-failures',
        runner: plan.runner,
        testResult: 'failed',
        failing: allFailing,
        messages: ['增量推进基线时存在失败用例，已拒绝更新保护基线。'],
      }
    }
    for (const rel of runFiles) {
      const s = stats.get(rel)
      if (!s || s.total <= 0 || s.failing > 0 || s.passedCases.length !== s.total - s.skipped) {
        return {
          decision: 'unevaluated',
          reason: 'incomplete-case-evidence',
          runner: plan.runner,
          messages: [`测试文件 ${rel} 缺少完整用例证据，未更新保护基线。`],
        }
      }
      freshStats.set(rel, s)
    }
  }

  const caseSet = new Set()
  const caseFiles = Object.create(null)
  const fileSkipped = Object.create(null)
  let total = 0
  let skipped = 0
  for (const rel of allTestFiles) {
    let passedCases, fileTotal, curFileSkipped
    if (freshStats.has(rel)) {
      const s = freshStats.get(rel)
      passedCases = s.passedCases
      fileTotal = s.total
      curFileSkipped = s.skipped
    } else {
      const entry = cache.files[rel]
      passedCases = entry.passedCases
      fileTotal = entry.cases
      curFileSkipped = entry.skipped || 0
    }
    for (const name of passedCases) {
      caseSet.add(name)
      caseFiles[name] = rel
    }
    fileSkipped[rel] = curFileSkipped
    total += fileTotal
    skipped += curFileSkipped
  }

  if (total <= 0 || caseSet.size !== total - skipped) {
    return {
      decision: 'unevaluated',
      reason: 'ambiguous-test-identity',
      runner: plan.runner,
      messages: ['存在重复或无法唯一标识的测试名称，未推进保护基线。'],
    }
  }

  if (runFiles.length > 0) {
    try {
      updateFileCache(root, plan.runner, {
        runtimeFingerprint: rt,
        trackedConfigHash: cfg,
        fileDeps: result.fileDeps || null,
        fileDurations: result.fileDurations || null,
        executedFiles: runFiles,
        caseEvents: result.caseEvents || [],
        truncatedFiles: result.truncatedFiles || [],
        allTestFiles,
      })
    } catch {}
  }

  const cases = [...caseSet]
  const assertions = baselineAssertions(root, cases, allTestFiles)
  const verifiedTreeDigest = options.verifiedTreeDigest || computeTreeDigest(root, { ref: 'HEAD' })
  publishProtection(root, {
    commit: head,
    runner: plan.runner,
    requirement: options.requirement || existing.requirement || '',
    cases,
    failing: [],
    total,
    skipped,
    caseFiles,
    assertions,
    origin: 'carryforward',
    previousBaselineId: existing.id,
    carriedFilesCount: carriedFiles.length,
    executedFilesCount: runFiles.length,
    ...(verifiedTreeDigest ? { verifiedTreeDigest } : {}),
    ...(options.verifiedGateMode ? { verifiedGateMode: options.verifiedGateMode } : {}),
    ...(options.verifiedScope ? { verifiedScope: options.verifiedScope } : {}),
  }, { overwrite: true })
  clearStaleMarkers(st)

  const reason = runFiles.length === 0 ? 'baseline-carried-forward' : 'baseline-advanced'
  const scope = runFiles.length === 0 ? 'none' : runFiles.length === allTestFiles.length ? 'full' : 'subset'
  return {
    decision: 'pass',
    reason,
    runner: plan.runner,
    scope,
    testResult: 'passed',
    protection: protectionFor(root),
    carryforward: {
      totalFiles: allTestFiles.length,
      carriedFiles: carriedFiles.length,
      executedFiles: runFiles.length,
      executedTargets: runFiles,
      previousCommit: existing.commit,
      commit: head,
    },
    messages: [
      runFiles.length === 0
        ? `已直接结转全部 ${carriedFiles.length} 个已验测试文件，保护基线推进至 ${head.slice(0, 8)}（零重跑，${cases.length} 项）。`
        : `已增量推进保护基线至 ${head.slice(0, 8)}：结转 ${carriedFiles.length} 个未变文件，仅实跑 ${runFiles.length} 个受影响/新增文件（共 ${cases.length} 项）。`,
    ],
  }
}

const UNAPPROVED_AUTO_ADVANCE_REASONS = new Set(['frozen-test', 'assertion-review', 'coverage-reduced', 'runner-changed', 'expectation-conflict'])

function isVerifiedRunForMode(run, mode) {
  if (!run || run.testResult !== 'passed') return false
  const okDecision = run.decision === 'pass' ||
    (run.decision === 'unevaluated' && run.scope === 'full' && FULL_PASSED_DELIVERY_ESCALATIONS.has(run.reason))
  if (!okDecision) return false
  const runMode = run.verifiedGateMode || run.policy?.values?.gateMode || 'smart'
  if (mode === 'strict') return run.scope === 'full' && (runMode === 'strict' || run.policy?.strict === true)
  if (mode === 'standard') return run.scope === 'full'
  return run.scope === 'full' || run.schedule?.reason === 'smart-milestone-closure'
}

export function maybeAutoAdvanceBaseline(projectRoot, options = {}) {
  const root = path.resolve(projectRoot)
  const st = stateFor(root)
  let existing
  try { existing = protectionFor(root) } catch { return { advanced: false, reason: 'invalid-protection' } }
  if (!existing) return { advanced: false, reason: 'baseline-required' }

  const head = headRevision(root)
  if (!head) return { advanced: false, reason: 'no-head' }
  if (head === existing.commit) return { advanced: false, reason: 'already-at-head' }
  if (!hasAncestor(root, existing.commit, head)) return { advanced: false, reason: 'unrelated-baseline' }

  if (options.blockedReason && UNAPPROVED_AUTO_ADVANCE_REASONS.has(options.blockedReason)) {
    return { advanced: false, reason: options.blockedReason }
  }

  // Must have no tracked/code uncommitted changes (ignorable tool metadata allowed)
  const cleanHead = cleanRevision(root, st)
  if (cleanHead !== head) return { advanced: false, reason: 'clean-revision-required' }

  // Safety guard: refuse auto-advance if any protected test file changed without explicit approval.
  try {
    const diffRes = spawnSync('git', ['--no-optional-locks', 'diff', '--name-only', '-z', existing.commit, head, '--', '.'], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 5000,
    })
    if (diffRes.status !== 0) return { advanced: false, reason: 'git-diff-failed' }
    const changed = (diffRes.stdout || '').split('\0').filter(Boolean)
    const protectedFiles = new Set(Object.values(existing.caseFiles || {}))
    if (protectedFiles.size > 0 && changed.some(f => protectedFiles.has(f))) {
      return { advanced: false, reason: 'frozen-test' }
    }
  } catch {
    return { advanced: false, reason: 'git-diff-failed' }
  }

  const headTreeDigest = computeTreeDigest(root, { ref: 'HEAD' })
  if (!headTreeDigest) return { advanced: false, reason: 'tree-digest-unavailable' }

  const mode = options.gateMode || options.verifiedGateMode || 'smart'
  let verifiedMatch = Boolean(options.verifiedTreeDigest && options.verifiedTreeDigest === headTreeDigest)
  let verifiedScope = options.verifiedScope || null
  let verifiedGateMode = options.verifiedGateMode || null

  const recentSummaries = listRuns(root, { limit: 10 }).items || []
  for (const s of recentSummaries) {
    if (UNAPPROVED_AUTO_ADVANCE_REASONS.has(s.reason) && s.decision !== 'pass') {
      if (s.commit === head) return { advanced: false, reason: s.reason }
    }
    if (!verifiedMatch && s.id) {
      try {
        const d = runDetail(root, s.id)
        if (d?.verifiedTreeDigest === headTreeDigest && isVerifiedRunForMode(d, mode)) {
          verifiedMatch = true
          verifiedScope = d.scope === 'full' ? 'full' : 'closure'
          verifiedGateMode = d.verifiedGateMode || d.policy?.values?.gateMode || mode
        }
      } catch {}
    }
  }
  if (!verifiedMatch) return { advanced: false, reason: 'not-verified' }

  // Only perform 0-second carryforward auto-advance (never silently trigger a slow full rerun post-commit)
  const plan = detect(root)
  if (!plan || plan.runner !== existing.runner) return { advanced: false, reason: 'runner-changed' }
  if (!SUPPORTED_RUNNERS.has(plan.runner) || (plan.runner === 'node-test' && !isSafeNodeSubsetEntry(root))) {
    return { advanced: false, reason: 'unsupported-auto-advance' }
  }

  const allTestFiles = discoverTestFiles(root, plan.runner)
  if (!allTestFiles.length) return { advanced: false, reason: 'no-tests-executed' }
  const cachePlan = planFromFileCache(root, plan.runner, {
    runtimeFingerprint: runtimeKey(root),
    trackedConfigHash: computeTrackedConfigHash(root),
    allTestFiles,
  })
  if (!cachePlan.ready || cachePlan.staleFiles.length > 0) {
    return { advanced: false, reason: 'cache-not-warm-for-carryforward' }
  }

  const result = advanceBaseline(root, {
    session: options.session,
    requirement: existing.requirement || '',
    verifiedTreeDigest: headTreeDigest,
    verifiedGateMode: verifiedGateMode || mode,
    verifiedScope: verifiedScope || 'closure',
  })
  return {
    advanced: result?.decision === 'pass',
    reason: result?.reason || 'unknown',
    result,
  }
}

export function approveBaselineFiles(projectRoot, options = {}) {
  const root = path.resolve(projectRoot)
  let existing
  try { existing = protectionFor(root) } catch (err) {
    return { decision: 'unevaluated', reason: 'invalid-protection', messages: [err.message] }
  }
  if (!existing) {
    return { decision: 'unevaluated', reason: 'baseline-required', messages: ['尚无保护基线，请先建立基线。'] }
  }
  if (!Array.isArray(options.files) || options.files.length === 0) {
    return { decision: 'unevaluated', reason: 'files-required', messages: ['请指定需要定向批准的测试文件路径列表。'] }
  }
  const reasonText = typeof options.reason === 'string' ? options.reason.trim() : ''
  if (reasonText.length < 4) {
    return { decision: 'unevaluated', reason: 'reason-required', messages: ['定向批准测试文件必须提供至少 4 个字符的变更依据。'] }
  }

  const plan = detect(root)
  if (!plan) {
    return { decision: 'unevaluated', reason: 'no-test-stack', messages: ['未识别到可运行的测试栈。'] }
  }
  if (plan.runner !== existing.runner) {
    return {
      decision: 'unevaluated',
      reason: 'runner-changed',
      messages: [`测试入口与保护基线不一致（基线 ${existing.runner}，当前 ${plan.runner}），无法定向批准。`],
    }
  }
  if (!SUPPORTED_RUNNERS.has(plan.runner) || (plan.runner === 'node-test' && !isSafeNodeSubsetEntry(root))) {
    return {
      decision: 'unevaluated',
      reason: 'unsupported-protection',
      messages: ['当前测试入口不支持按文件定向批准，请改用完整基线重建。'],
    }
  }

  const allTestFiles = discoverTestFiles(root, plan.runner)
  const allSet = new Set(allTestFiles)
  const normalized = []
  for (const raw of options.files) {
    const rel = normalizeApprovedTarget(root, raw, allSet)
    if (!rel) {
      return {
        decision: 'unevaluated',
        reason: 'invalid-approval-file',
        messages: [`非法或未被识别的测试文件：${String(raw)}`],
      }
    }
    normalized.push(rel)
  }
  const targetFiles = [...new Set(normalized)].sort()
  const beforeHashes = Object.create(null)
  for (const rel of targetFiles) {
    beforeHashes[rel] = hash(fs.readFileSync(localFile(root, rel)))
  }

  const oldCaseSet = new Set()
  const existingCaseFiles = existing.caseFiles && typeof existing.caseFiles === 'object' ? existing.caseFiles : null
  const existingCfComplete = Boolean(existingCaseFiles && Object.keys(existingCaseFiles).length === (existing.cases || []).length)
  const existingCfOwners = new Set(existingCaseFiles ? Object.values(existingCaseFiles) : [])
  for (const rel of targetFiles) {
    if (existingCaseFiles && (existingCfComplete || existingCfOwners.has(rel))) {
      for (const [name, owner] of Object.entries(existingCaseFiles)) {
        if (owner === rel) oldCaseSet.add(name)
      }
      continue
    }
    if (plan.runner === 'pytest' || plan.runner === 'unittest') {
      for (const name of existing.cases || []) {
        if (String(name).startsWith(rel + '::')) oldCaseSet.add(name)
      }
      continue
    }
    const show = spawnSync('git', ['show', `${existing.commit}:${rel}`], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    })
    if (show.status === 0) {
      const oldNames = testNames(rel, show.stdout || '')
      if (oldNames.length === 0 && (show.stdout || '').trim().length > 0) {
        return {
          decision: 'unevaluated',
          reason: 'scoped-approval-unmapped',
          messages: [`无法从旧基线提交定位 ${rel} 内的用例名，请改用 advanceBaseline 更新。`],
        }
      }
      const existingSet = new Set(existing.cases || [])
      for (const n of oldNames) {
        if (existingSet.has(n)) oldCaseSet.add(n)
      }
    }
  }

  const { result, stats, allFailing } = runSubsetFiles(root, plan, targetFiles, options.budgetMs)
  const prob = spawnProblem(result)
  if (prob) {
    return { decision: 'unevaluated', reason: prob, runner: plan.runner, messages: [`定向批准执行异常（${prob}），未更新保护基线。`] }
  }
  if (result.status !== 0 || allFailing.length > 0) {
    return {
      decision: 'block',
      reason: 'approval-failures',
      runner: plan.runner,
      testResult: 'failed',
      failing: allFailing,
      messages: ['定向批准的测试文件存在失败用例，已拒绝更新保护基线。'],
    }
  }

  const newPassedCases = []
  let runTotalSkipped = 0
  for (const rel of targetFiles) {
    const s = stats.get(rel)
    if (!s || s.total <= 0 || s.failing > 0 || s.passedCases.length !== s.total - s.skipped) {
      return {
        decision: 'unevaluated',
        reason: 'incomplete-case-evidence',
        runner: plan.runner,
        messages: [`测试文件 ${rel} 缺少完整用例证据，未更新保护基线。`],
      }
    }
    const curHash = hash(fs.readFileSync(localFile(root, rel)))
    if (curHash !== beforeHashes[rel]) {
      return {
        decision: 'unevaluated',
        reason: 'workspace-changed',
        runner: plan.runner,
        messages: [`测试文件 ${rel} 在验证期间发生变化，未更新保护基线。`],
      }
    }
    for (const n of s.passedCases) newPassedCases.push(n)
    runTotalSkipped += s.skipped
  }

  const rt = runtimeKey(root)
  const cfg = computeTrackedConfigHash(root)
  try {
    updateFileCache(root, plan.runner, {
      runtimeFingerprint: rt,
      trackedConfigHash: cfg,
      fileDeps: result.fileDeps || null,
      fileDurations: result.fileDurations || null,
      executedFiles: targetFiles,
      caseEvents: result.caseEvents || [],
      truncatedFiles: result.truncatedFiles || [],
      allTestFiles,
    })
  } catch {}

  const retainedCases = (existing.cases || []).filter(n => !oldCaseSet.has(n))
  const newCasesList = [...new Set([...retainedCases, ...newPassedCases])]
  if (newCasesList.length !== retainedCases.length + newPassedCases.length) {
    return {
      decision: 'unevaluated',
      reason: 'ambiguous-test-identity',
      runner: plan.runner,
      messages: ['定向批准的测试文件存在与未变更文件重名的用例，已拒绝更新保护基线。'],
    }
  }
  const newFailing = (existing.failing || []).filter(n => !oldCaseSet.has(n))
  const newCaseFiles = { ...(existingCaseFiles || {}) }
  for (const oldName of oldCaseSet) delete newCaseFiles[oldName]
  for (const rel of targetFiles) {
    const s = stats.get(rel)
    for (const n of s.passedCases) newCaseFiles[n] = rel
  }
  const targetSet = new Set(targetFiles)
  const newAssertions = (existing.assertions || [])
    .filter(r => !targetSet.has(r.file))
    .concat(baselineAssertions(root, newPassedCases, targetFiles))
  const prevFileSkipped = existing.fileSkipped && typeof existing.fileSkipped === 'object' ? { ...existing.fileSkipped } : Object.create(null)
  let oldTargetSkipped = 0
  let allTargetSkippedKnown = true
  for (const rel of targetFiles) {
    if (Object.hasOwn(prevFileSkipped, rel) && Number.isFinite(prevFileSkipped[rel])) {
      oldTargetSkipped += prevFileSkipped[rel]
    } else {
      allTargetSkippedKnown = false
    }
    prevFileSkipped[rel] = stats.get(rel)?.skipped || 0
  }
  const newSkipped = allTargetSkippedKnown
    ? Math.max(0, (existing.skipped || 0) - oldTargetSkipped + runTotalSkipped)
    : Math.max(0, Object.values(prevFileSkipped).reduce((a, b) => a + (Number(b) || 0), 0))
  const newTotal = newCasesList.length + newSkipped
  const approvedFiles = { ...(existing.approvedFiles || {}), ...beforeHashes }

  const { id: _oldId, at: _oldAt, schemaVersion: _oldSchema, ...restExisting } = existing
  publishProtection(root, {
    ...restExisting,
    cases: newCasesList,
    failing: newFailing,
    total: newTotal,
    skipped: newSkipped,
    caseFiles: newCaseFiles,
    fileSkipped: prevFileSkipped,
    assertions: newAssertions,
    approvedFiles,
    lastScopedApproval: {
      files: targetFiles,
      reason: reasonText,
      at: new Date().toISOString(),
    },
  }, { overwrite: true })

  return {
    decision: 'pass',
    reason: 'baseline-files-approved',
    runner: plan.runner,
    scope: 'subset',
    testResult: 'passed',
    approvedFiles: targetFiles,
    protection: protectionFor(root),
    messages: [`已定向批准并更新 ${targetFiles.length} 个测试文件的基线分片（${newPassedCases.length} 项），其余未变测试保持原保护不变。`],
  }
}
