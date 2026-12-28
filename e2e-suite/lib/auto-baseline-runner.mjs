import fs from 'node:fs'
import { atomicWriteJson, protectionFor } from './project-store.mjs'
import { runGate } from './gate-core.mjs'
import { loadFileCache } from './test-cache.mjs'
import { autoBaselineStatePath, prepareBaselineFromHead, readAutoBaselineState } from './auto-baseline.mjs'

const mode = process.argv[2]

if (mode === '--isolated-prepare') {
  const cloneModule = process.argv[3]
  const outIdx = process.argv.indexOf('--output-file')
  const outFile = (outIdx >= 0 && process.argv[outIdx + 1]) || process.env.E2E_AUTO_BASELINE_OUT || ''
  const raw = fs.readFileSync(0, 'utf8')
  const spec = JSON.parse(raw || '{}')
  const once = { foregroundBudgetMs: spec.budgetMs }
  if (spec.profile) once.profile = spec.profile
  const result = runGate(cloneModule, {
    prepare: true,
    session: process.env.E2E_SUITE_SESSION_ID || undefined,
    requirement: spec.requirement || '自动基线（HEAD 快照）',
    once,
  })
  let protection = null
  try { protection = protectionFor(cloneModule) } catch {}
  let fileCache = null
  try {
    const cacheRunner = result?.runner || protection?.runner
    if (cacheRunner) {
      const loaded = loadFileCache(cloneModule, cacheRunner)
      if (loaded && Object.keys(loaded.files).length > 0) fileCache = loaded
    }
  } catch {}
  const payload = JSON.stringify({ result, protection, ...(fileCache ? { fileCache } : {}) })
  if (outFile) {
    try { fs.writeFileSync(outFile, payload, 'utf8') } catch {}
  } else {
    process.stdout.write(payload)
  }
  process.exit(0)
} else if (mode === '--background') {
  const spec = JSON.parse(process.env.E2E_SUITE_AUTO_BASELINE_SPEC || '{}')
  const prior = readAutoBaselineState(spec.root)
  const startedAt = prior?.startedAt || new Date().toISOString()
  let tempCleanup = null
  const watchdogMs = Math.max(60_000, (Number(spec.budgetMs) || 600_000) + 90_000)
  const watchdog = setTimeout(() => {
    try { if (typeof tempCleanup === 'function') tempCleanup() } catch {}
    try {
      atomicWriteJson(autoBaselineStatePath(spec.root), {
        state: 'failed',
        commit: prior?.commit || null,
        runner: prior?.runner || null,
        isolated: prior?.isolated ?? true,
        reason: 'timeout',
        message: '后台自动基线超时退出',
        startedAt,
        finishedAt: new Date().toISOString(),
        pid: process.pid,
      })
    } catch {}
    process.exit(1)
  }, watchdogMs)
  watchdog.unref()
  let next
  try {
    const res = prepareBaselineFromHead(spec.root, {
      session: spec.session || undefined,
      requirement: spec.requirement || '',
      budgetMs: spec.budgetMs,
      trigger: 'auto-baseline',
      onTempCreated: fn => { tempCleanup = fn },
    })
    const ready = res.decision === 'pass' || res.reason === 'already-prepared'
    next = {
      state: ready ? 'ready' : res.reason === 'no-tests-executed' ? 'skipped' : 'failed',
      commit: res.protection?.commit || prior?.commit || null,
      runner: res.runner || res.protection?.runner || prior?.runner || null,
      isolated: !!res.isolated,
      reason: res.reason,
      runId: res.runId || null,
      protectionId: res.protection?.id || null,
      cases: res.protection?.cases?.length ?? null,
      failing: res.protection?.failing?.length ?? res.failing?.length ?? 0,
      message: res.messages?.[0] || null,
      startedAt,
      finishedAt: new Date().toISOString(),
      pid: process.pid,
    }
  } catch (error) {
    next = {
      state: 'failed',
      commit: prior?.commit || null,
      runner: prior?.runner || null,
      isolated: prior?.isolated ?? true,
      reason: 'internal-error',
      message: String(error?.message || error),
      startedAt,
      finishedAt: new Date().toISOString(),
      pid: process.pid,
    }
  } finally {
    clearTimeout(watchdog)
  }
  try { atomicWriteJson(autoBaselineStatePath(spec.root), next) } catch {}
  process.exit(0)
}
