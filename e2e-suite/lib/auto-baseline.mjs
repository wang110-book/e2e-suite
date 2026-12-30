import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runGate } from './gate-core.mjs'
import { detect } from './runner-detect.mjs'
import { headRevision, status } from './gate-state.mjs'
import { getGitStatusSync } from './git-status-cache.mjs'
import { appendRun, protectionFor, publishProtection, settingsFor } from './project-store.mjs'
import { stateFor, atomicWriteJson, projectDir, safeRmSync } from './store-primitives.mjs'
import { runtimeKey } from './smart-schedule.mjs'
import { importFileCache } from './test-cache.mjs'

export const PROTECTED_RUNNERS = new Set(['node-test', 'pytest', 'unittest', 'vitest', 'jest'])
const DEFAULT_BG_BUDGET_MS = 600_000
const RUNNING_STALE_MS = 15 * 60 * 1000
const COOLDOWN_MS = 10 * 60 * 1000
const RUNNER_PATH = fileURLToPath(new URL('./auto-baseline-runner.mjs', import.meta.url))

export const autoBaselineStatePath = root => path.join(projectDir(root), 'auto-baseline.json')
const epochPath = root => path.join(projectDir(root), 'baseline-epoch')

export function readBaselineEpoch(root) {
  try { return fs.readFileSync(epochPath(root), 'utf8').trim() } catch { return '0' }
}

export function bumpBaselineEpoch(root) {
  const next = String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8)
  try { fs.mkdirSync(projectDir(root), { recursive: true, mode: 0o700 }) } catch {}
  try { fs.writeFileSync(epochPath(root), next, { encoding: 'utf8', mode: 0o600 }) } catch {}
  return next
}

export function canPublishPreparedBaseline(root, startEpoch) {
  return readBaselineEpoch(root) === startEpoch
}

function gitEnv() {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  return env
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e?.code === 'EPERM'
  }
}

export function readAutoBaselineState(root) {
  let data = null
  try { data = JSON.parse(fs.readFileSync(autoBaselineStatePath(root), 'utf8')) }
  catch { return null }
  if (!data || typeof data !== 'object') return null
  if (data.state === 'running') {
    const startedMs = Date.parse(data.startedAt || '')
    const staleMs = Math.max(RUNNING_STALE_MS, (Number(data.budgetMs) || DEFAULT_BG_BUDGET_MS) + 120_000)
    const expired = !Number.isFinite(startedMs) || (Date.now() - startedMs) >= staleMs
    const alive = data.pid === null ? !expired : isProcessAlive(data.pid)
    if (expired || !alive) {
      const next = { ...data, state: 'interrupted', finishedAt: new Date().toISOString(), reason: 'worker-exited' }
      try { atomicWriteJson(autoBaselineStatePath(root), next) } catch {}
      return next
    }
  }
  return data
}

export function clearAutoBaselineState(root) {
  try { fs.unlinkSync(autoBaselineStatePath(root)) }
  catch (e) { if (e?.code !== 'ENOENT') throw e }
}

function isWorktreeClean(root) {
  if (fs.existsSync(stateFor(root).markerPath)) return false
  const snap = getGitStatusSync(root, { fresh: true })
  return snap.ok && snap.isRepo && snap.clean
}

function linkNodeModules(sourceDir, targetDir, excludeRel, excludeFile, createdLinks) {
  const src = path.join(sourceDir, 'node_modules')
  const dst = path.join(targetDir, 'node_modules')
  if (!fs.existsSync(src) || fs.existsSync(dst)) return
  try {
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true })
    fs.appendFileSync(excludeFile, `\n${excludeRel}\n`)
    fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir')
    createdLinks.push(dst)
  } catch { /* 符号链接/联接不可用时仍继续在无缓存链接下尝试 */ }
}

export function prepareBaselineFromHead(root, options = {}) {
  const { session, requirement, trigger = 'auto-baseline' } = options
  const rawBudget = Number(options.budgetMs)
  const budgetMs = Number.isFinite(rawBudget) ? Math.max(5_000, Math.min(3_600_000, Math.round(rawBudget))) : DEFAULT_BG_BUDGET_MS

  const existing = protectionFor(root)
  if (existing) {
    return { decision: 'unevaluated', reason: 'already-prepared', protection: existing, messages: ['已有保护基线，未覆盖。'] }
  }

  status(root)
  const startEpoch = readBaselineEpoch(root)
  const head = headRevision(root)
  if (!head) {
    return { decision: 'unevaluated', reason: 'clean-revision-required', messages: ['需要至少一次 Git 提交才能基于 HEAD 建立保护基线。'] }
  }

  const plan = detect(root)
  if (!plan || !PROTECTED_RUNNERS.has(plan.runner)) {
    return { decision: 'unevaluated', reason: 'unsupported-protection', messages: ['当前支持有用例证据的 Node、pytest、unittest、Vitest 与 Jest 修改前基线。'] }
  }

  if (isWorktreeClean(root)) {
    return runGate(root, {
      prepare: true,
      session,
      requirement: requirement || '自动基线',
      once: { foregroundBudgetMs: budgetMs },
    })
  }

  const rootReal = fs.realpathSync.native(root)
  const repoTop = fs.realpathSync.native(execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: rootReal, encoding: 'utf8', windowsHide: true, timeout: 5000,
  }).trim())
  const relPrefix = path.relative(repoTop, rootReal).replaceAll('\\', '/')

  let autocrlf = null
  try {
    const res = spawnSync('git', ['config', '--get', 'core.autocrlf'], {
      cwd: rootReal, encoding: 'utf8', windowsHide: true, timeout: 3000,
    })
    if (res.status === 0 && res.stdout.trim()) autocrlf = res.stdout.trim()
  } catch {}

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-auto-baseline-'))
  const cloneDir = path.join(tmpBase, 'repo')
  const tmpHome = path.join(tmpBase, 'home')
  const createdLinks = []
  const startedAt = Date.now()
  let safeToRemoveTmp = true

  try {
    const env = gitEnv()
    execFileSync('git', ['clone', '--no-hardlinks', '--local', '--no-checkout', '--quiet', repoTop, cloneDir], {
      env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30_000,
    })
    if (autocrlf !== null) {
      execFileSync('git', ['config', 'core.autocrlf', autocrlf], {
        cwd: cloneDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 5000,
      })
    }
    execFileSync('git', ['checkout', '--detach', '--quiet', head], {
      cwd: cloneDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 20_000,
    })

    const cloneModule = relPrefix ? path.join(cloneDir, ...relPrefix.split('/')) : cloneDir
    const excludeFile = path.join(cloneDir, '.git', 'info', 'exclude')
    linkNodeModules(repoTop, cloneDir, '/node_modules', excludeFile, createdLinks)
    if (relPrefix) {
      linkNodeModules(rootReal, cloneModule, `/${relPrefix}/node_modules`, excludeFile, createdLinks)
    }

    const cfg = settingsFor(rootReal, session)
    const outFile = path.join(tmpBase, 'isolated-result.json')
    const elapsedPrepareMs = Math.max(0, Date.now() - startedAt)
    const remainingBudgetMs = Math.max(10_000, budgetMs - elapsedPrepareMs)
    if (typeof options.onTempCreated === 'function') {
      try {
        options.onTempCreated(() => {
          for (const linkPath of createdLinks) {
            try { fs.unlinkSync(linkPath) } catch {}
          }
          try { fs.rmSync(tmpBase, { recursive: true, force: true }) } catch {}
        })
      } catch {}
    }
    const childEnv = {
      ...process.env,
      E2E_SUITE_HOME: tmpHome,
      E2E_SUITE_AUTO_BASELINE: '0',
      E2E_SUITE_SESSION_ID: session || '',
      E2E_AUTO_BASELINE_OUT: outFile,
      E2E_GATE_NO_CHILD_COV: '1',
    }
    delete childEnv.NODE_V8_COVERAGE
    delete childEnv.E2E_GATE_OWN_CHILD_COV
    if ((plan.runner === 'pytest' || plan.runner === 'unittest') && plan.test?.cmd && path.isAbsolute(plan.test.cmd) && fs.existsSync(plan.test.cmd)) {
      childEnv.E2E_SUITE_PYTHON = plan.test.cmd
    }
    const child = spawnSync(process.execPath, [RUNNER_PATH, '--isolated-prepare', cloneModule, '--output-file', outFile], {
      cwd: cloneModule,
      env: childEnv,
      input: JSON.stringify({
        requirement: requirement || '自动基线（HEAD 快照）',
        budgetMs: remainingBudgetMs,
        gateMode: cfg.values.gateMode,
      }),
      stdio: ['pipe', 'ignore', 'ignore'],
      encoding: 'utf8',
      timeout: remainingBudgetMs + 30_000,
      windowsHide: true,
    })

    let payload = null
    try { payload = JSON.parse(fs.readFileSync(outFile, 'utf8')) } catch {
      try { payload = JSON.parse(child.stdout || '') } catch {}
    }
    const res = payload?.result
    const iso = payload?.protection
    if (res?.decision === 'pass' && iso && iso.commit === head && iso.runner === plan.runner && iso.total > 0) {
      if (!canPublishPreparedBaseline(rootReal, startEpoch)) {
        return { decision: 'unevaluated', reason: 'baseline-reset-during-prepare', messages: ['基线在采集期间已被重置，放弃写入旧基线。'] }
      }
      const concurrent = protectionFor(rootReal)
      if (concurrent) {
        return { decision: 'unevaluated', reason: 'already-prepared', protection: concurrent, messages: ['已有保护基线，未覆盖。'] }
      }
      publishProtection(rootReal, {
        commit: iso.commit,
        runner: iso.runner,
        requirement: iso.requirement,
        cases: iso.cases,
        failing: iso.failing,
        total: iso.total,
        skipped: iso.skipped,
        ...(iso.caseFiles ? { caseFiles: iso.caseFiles } : {}),
        assertions: iso.assertions,
        origin: 'auto-head',
      })
      const published = protectionFor(rootReal)
      try {
        if (payload?.fileCache?.files && Object.keys(payload.fileCache.files).length > 0) {
          const dotenvFiles = ['.env', '.env.local', '.env.test', '.env.test.local']
          let envMatches = true
          for (const f of dotenvFiles) {
            const pA = path.join(cloneModule, f)
            const pB = path.join(rootReal, f)
            const exA = fs.existsSync(pA)
            const exB = fs.existsSync(pB)
            if (exA !== exB) { envMatches = false; break }
            if (exA && !fs.readFileSync(pA).equals(fs.readFileSync(pB))) { envMatches = false; break }
          }
          if (envMatches) {
            const rt = runtimeKey(rootReal)
            importFileCache(rootReal, published.runner, payload.fileCache, { runtimeFingerprint: rt })
          }
        }
      } catch {}
      const failingSet = new Set(published.failing)
      const passed = published.cases.filter(c => !failingSet.has(c))
      const durationMs = Math.max(0, Date.now() - startedAt)
      const reason = published.failing.length ? 'prepared-failures' : 'green'
      const testResult = published.failing.length ? 'failed' : 'passed'
      const run = appendRun(rootReal, session, {
        trigger,
        commit: head,
        runner: published.runner,
        decision: 'pass',
        reason,
        testResult,
        scope: 'full',
        module: '.',
        isolated: true,
        protection: { id: published.id, commit: head, failing: published.failing.length },
        failing: published.failing,
        passed,
        evidence: { total: published.total, skipped: published.skipped },
        durationMs,
      })
      return {
        decision: 'pass',
        reason,
        testResult,
        scope: 'full',
        runner: published.runner,
        isolated: true,
        runId: run.id,
        protection: published,
        failing: published.failing,
        messages: [`已从干净 HEAD 快照建立修改前基线，记录 ${published.cases.length} 项，失败 ${published.failing.length} 项（未改动当前未提交文件）。`],
      }
    }

    return {
      decision: res?.decision || 'unevaluated',
      reason: res?.reason || 'auto-baseline-failed',
      testResult: res?.testResult || 'unknown',
      scope: res?.scope || 'none',
      runner: plan.runner,
      isolated: true,
      failing: res?.failing || [],
      messages: res?.messages || ['未能从干净 HEAD 快照建立保护基线。'],
    }
  } finally {
    for (const link of createdLinks) {
      try { fs.unlinkSync(link) }
      catch {
        try { fs.rmdirSync(link) } catch { safeToRemoveTmp = false }
      }
    }
    if (safeToRemoveTmp) safeRmSync(tmpBase)
  }
}

export function ensureAutoBaseline(root, options = {}) {
  if (process.env.E2E_SUITE_AUTO_BASELINE === '0' && options.force !== true) {
    return { triggered: false, status: 'disabled' }
  }
  const cfg = settingsFor(root, options.session)
  if (options.force !== true && cfg.values.autoBaseline === false) {
    return { triggered: false, status: 'disabled' }
  }
  if (protectionFor(root)) {
    return { triggered: false, status: 'ready' }
  }
  const head = headRevision(root)
  const plan = detect(root)
  if (!head || !plan || !PROTECTED_RUNNERS.has(plan.runner)) {
    return { triggered: false, status: 'ineligible', reason: !head ? 'no-git-head' : 'unsupported-protection' }
  }

  const existing = readAutoBaselineState(root)
  if (existing?.state === 'running') {
    return { triggered: false, status: 'running', job: existing }
  }
  if (options.force !== true && existing && existing.commit === head && ['failed', 'skipped'].includes(existing.state)) {
    const finishedMs = Date.parse(existing.finishedAt || existing.startedAt || '')
    if (Number.isFinite(finishedMs) && (Date.now() - finishedMs) < COOLDOWN_MS) {
      return { triggered: false, status: existing.state, job: existing }
    }
  }

  const envBudget = Number(process.env.E2E_SUITE_AUTO_BASELINE_BUDGET_MS)
  const budgetMs = options.budgetMs || (Number.isFinite(envBudget) && envBudget > 0 ? envBudget : Math.max(DEFAULT_BG_BUDGET_MS, cfg.values.foregroundBudgetMs || 0))
  const rootReal = fs.realpathSync.native(root)
  const lockPath = autoBaselineStatePath(rootReal) + '.lock'
  let lockFd = null
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true })
    try {
      lockFd = fs.openSync(lockPath, 'wx')
    } catch (err) {
      if (err?.code === 'EEXIST') {
        try {
          const st = fs.statSync(lockPath)
          if (Date.now() - st.mtimeMs > 60_000) {
            fs.unlinkSync(lockPath)
            lockFd = fs.openSync(lockPath, 'wx')
          } else {
            return { triggered: false, status: 'running', job: existing }
          }
        } catch {
          return { triggered: false, status: 'running', job: existing }
        }
      } else {
        throw err
      }
    }
    const isolated = !isWorktreeClean(rootReal)
    const startedAt = new Date().toISOString()
    const runningState = {
      state: 'running',
      commit: head,
      runner: plan.runner,
      isolated,
      startedAt,
      budgetMs,
      pid: null,
    }
    atomicWriteJson(autoBaselineStatePath(rootReal), runningState)

    const spec = {
      root: rootReal,
      session: options.session || null,
      requirement: options.requirement || '',
      budgetMs,
    }

    let child
    try {
      child = spawn(process.execPath, [RUNNER_PATH, '--background'], {
        cwd: rootReal,
        env: {
          ...process.env,
          E2E_SUITE_AUTO_BASELINE_SPEC: JSON.stringify(spec),
        },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch (spawnErr) {
      try { fs.rmSync(autoBaselineStatePath(rootReal), { force: true }) } catch {}
      throw spawnErr
    }
    const latest = readAutoBaselineState(rootReal)
    if (latest?.state === 'running' && latest.startedAt === startedAt) {
      try { atomicWriteJson(autoBaselineStatePath(rootReal), { ...latest, pid: child.pid ?? null }) } catch {}
    }
    child.unref()
    return { triggered: true, status: 'running', commit: head, runner: plan.runner, isolated, budgetMs, pid: child.pid }
  } finally {
    if (lockFd !== null) {
      try { fs.closeSync(lockFd) } catch {}
      try { fs.unlinkSync(lockPath) } catch {}
    }
  }
}
