/**
 * Per-Test-File Runtime Dependency Graph + Content-Addressable Result Cache.
 *
 * Grounded in Datadog ITR, pytest-testmon, and Bazel/Nx CAS:
 *   - Every test file stores the exact runtime dependency set it executed/read,
 *     each dependency's SHA-256 content hash, the runtime/env fingerprint,
 *     and the tracked root config hash.
 *   - On the next run, a test file is fresh iff it previously PASSED with verified
 *     non-empty runtime deps and cases > 0, and every hash still matches.
 *   - Previous failures, new files, and dependency/config/runtime changes are
 *     deterministically marked stale and prioritized:
 *       previous-failure -> new-test -> unit/ -> fastest durationMs.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { atomicWriteFile, projectDir, withFileLock } from './store-primitives.mjs'

export const CACHE_VERSION = 1
const MAX_HASH_BYTES = 16 * 1024 * 1024
const DEFAULT_UNKNOWN_MS = 1500

export const PACKAGE_JSON_RUNTIME_FIELDS = Object.freeze([
  'name',
  'type',
  'main',
  'module',
  'exports',
  'imports',
  'bin',
  'scripts',
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'overrides',
  'resolutions',
  'engines',
  'packageManager',
  'workspaces',
  'jest',
  'vitest',
  'mocha',
  'ava',
  'tap',
  'babel',
  'eslintConfig',
  'browserslist',
  'sideEffects',
  'files',
])
const PACKAGE_JSON_RUNTIME_SET = new Set(PACKAGE_JSON_RUNTIME_FIELDS)

function canonicalizeJson(value) {
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  if (value && typeof value === 'object') {
    const out = {}
    for (const k of Object.keys(value).sort()) {
      out[k] = canonicalizeJson(value[k])
    }
    return out
  }
  return value
}

export function semanticPackageJsonHash(rawText) {
  const raw = typeof rawText === 'string' ? rawText : String(rawText ?? '')
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return crypto.createHash('sha256').update(raw).digest('hex')
    }
    const subset = {}
    for (const key of PACKAGE_JSON_RUNTIME_FIELDS) {
      if (Object.hasOwn(parsed, key)) subset[key] = canonicalizeJson(parsed[key])
    }
    return crypto.createHash('sha256').update(JSON.stringify(subset)).digest('hex')
  } catch {
    return crypto.createHash('sha256').update(raw).digest('hex')
  }
}

export function isPackageJsonRuntimeField(key) {
  return PACKAGE_JSON_RUNTIME_SET.has(key)
}

function findNearestSubPackageJson(projectRoot, testRel) {
  if (!testRel || typeof testRel !== 'string') return null
  const root = path.resolve(projectRoot)
  let dir = path.posix.dirname(testRel.replace(/\\/g, '/'))
  while (dir && dir !== '.' && dir !== '/') {
    const relPkg = `${dir}/package.json`
    const full = path.resolve(root, relPkg)
    if (full.startsWith(root + path.sep)) {
      try {
        const st = fs.lstatSync(full, { throwIfNoEntry: false })
        if (st && st.isFile() && !st.isSymbolicLink() && st.size <= MAX_HASH_BYTES) {
          return relPkg
        }
      } catch {}
    }
    const parent = path.posix.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function readSubPackageHash(projectRoot, relPkg, memo) {
  const cacheKey = `subpkg:${relPkg}`
  if (memo && memo.has(cacheKey)) return memo.get(cacheKey)
  let out = null
  try {
    const full = path.join(projectRoot, relPkg)
    const st = fs.lstatSync(full, { throwIfNoEntry: false })
    if (!st) out = null
    else if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_HASH_BYTES) out = '__UNCACHEABLE__'
    else out = semanticPackageJsonHash(fs.readFileSync(full, 'utf8'))
  } catch {
    out = '__UNCACHEABLE__'
  }
  if (memo) memo.set(cacheKey, out)
  return out
}
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.next',
  '.nuxt',
  '.turbo',
  'tmp',
  'temp',
])

export const TRACKED_CONFIG_FILES = [
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'tsconfig.json',
  'jsconfig.json',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'requirements.txt',
  'requirements-dev.txt',
  'poetry.lock',
  'Pipfile',
  'Pipfile.lock',
  'uv.lock',
  'pytest.ini',
  'tox.ini',
  'conftest.py',
  'tests/conftest.py',
  'test/conftest.py',
]

const STAT_HASH_CACHE = new Map()
const MAX_STAT_HASH_CACHE = 4096

const NODE_TEST_RE = /(?:^|\/)(?:test\.[cm]?js|[^/]+\.(?:test|spec)\.[cm]?js)$/
const PY_TEST_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)$/
const SUPPORT_DIR_RE = /(?:^|\/)(?:fixtures|mocks|__mocks__|factories|testdata|__fixtures__|__snapshots__|harness)\//i

const isWin = process.platform === 'win32'

function realpathSafe(p) {
  let resolved = path.resolve(p)
  try {
    resolved = fs.realpathSync.native(resolved)
  } catch {
    try { resolved = fs.realpathSync(resolved) } catch {}
  }
  return resolved
}

const VIRTUAL_FILE_RE = /^\[.+\]$/

function normalizeRepoRel(projectRoot, filePath, rootRealPrecomputed = null, relMemo = null) {
  if (!filePath || typeof filePath !== 'string') return null
  const trimmed = filePath.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  if (relMemo && relMemo.has(trimmed)) return relMemo.get(trimmed)
  const rootReal = (rootRealPrecomputed || realpathSafe(projectRoot)).replace(/[\\/]+$/, '')
  const rootCmp = isWin ? rootReal.toLowerCase() : rootReal
  const abs = path.isAbsolute(trimmed) ? realpathSafe(trimmed) : realpathSafe(path.join(rootReal, trimmed))
  const absCmp = isWin ? abs.toLowerCase() : abs
  const sep = path.sep
  let res = null
  if (absCmp.startsWith(rootCmp + sep)) {
    const rel = path.relative(rootReal, abs).replace(/\\/g, '/')
    const base = path.posix.basename(rel)
    if (rel && !VIRTUAL_FILE_RE.test(base) && rel !== '.git' && !rel.startsWith('.git/') && !rel.startsWith('node_modules/') && !rel.includes('/node_modules/')) {
      res = rel
    }
  }
  if (relMemo) relMemo.set(trimmed, res)
  return res
}

function hashFile(projectRoot, rel, memo) {
  if (memo && memo.has(rel)) return memo.get(rel)
  let out = null
  try {
    const full = path.join(projectRoot, rel)
    const st = fs.lstatSync(full, { throwIfNoEntry: false })
    if (!st) {
      out = null
    } else if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_HASH_BYTES) {
      out = '__UNCACHEABLE__'
    } else {
      const cacheKey = isWin ? full.toLowerCase() : full
      const cached = STAT_HASH_CACHE.get(cacheKey)
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        STAT_HASH_CACHE.delete(cacheKey)
        STAT_HASH_CACHE.set(cacheKey, cached)
        out = cached.hash
      } else {
        out = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')
        if (STAT_HASH_CACHE.size >= MAX_STAT_HASH_CACHE) {
          const oldest = STAT_HASH_CACHE.keys().next().value
          if (oldest !== undefined) STAT_HASH_CACHE.delete(oldest)
        }
        STAT_HASH_CACHE.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, hash: out })
      }
    }
  } catch {
    out = '__UNCACHEABLE__'
  }
  if (memo) memo.set(rel, out)
  return out
}

export function cachePath(projectRoot) {
  return path.join(projectDir(projectRoot), 'gate-state', 'file-cache-v1.json')
}

export function clearFileCache(projectRoot) {
  try {
    fs.rmSync(cachePath(projectRoot), { force: true })
  } catch {}
}

export function computeTrackedConfigHash(projectRoot) {
  const h = crypto.createHash('sha256')
  const memo = new Map()
  const rows = []
  for (const rel of TRACKED_CONFIG_FILES) {
    if (rel === 'package.json') {
      let pkgHash = null
      try {
        const full = path.join(projectRoot, rel)
        const st = fs.lstatSync(full, { throwIfNoEntry: false })
        if (!st) pkgHash = null
        else if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_HASH_BYTES) pkgHash = '__UNCACHEABLE__'
        else pkgHash = semanticPackageJsonHash(fs.readFileSync(full, 'utf8'))
      } catch {
        pkgHash = '__UNCACHEABLE__'
      }
      rows.push([rel, pkgHash])
    } else {
      rows.push([rel, hashFile(projectRoot, rel, memo)])
    }
  }
  h.update(JSON.stringify({ v: CACHE_VERSION, rows }))
  return h.digest('hex')
}

export function discoverTestFiles(projectRoot, runner) {
  const re = runner === 'node-test'
    ? NODE_TEST_RE
    : (runner === 'unittest' || runner === 'pytest')
      ? PY_TEST_RE
      : null
  if (!re) return []
  const root = path.resolve(projectRoot)
  // Prefer Git native ls-files (honors .gitignore without maintaining a hand-rolled SKIP_DIRS list).
  if (process.env.TEST_GATE_GIT_CHECK !== '0') {
    try {
      const res = spawnSync('git', ['--no-optional-locks', 'ls-files', '--cached', '--modified', '--others', '--exclude-standard', '-z', '--', '.'], {
        cwd: root,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 16 * 1024 * 1024,
      })
      if (res.status === 0 && typeof res.stdout === 'string') {
        const seen = new Set()
        const out = []
        for (const raw of res.stdout.split('\0')) {
          if (!raw) continue
          const rel = raw.replace(/\\/g, '/').replace(/^\.\//, '')
          if (!rel || seen.has(rel) || SUPPORT_DIR_RE.test(rel) || !re.test(rel)) continue
          seen.add(rel)
          if (out.length >= 5000) break
          try {
            const st = fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false })
            if (st && st.isFile()) out.push(rel)
          } catch {}
        }
        return out.sort()
      }
    } catch {}
  }
  const out = []
  const stack = ['']
  while (stack.length > 0 && out.length < 5000) {
    const relDir = stack.pop()
    const absDir = relDir ? path.join(root, relDir) : root
    let entries
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      const name = ent.name
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue
        stack.push(relDir ? `${relDir}/${name}` : name)
      } else if (ent.isFile()) {
        const rel = relDir ? `${relDir}/${name}` : name
        if (SUPPORT_DIR_RE.test(rel)) continue
        if (re.test(rel)) out.push(rel)
      }
    }
  }
  return out.sort()
}

function emptyCache(runner) {
  return {
    version: CACHE_VERSION,
    runner: runner || '',
    runtimeFingerprint: null,
    trackedConfigHash: null,
    updatedAt: null,
    files: Object.create(null),
  }
}

export function loadFileCache(projectRoot, runner) {
  const file = cachePath(projectRoot)
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!raw || raw.version !== CACHE_VERSION || raw.runner !== runner || !raw.files || typeof raw.files !== 'object' || Array.isArray(raw.files)) {
      return emptyCache(runner)
    }
    const files = Object.create(null)
    for (const [k, v] of Object.entries(raw.files)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) files[k] = v
    }
    return {
      version: CACHE_VERSION,
      runner: raw.runner,
      runtimeFingerprint: typeof raw.runtimeFingerprint === 'string' ? raw.runtimeFingerprint : null,
      trackedConfigHash: typeof raw.trackedConfigHash === 'string' ? raw.trackedConfigHash : null,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
      files,
    }
  } catch {
    return emptyCache(runner)
  }
}

function writeCacheAtomic(projectRoot, data) {
  const target = cachePath(projectRoot)
  withFileLock(target, () => {
    atomicWriteFile(target, JSON.stringify(data))
  })
}

export function importFileCache(projectRoot, runner, snapshot, opts = {}) {
  if (!runner || !snapshot || snapshot.version !== CACHE_VERSION || snapshot.runner !== runner) return false
  if (!snapshot.files || typeof snapshot.files !== 'object' || Array.isArray(snapshot.files)) return false
  const existing = loadFileCache(projectRoot, runner)
  if (Object.keys(existing.files).length > 0) return false
  const rt = typeof opts?.runtimeFingerprint === 'string' && opts.runtimeFingerprint
    ? opts.runtimeFingerprint
    : (typeof snapshot.runtimeFingerprint === 'string' ? snapshot.runtimeFingerprint : null)
  const files = Object.create(null)
  let count = 0
  for (const [k, v] of Object.entries(snapshot.files)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue
    files[k] = rt ? { ...v, runtimeFingerprint: rt } : { ...v }
    count += 1
  }
  if (count === 0) return false
  const data = {
    version: CACHE_VERSION,
    runner,
    runtimeFingerprint: rt,
    trackedConfigHash: typeof snapshot.trackedConfigHash === 'string' ? snapshot.trackedConfigHash : null,
    updatedAt: typeof snapshot.updatedAt === 'string' ? snapshot.updatedAt : new Date().toISOString(),
    files,
  }
  try {
    writeCacheAtomic(projectRoot, data)
    return true
  } catch {
    return false
  }
}

const MAX_PASSED_CASES_PER_FILE = 5000

function buildCaseStats(projectRoot, caseEvents) {
  const stats = new Map()
  if (!Array.isArray(caseEvents)) return stats
  for (const ev of caseEvents) {
    if (!ev || typeof ev !== 'object') continue
    const rel = ev.file ? normalizeRepoRel(projectRoot, ev.file) : null
    if (!rel) continue
    let s = stats.get(rel)
    if (!s) {
      s = { total: 0, passed: 0, failing: 0, skipped: 0, failingCases: [], passedCases: new Set(), passedCasesOverflow: false }
      stats.set(rel, s)
    }
    s.total += 1
    if (ev.outcome === 'passed') {
      s.passed += 1
      if (typeof ev.name === 'string' && ev.name) {
        if (!s.passedCases.has(ev.name)) {
          if (s.passedCases.size >= MAX_PASSED_CASES_PER_FILE) s.passedCasesOverflow = true
          else s.passedCases.add(ev.name)
        }
      }
    } else if (ev.outcome === 'skipped') s.skipped += 1
    else if (ev.outcome === 'failing') {
      s.failing += 1
      if (typeof ev.name === 'string' && ev.name && s.failingCases.length < 20) {
        s.failingCases.push(ev.name)
      }
    }
  }
  return stats
}

export function updateFileCache(projectRoot, runner, opts = {}) {
  if (!runner || !['node-test', 'unittest', 'pytest'].includes(runner)) return null
  const {
    runtimeFingerprint = null,
    trackedConfigHash = computeTrackedConfigHash(projectRoot),
    fileDeps = null,
    fileDurations = null,
    executedFiles = [],
    caseEvents = [],
    truncatedFiles = [],
    runProblem = null,
    allTestFiles = null,
  } = opts

  const cache = loadFileCache(projectRoot, runner)
  const now = new Date().toISOString()
  const memo = new Map()
  const caseStats = buildCaseStats(projectRoot, caseEvents)
  const truncatedSet = new Set()
  if (Array.isArray(truncatedFiles)) {
    for (const f of truncatedFiles) {
      const rel = normalizeRepoRel(projectRoot, f)
      if (rel) truncatedSet.add(rel)
    }
  }

  // Determine the exact set of test files executed in this run.
  const touched = new Set()
  if (Array.isArray(executedFiles)) {
    for (const f of executedFiles) {
      const rel = normalizeRepoRel(projectRoot, f)
      if (rel) touched.add(rel)
    }
  }
  if (fileDeps && typeof fileDeps === 'object') {
    for (const f of Object.keys(fileDeps)) {
      const rel = normalizeRepoRel(projectRoot, f)
      if (rel) touched.add(rel)
    }
  }
  for (const rel of caseStats.keys()) touched.add(rel)

  const normDepsByFile = new Map()
  if (fileDeps && typeof fileDeps === 'object') {
    for (const [k, list] of Object.entries(fileDeps)) {
      const rel = normalizeRepoRel(projectRoot, k)
      if (!rel || !Array.isArray(list)) continue
      const set = normDepsByFile.get(rel) || new Set()
      set.add(rel)
      for (const d of list) {
        const dRel = normalizeRepoRel(projectRoot, d)
        if (dRel) set.add(dRel)
      }
      normDepsByFile.set(rel, set)
    }
  }

  let updated = 0
  for (const rel of touched) {
    const prev = cache.files[rel] || null
    const stats = caseStats.get(rel) || { total: 0, passed: 0, failing: 0, skipped: 0, failingCases: [], passedCases: new Set(), passedCasesOverflow: false }
    const depsSet = normDepsByFile.get(rel)
    const rawDur = fileDurations && typeof fileDurations[rel] === 'number' && Number.isFinite(fileDurations[rel]) && fileDurations[rel] >= 0
      ? Math.round(fileDurations[rel])
      : null
    // Damp minor jitter with EWMA while immediately reflecting >2x duration jumps (e.g. newly slow tests).
    const durationMs = rawDur !== null
      ? (prev?.durationMs != null && rawDur <= prev.durationMs * 2 && prev.durationMs <= rawDur * 2
        ? Math.round(0.4 * rawDur + 0.6 * prev.durationMs)
        : rawDur)
      : (prev?.durationMs ?? null)

    // Safety invariant: never cache a 'passed' entry if the run had a problem
    // (timeout/overflow/unparsable), or had no cases, or had failures, or lacked runtime deps.
    if (runProblem) {
      if (stats.failing > 0) {
        cache.files[rel] = {
          outcome: 'failing',
          cases: stats.total,
          failing: stats.failing,
          failingCases: stats.failingCases,
          durationMs,
          deps: prev?.deps || (depsSet ? [...depsSet].sort() : [rel]),
          depHashes: prev?.depHashes || null,
          runtimeFingerprint,
          trackedConfigHash,
          updatedAt: now,
        }
        updated += 1
      }
      continue
    }

    if (stats.failing > 0) {
      const deps = depsSet ? [...depsSet].sort() : (prev?.deps || [rel])
      const depHashes = Object.create(null)
      for (const d of deps) {
        const h = hashFile(projectRoot, d, memo)
        if (h !== '__UNCACHEABLE__') depHashes[d] = h
      }
      cache.files[rel] = {
        outcome: 'failing',
        cases: stats.total,
        failing: stats.failing,
        failingCases: stats.failingCases,
        durationMs,
        deps,
        depHashes,
        runtimeFingerprint,
        trackedConfigHash,
        updatedAt: now,
      }
      updated += 1
      continue
    }

    // Fail-closed: if dependency tracing hit its cap for this file, never cache 'passed'
    // and evict any prior 'passed' entry so future runs stay sound.
    if (truncatedSet.has(rel)) {
      if (cache.files[rel] && cache.files[rel].outcome === 'passed') {
        delete cache.files[rel]
      }
      continue
    }

    // Only store 'passed' when we have verified non-empty runtime deps and real executed cases.
    if (stats.total > 0 && stats.passed > 0 && depsSet && depsSet.size > 0) {
      const deps = [...depsSet].sort()
      const depHashes = Object.create(null)
      let uncacheable = false
      for (const d of deps) {
        const h = hashFile(projectRoot, d, memo)
        if (h === '__UNCACHEABLE__') {
          uncacheable = true
          break
        }
        depHashes[d] = h
      }
      if (!uncacheable && runtimeFingerprint && trackedConfigHash) {
        const subPkgPath = findNearestSubPackageJson(projectRoot, rel)
        const subPkgHash = subPkgPath ? readSubPackageHash(projectRoot, subPkgPath, memo) : null
        if (subPkgHash === '__UNCACHEABLE__') {
          continue
        }
        cache.files[rel] = {
          outcome: 'passed',
          cases: stats.total,
          skipped: stats.skipped,
          failing: 0,
          failingCases: [],
          passedCases: stats.passedCasesOverflow ? null : [...stats.passedCases].sort(),
          durationMs,
          deps,
          depHashes,
          ...(subPkgPath ? { subPkgPath, subPkgHash } : {}),
          runtimeFingerprint,
          trackedConfigHash,
          updatedAt: now,
        }
        updated += 1
      }
    }
  }

  // Prune deleted test files.
  const validSet = Array.isArray(allTestFiles) && allTestFiles.length > 0 ? new Set(allTestFiles) : null
  for (const key of Object.keys(cache.files)) {
    if (validSet ? !validSet.has(key) : !fs.existsSync(path.join(projectRoot, key))) {
      delete cache.files[key]
    }
  }

  if (runtimeFingerprint) cache.runtimeFingerprint = runtimeFingerprint
  if (trackedConfigHash) cache.trackedConfigHash = trackedConfigHash
  cache.updatedAt = now

  try {
    writeCacheAtomic(projectRoot, cache)
  } catch {
    return null
  }
  return { updated, totalCached: Object.keys(cache.files).length, cachePath: cachePath(projectRoot) }
}

function median(values) {
  const nums = values.filter(n => typeof n === 'number' && Number.isFinite(n) && n >= 0).sort((a, b) => a - b)
  if (!nums.length) return DEFAULT_UNKNOWN_MS
  const mid = Math.floor(nums.length / 2)
  return nums.length % 2 ? nums[mid] : Math.round((nums[mid - 1] + nums[mid]) / 2)
}

function priorityRank(reason, rel, dirtySet) {
  if (reason === 'previous-failure') return 0
  if (reason === 'missing' && dirtySet.has(rel)) return 1
  if (reason === 'missing') return 2
  const lower = rel.toLowerCase()
  if (lower.includes('/unit/') || lower.startsWith('unit/') || lower.includes('unit.')) return 3
  return 4
}

// LPT (Longest Processing Time) parallel makespan estimate across `parallelism` workers.
export function estimateParallelWallMs(list, estimateFileMs, parallelism) {
  if (!list.length) return 0
  const p = Math.max(1, Math.min(parallelism || 1, list.length))
  const durations = list.map(estimateFileMs).sort((a, b) => b - a)
  if (p === 1) return durations.reduce((a, b) => a + b, 0)
  const workers = new Array(p).fill(0)
  for (const d of durations) {
    let minIdx = 0
    for (let i = 1; i < p; i++) if (workers[i] < workers[minIdx]) minIdx = i
    workers[minIdx] += d
  }
  let max = 0
  for (const w of workers) if (w > max) max = w
  return Math.ceil(max)
}

export function sliceBudget(staleFiles, staleReasons, estimateFileMs, parallelism, budgetMs = 25_000, maxBudgetedCount = 8) {
  const budgetedFiles = []
  let budgetedEstimatedMs = 0
  const effectiveBudget = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : 25_000
  for (const rel of staleFiles) {
    if (budgetedFiles.length >= maxBudgetedCount) break
    const isPrevFail = staleReasons[rel] === 'previous-failure'
    const candidateWall = estimateParallelWallMs([...budgetedFiles, rel], estimateFileMs, parallelism)
    if (budgetedFiles.length === 0 || isPrevFail || candidateWall <= effectiveBudget) {
      budgetedFiles.push(rel)
      budgetedEstimatedMs = candidateWall
    }
  }
  return { budgetedFiles, budgetedEstimatedMs }
}

export function planFromFileCache(projectRoot, runner, opts = {}) {
  const {
    runtimeFingerprint = null,
    trackedConfigHash = computeTrackedConfigHash(projectRoot, runner),
    allTestFiles = discoverTestFiles(projectRoot, runner),
    budgetMs = 25_000,
    maxBudgetedCount = 8,
    dirtyFiles = [],
  } = opts

  const cache = loadFileCache(projectRoot, runner)
  const cachedEntries = Object.values(cache.files)
  const cachedCount = cachedEntries.length

  const defaultParallelism = runner === 'node-test'
    ? Math.min(16, Math.max(1, (typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus()?.length || 2)) - 1))
    : 1
  const parallelism = Number.isInteger(opts.parallelism) && opts.parallelism > 0
    ? opts.parallelism
    : defaultParallelism

  if (!allTestFiles.length || cachedCount === 0) {
    const estList = allTestFiles.map(() => DEFAULT_UNKNOWN_MS)
    const serialEstimatedMs = estList.reduce((a, b) => a + b, 0)
    const estimatedMs = estList.length
      ? Math.max(DEFAULT_UNKNOWN_MS, Math.ceil(serialEstimatedMs / Math.min(parallelism, estList.length)))
      : 0
    return {
      ready: false,
      configChanged: false,
      runtimeChanged: false,
      allTestFiles,
      cachedCount,
      staleFiles: [...allTestFiles],
      freshFiles: [],
      staleReasons: Object.create(null),
      budgetedFiles: [],
      estimatedMs,
      serialEstimatedMs,
      parallelism,
      budgetedEstimatedMs: 0,
    }
  }

  const runtimeChanged = Boolean(runtimeFingerprint && cache.runtimeFingerprint && cache.runtimeFingerprint !== runtimeFingerprint)
  const configChanged = Boolean(trackedConfigHash && cache.trackedConfigHash && cache.trackedConfigHash !== trackedConfigHash)
  const memo = new Map()
  const knownDurations = cachedEntries.map(e => e.durationMs).filter(d => typeof d === 'number' && Number.isFinite(d) && d >= 0)
  const fallbackMs = Math.max(50, median(knownDurations))
  const dirtySet = new Set(Array.isArray(dirtyFiles) ? dirtyFiles.map(f => f.replace(/\\/g, '/')) : [])

  const staleFiles = []
  const freshFiles = []
  const staleReasons = Object.create(null)
  const knownDeps = new Set()

  for (const rel of allTestFiles) {
    const entry = cache.files[rel]
    if (Array.isArray(entry?.deps)) {
      for (const d of entry.deps) knownDeps.add(d)
    }
    if (!entry) {
      staleFiles.push(rel)
      staleReasons[rel] = 'missing'
      continue
    }
    if (entry.outcome === 'failing') {
      staleFiles.push(rel)
      staleReasons[rel] = 'previous-failure'
      continue
    }
    if (entry.outcome !== 'passed' || !(entry.cases > 0)) {
      staleFiles.push(rel)
      staleReasons[rel] = 'missing'
      continue
    }
    if (!Array.isArray(entry.deps) || entry.deps.length === 0 || !entry.depHashes || typeof entry.depHashes !== 'object') {
      staleFiles.push(rel)
      staleReasons[rel] = 'no-deps'
      continue
    }
    if (!runtimeFingerprint || entry.runtimeFingerprint !== runtimeFingerprint) {
      staleFiles.push(rel)
      staleReasons[rel] = 'runtime-changed'
      continue
    }
    if (!trackedConfigHash || entry.trackedConfigHash !== trackedConfigHash) {
      staleFiles.push(rel)
      staleReasons[rel] = 'config-changed'
      continue
    }
    const curSubPkgPath = findNearestSubPackageJson(projectRoot, rel)
    if (curSubPkgPath !== (entry.subPkgPath || null)) {
      staleFiles.push(rel)
      staleReasons[rel] = 'config-changed'
      continue
    }
    if (curSubPkgPath) {
      const curSubPkgHash = readSubPackageHash(projectRoot, curSubPkgPath, memo)
      if (curSubPkgHash === '__UNCACHEABLE__' || curSubPkgHash !== entry.subPkgHash) {
        staleFiles.push(rel)
        staleReasons[rel] = 'config-changed'
        continue
      }
    }
    let depReason = null
    for (const dep of entry.deps) {
      if (!Object.hasOwn(entry.depHashes, dep)) {
        depReason = 'dep-missing'
        break
      }
      const curHash = hashFile(projectRoot, dep, memo)
      if (curHash === '__UNCACHEABLE__' || curHash !== entry.depHashes[dep]) {
        depReason = curHash === null ? 'dep-missing' : 'dep-changed'
        break
      }
    }
    if (depReason) {
      staleFiles.push(rel)
      staleReasons[rel] = depReason
    } else {
      freshFiles.push(rel)
    }
  }

  const estimateFileMs = rel => {
    const d = cache.files[rel]?.durationMs
    return typeof d === 'number' && Number.isFinite(d) && d >= 0 ? Math.max(50, d) : fallbackMs
  }

  staleFiles.sort((a, b) => {
    const ra = priorityRank(staleReasons[a], a, dirtySet)
    const rb = priorityRank(staleReasons[b], b, dirtySet)
    if (ra !== rb) return ra - rb
    const da = estimateFileMs(a)
    const db = estimateFileMs(b)
    if (da !== db) return da - db
    return a.localeCompare(b)
  })

  let serialEstimatedMs = 0
  for (const rel of staleFiles) serialEstimatedMs += estimateFileMs(rel)
  const estimatedMs = estimateParallelWallMs(staleFiles, estimateFileMs, parallelism)
  const { budgetedFiles, budgetedEstimatedMs } = sliceBudget(
    staleFiles, staleReasons, estimateFileMs, parallelism, budgetMs, maxBudgetedCount
  )

  return {
    ready: true,
    configChanged,
    runtimeChanged,
    allTestFiles,
    cachedCount,
    staleFiles,
    freshFiles,
    staleReasons,
    knownDeps,
    estimateFileMs,
    budgetedFiles,
    estimatedMs,
    serialEstimatedMs,
    parallelism,
    budgetedEstimatedMs,
  }
}
