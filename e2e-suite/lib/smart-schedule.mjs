import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { inventory } from './task-assets.mjs'
import { isTest, localFile } from './fs-utils.mjs'
import { listRuns } from './project-store.mjs'
import { getGitStatusSync } from './git-status-cache.mjs'

export const FULL_PASSED_DELIVERY_ESCALATIONS = new Set([
  'no-current-delta',
  'docs-only',
  'additive-tests-only',
  'sensitive-change',
  'complex-scope',
  'large-change',
  'unknown-dependency',
  'shared-dependency',
  'shared-config',
  'shared-code',
  'ambiguous-method',
  'ambiguous-new-test',
  'historical-evidence',
  'baseline-required',
])

const IGNORABLE_UNTRACKED_BASENAMES = new Set(['.generation', '.ds_store', 'thumbs.db', 'desktop.ini'])
const IGNORABLE_UNTRACKED_EXT_RE = /\.(?:tmp|bak|swp|swo|orig)$/i
const NON_IGNORABLE_CONFIG_RE = /(?:^|\/)(?:\.env(?:\.|$)|[^/]+\.config\.[^/]+|package\.json|tsconfig\.json|jsconfig\.json|pyproject\.toml|pytest\.ini|tox\.ini|setup\.cfg|cargo\.toml|go\.mod)$/i
const CODE_OR_TEST_EXT_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx|py|go|rs|cs|java|kt|rb|php|swift|scala|c|cc|cpp|cxx|h|hpp|hxx|html|htm|css|scss|less|vue|svelte)$/i
const NON_TRIGGER_DOC_RE = /^(?:README(?:\.[\w-]+)?|CHANGELOG(?:\.[\w-]+)?|LICENSE(?:\.\w+)?|docs\/)/i

export function isIgnorableUntrackedFile(rel) {
  if (typeof rel !== 'string' || !rel) return false
  const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '')
  if (NON_IGNORABLE_CONFIG_RE.test(norm) || CODE_OR_TEST_EXT_RE.test(norm)) return false
  const base = path.posix.basename(norm)
  const baseLower = base.toLowerCase()
  if (IGNORABLE_UNTRACKED_BASENAMES.has(baseLower)) return true
  if (IGNORABLE_UNTRACKED_EXT_RE.test(baseLower)) return true
  if (base.startsWith('.') && !baseLower.startsWith('.env') && !baseLower.startsWith('.git') && !baseLower.endsWith('rc') && !baseLower.includes('rc.')) {
    return true
  }
  return false
}

function hashBlobFallback(fullPath) {
  try {
    const st = fs.lstatSync(fullPath, { throwIfNoEntry: false })
    if (!st || !st.isFile() || st.isSymbolicLink() || st.size > MAX_CONTENT_HASH_BYTES) return null
    const buf = fs.readFileSync(fullPath)
    return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex')
  } catch {
    return null
  }
}

function hashWorktreeBlobs(projectRoot, relPaths) {
  const result = new Map()
  if (!relPaths.length) return result
  const res = spawnSync('git', ['--no-optional-locks', 'hash-object', '--stdin-paths'], {
    cwd: projectRoot,
    input: relPaths.join('\n') + '\n',
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (res.status === 0 && typeof res.stdout === 'string') {
    const lines = res.stdout.split(/\r?\n/).filter(Boolean)
    if (lines.length === relPaths.length) {
      for (let i = 0; i < relPaths.length; i++) {
        const oid = lines[i].trim().toLowerCase()
        if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) {
          result.set(relPaths[i], oid)
        }
      }
    }
  }
  if (result.size !== relPaths.length) {
    for (const rel of relPaths) {
      if (!result.has(rel)) {
        const fallback = hashBlobFallback(path.join(projectRoot, rel))
        if (!fallback) return null
        result.set(rel, fallback)
      }
    }
  }
  return result
}

export function computeTreeDigest(projectRoot, { stagedOnly = false, ref = null, gitSnap = null } = {}) {
  try {
    const root = path.resolve(projectRoot)
    const entries = new Map()
    if (ref) {
      const treeRes = spawnSync('git', ['--no-optional-locks', 'ls-tree', '-r', '-z', ref], {
        cwd: root,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 16 * 1024 * 1024,
      })
      if (treeRes.status !== 0 || typeof treeRes.stdout !== 'string') return null
      for (const row of treeRes.stdout.split('\0')) {
        if (!row) continue
        const tab = row.indexOf('\t')
        if (tab < 0) continue
        const meta = row.slice(0, tab).split(' ')
        const rel = row.slice(tab + 1).replace(/\\/g, '/')
        if (meta.length >= 3 && rel) {
          entries.set(rel, { mode: meta[0], oid: meta[2].toLowerCase() })
        }
      }
    } else {
      const stageRes = spawnSync('git', ['--no-optional-locks', 'ls-files', '--stage', '-z'], {
        cwd: root,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 16 * 1024 * 1024,
      })
      if (stageRes.status !== 0 || typeof stageRes.stdout !== 'string') return null
      for (const row of stageRes.stdout.split('\0')) {
        if (!row) continue
        const tab = row.indexOf('\t')
        if (tab < 0) continue
        const meta = row.slice(0, tab).split(' ')
        const rel = row.slice(tab + 1).replace(/\\/g, '/')
        if (meta.length < 3 || !rel) continue
        const stage = meta[2]
        if (stage !== '0') return null
        entries.set(rel, { mode: meta[0], oid: meta[1].toLowerCase() })
      }
      if (!stagedOnly) {
        const snap = gitSnap || getGitStatusSync(root, { fresh: true, needPrefix: true })
        if (!snap.ok || !snap.isRepo) return null
        const toHash = []
        for (const e of snap.entries || []) {
          const rel = (e.repoPath || e.relPath || '').replace(/\\/g, '/')
          if (!rel) continue
          const xy = e.xy || '  '
          const y = xy[1] || ' '
          if (xy === '??') {
            if (isIgnorableUntrackedFile(rel) || NON_TRIGGER_DOC_RE.test(rel)) continue
            toHash.push(rel)
          } else if (y === 'D') {
            entries.delete(rel)
          } else if (y === 'M' || y === 'T') {
            toHash.push(rel)
          }
        }
        if (toHash.length) {
          const unique = [...new Set(toHash)]
          const existingToHash = []
          for (const rel of unique) {
            const full = path.join(root, rel)
            const st = fs.lstatSync(full, { throwIfNoEntry: false })
            if (!st) {
              entries.delete(rel)
              continue
            }
            if (!st.isFile() && !st.isSymbolicLink()) return null
            if (st.size > MAX_CONTENT_HASH_BYTES) return null
            existingToHash.push(rel)
          }
          if (existingToHash.length) {
            const oids = hashWorktreeBlobs(root, existingToHash)
            if (!oids) return null
            for (const rel of existingToHash) {
              const prev = entries.get(rel)
              const mode = prev ? prev.mode : '100644'
              entries.set(rel, { mode, oid: oids.get(rel) })
            }
          }
        }
      }
    }
    const sorted = [...entries.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    const h = crypto.createHash('sha256')
    for (const [rel, meta] of sorted) {
      h.update(rel).update('\0').update(meta.mode).update('\0').update(meta.oid).update('\n')
    }
    return h.digest('hex')
  } catch {
    return null
  }
}

const DEFAULT_SLOW_SUITE_MS = 45_000
const DEFAULT_STOP_BG_MS = 25_000
const MAX_CONTENT_HASH_BYTES = 16 * 1024 * 1024
const NODE_TEST_FILE_RE = /(?:^|\/)(?:test\.[cm]?[jt]sx?|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/
const NODE_SUBSET_TEST_RE = /(?:^|\/)(?:test\.[cm]?js|[^/]+\.(?:test|spec)\.[cm]?js)$/
const PYTEST_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)$/
const EXEMPT_TEST_DIR_RE = /(?:^|\/)(?:node_modules|\.git|dist|build|coverage|__pycache__|fixtures|mocks|testdata|__snapshots__)\//i
const ALLOWED_WRAPPER_IMPORTS = new Set(['node:fs', 'node:path', 'node:child_process', 'node:url', 'fs', 'path', 'child_process', 'url'])
const GENERIC_STEMS = new Set(['index', 'main', 'app', 'util', 'utils', 'helper', 'helpers', 'common', 'shared', 'config', 'types', 'constants', 'lib'])
const BARE_NODE_TEST_RE = /^node\s+--test(?:\s+[^\s-][^\s]*)*$/
const NODE_WRAPPER_RE = /^node\s+([^\s]+\.(?:mjs|js|cjs))$/

export function backgroundHandoffThresholdMs() {
  const raw = process.env.E2E_SUITE_STOP_BG_MS
  if (raw !== undefined && raw !== '') {
    const trimmed = String(raw).trim().toLowerCase()
    if (trimmed === '0' || trimmed === 'off' || trimmed === 'false') return Infinity
    const n = Number(trimmed)
    if (Number.isFinite(n) && n > 0) return Math.floor(n)
  }
  return DEFAULT_STOP_BG_MS
}

export function slowSuiteThresholdMs() {
  const raw = process.env.E2E_SUITE_SLOW_SUITE_MS
  if (raw !== undefined && raw !== '') {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return Math.floor(n)
  }
  return DEFAULT_SLOW_SUITE_MS
}

export function typicalFullDurationMs(workspace, moduleRel = '.') {
  try {
    const items = listRuns(workspace, { limit: 20 }).items || []
    const valid = items.filter(r =>
      (r.module || '.') === (moduleRel || '.') &&
      r.scope === 'full' &&
      r.testResult !== 'not-run' &&
      typeof r.durationMs === 'number' &&
      Number.isFinite(r.durationMs) &&
      r.durationMs > 0
    )
    const passedOnly = valid.filter(r => r.testResult === 'passed')
    const samples = (passedOnly.length ? passedOnly : valid).map(r => r.durationMs).sort((a, b) => a - b)
    if (!samples.length) return null
    const mid = Math.floor(samples.length / 2)
    return samples.length % 2 ? samples[mid] : Math.round((samples[mid - 1] + samples[mid]) / 2)
  } catch {
    return null
  }
}

export function workspaceFileHashes(projectRoot, dirtyFiles) {
  if (!Array.isArray(dirtyFiles)) return null
  try {
    const root = path.resolve(projectRoot)
    const sorted = [...new Set(dirtyFiles)].sort()
    const hashes = Object.create(null)
    let remaining = MAX_CONTENT_HASH_BYTES
    for (const rel of sorted) {
      if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || rel.includes('\0')) return null
      const full = path.resolve(root, rel)
      if (full !== root && !full.startsWith(root + path.sep)) return null
      const st = fs.lstatSync(full, { throwIfNoEntry: false })
      if (!st || !st.isFile() || st.isSymbolicLink()) return null
      remaining -= st.size
      if (remaining < 0) return null
      const buf = fs.readFileSync(full)
      hashes[rel] = crypto.createHash('sha256').update(buf).digest('hex')
    }
    return hashes
  } catch {
    return null
  }
}

const EPHEMERAL_ENV_RE = /^(?:E2E_RUN_|E2E_GATE_|E2E_AUTO_BASELINE_|E2E_UNITTEST_|E2E_PYTEST_|E2E_SUITE_(?:HOME|HOST|SESSION_ID|STOP_BG_MS|AUTO_BASELINE|AUTO_BG_FULL|SLOW_SUITE_MS)|TEST_GATE_|NODE_OPTIONS|NODE_V8_COVERAGE|NODE_TEST_CONTEXT|PYTEST_PLUGINS|PSModulePath|POWERSHELL_|PSExecutionPolicyPreference|PROMPT|PS1|SHLVL|OLDPWD|PWD|_|WT_|TERM|TERM_PROGRAM|COLORTERM|COLORFGBG|NO_COLOR|FORCE_COLOR|CLICOLOR|SESSIONNAME|WINDOWID|CONSOLE|ITERM_|LC_TERMINAL|SSH_TTY|GPG_TTY|DISPLAY|XDG_SESSION_|SHELL_SESSION_ID|ORIGINAL_|LS_COLORS|LSCOLORS|VSCODE_|ANTIGRAVITY_|AGY_|CURSOR_|ZCODE_|CLAUDE_|CODEX_|GEMINI_|JETSKI_|HINDSIGHT_|CHROME_DEVTOOLS_MCP_|CHROME_|ELECTRON_|FPS_BROWSER_|OPENCODE_|WORKBUDDY_|CONEMU|MSYS|MINGW|__CF|npm_|INIT_CWD|GIT_EXEC_PATH|GIT_PREFIX|GIT_PAGER|GIT_EDITOR|PAGER|EDITOR|VISUAL|COMSPEC|PATHEXT|ASSET_LOCATION|PYTHONIOENCODING|PYTHONUTF8)/i
const EPHEMERAL_PATH_SEG_RE = /(?:^|[\\/])(?:plugin_cli_shims|agy-plugin-cli-[^\\/]+)(?:[\\/]|$)/i

export function normalizePathEnv(rawPath, env = process.env) {
  if (typeof rawPath !== 'string' || !rawPath) return ''
  const isWin = process.platform === 'win32'
  const shimRaw = typeof env?.ANTIGRAVITY_PLUGIN_SHIM_DIR === 'string'
    ? env.ANTIGRAVITY_PLUGIN_SHIM_DIR.trim().replace(/[\\/]+$/, '')
    : ''
  const shimCmp = shimRaw ? (isWin ? shimRaw.toLowerCase() : shimRaw) : ''
  const seen = new Set()
  const out = []
  for (const part of rawPath.split(path.delimiter)) {
    const cleaned = part.trim().replace(/[\\/]+$/, '')
    if (!cleaned) continue
    if (EPHEMERAL_PATH_SEG_RE.test(cleaned)) continue
    const cmp = isWin ? cleaned.toLowerCase() : cleaned
    if (shimCmp && cmp === shimCmp) continue
    if (seen.has(cmp)) continue
    seen.add(cmp)
    out.push(isWin ? cmp : cleaned)
  }
  return out.join(path.delimiter)
}

// Keep only a digest. Ignored dotenv files can still affect the test process.
export function runtimeKey(root) {
  try {
    const h = crypto.createHash('sha256')
    const isWin = process.platform === 'win32'
    const envMap = new Map()
    for (const k of Object.keys(process.env)) {
      if (EPHEMERAL_ENV_RE.test(k)) continue
      const val = process.env[k]
      const normKey = isWin ? k.toUpperCase() : k
      if (normKey === 'PATH') {
        envMap.set('PATH', normalizePathEnv(val, process.env))
      } else {
        envMap.set(normKey, val)
      }
    }
    const envEntries = [...envMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    h.update(JSON.stringify([process.execPath, process.version, process.platform, process.arch, envEntries]))
    for (const file of ['.env', '.env.local', '.env.test', '.env.test.local']) {
      const p = path.join(root, file)
      const stat = fs.lstatSync(p, { throwIfNoEntry: false })
      if (!stat) continue
      if (!stat.isFile() || stat.size > 262144) return null
      h.update(JSON.stringify([file, stat.size])).update(fs.readFileSync(p))
    }
    return h.digest('hex')
  } catch { return null }
}

export function workspaceEnvKey(plan, policy, protection, _commit, runtime, semanticConfigHash = null) {
  if (!plan) return null
  try {
    return crypto.createHash('sha256').update(JSON.stringify([
      runtime,
      plan.runner || '',
      plan.test?.cmd || '',
      plan.test?.args || [],
      plan.build || [],
      protection ? [protection.runner || '', true] : null,
      Boolean(policy?.strict),
      policy?.values?.gateMode || 'smart',
      semanticConfigHash || null,
    ])).digest('hex')
  } catch {
    return null
  }
}

export function matchesFullVerifiedSnapshot(projectRoot, dirtyFiles, currentHashes, envKey, prev) {
  if (!envKey || !currentHashes || !prev) return false
  if (prev.scope !== 'full' || prev.verifiedEnvKey !== envKey) return false
  const prevFiles = prev.verifiedFiles
  if (!prevFiles || typeof prevFiles !== 'object' || Array.isArray(prevFiles)) return false
  for (const rel of dirtyFiles) {
    if (!Object.hasOwn(prevFiles, rel) || prevFiles[rel] !== currentHashes[rel]) return false
  }
  const extra = Object.keys(prevFiles).filter(f => !Object.hasOwn(currentHashes, f))
  if (extra.length > 0) {
    const extraHashes = workspaceFileHashes(projectRoot, extra)
    if (!extraHashes) return false
    for (const rel of extra) {
      if (extraHashes[rel] !== prevFiles[rel]) return false
    }
  }
  return true
}

export function workspaceContentKey(projectRoot, dirtyFiles, plan, policy, protection, _commit, precomputedHashes = null, envKey = workspaceEnvKey(plan,policy,protection,_commit,runtimeKey(projectRoot)), treeDigest = null) {
  if (!plan || !Array.isArray(dirtyFiles)) return null
  try {
    if (!envKey) return null
    if (typeof treeDigest === 'string' && treeDigest) {
      return crypto.createHash('sha256').update(JSON.stringify([envKey, 'tree', treeDigest])).digest('hex')
    }
    const sorted = [...new Set(dirtyFiles)].sort()
    const fileHashes = precomputedHashes || workspaceFileHashes(projectRoot, sorted)
    if (!fileHashes) return null
    const digest = crypto.createHash('sha256')
    digest.update(JSON.stringify([envKey,sorted]))
    for (const rel of sorted) {
      const h = fileHashes[rel]
      if (!h) return null
      digest.update('\0' + rel + '\0')
      digest.update(h)
    }
    return digest.digest('hex')
  } catch {
    return null
  }
}

export function computeIncrementalDelta(dirtyFiles, currentHashes, prevFullRun, ctx = {}) {
  if (!Array.isArray(dirtyFiles) || !dirtyFiles.length || !currentHashes || !prevFullRun) return null
  if (prevFullRun.scope !== 'full' || prevFullRun.testResult !== 'passed') return null
  const okDecision = prevFullRun.decision === 'pass' ||
    (prevFullRun.decision === 'unevaluated' && FULL_PASSED_DELIVERY_ESCALATIONS.has(prevFullRun.reason))
  if (!okDecision) return null
  const envMatched = Boolean(ctx.verifiedEnvKey && prevFullRun.verifiedEnvKey && prevFullRun.verifiedEnvKey === ctx.verifiedEnvKey)
  if (!envMatched && (prevFullRun.commit || null) !== (ctx.commit || null)) return null
  if ((prevFullRun.module || '.') !== (ctx.moduleRel || '.')) return null
  if (prevFullRun.runner !== ctx.runner) return null
  if (!envMatched && (prevFullRun.protection?.id || null) !== (ctx.protection?.id || null)) return null
  const prevFiles = prevFullRun.verifiedFiles
  if (!prevFiles || typeof prevFiles !== 'object' || Array.isArray(prevFiles)) return null
  // If any previously verified dirty file was removed or reverted, fall back conservatively to full dirtyFiles.
  for (const prevPath of Object.keys(prevFiles)) {
    if (!Object.hasOwn(currentHashes, prevPath)) return null
  }
  const delta = dirtyFiles.filter(f => prevFiles[f] !== currentHashes[f])
  return (delta.length > 0 && delta.length < dirtyFiles.length) ? delta : null
}

function isSafeWrapperScript(projectRoot, relScript) {
  if (!relScript || relScript.startsWith('-') || path.isAbsolute(relScript) || /[\0\r\n]/.test(relScript)) return false
  const root = path.resolve(projectRoot)
  const full = path.resolve(root, relScript)
  if (!full.startsWith(root + path.sep)) return false
  let st
  try { st = fs.lstatSync(full) } catch { return false }
  if (!st.isFile() || st.isSymbolicLink() || st.size > 64 * 1024) return false
  let text
  try { text = fs.readFileSync(full, 'utf8') } catch { return false }

  // Reject custom env injection, extra Node CLI flags, or non-standard child invocations.
  if (/\benv\s*:|process\.env\b|--import\b|--require\b|--loader\b|--experimental-|--env-file\b/.test(text)) return false
  if (/\b(?:execSync|exec|fork|spawn)\s*\(/.test(text)) return false
  if (!/\b(?:spawnSync|execFileSync)\s*\(\s*process\.execPath\s*,\s*\[\s*['"]--test['"]/.test(text)) return false

  // Restrict imports/requires strictly to safe Node built-ins used for walking test files.
  for (const m of text.matchAll(/\b(?:from\s*|require\s*\(\s*)['"]([^'"]+)['"]/g)) {
    if (!ALLOWED_WRAPPER_IMPORTS.has(m[1])) return false
  }
  if (/\bimport\s*\(|\beval\s*\(|\bnew\s+Function\b|\bcreateRequire\b/.test(text)) return false
  return true
}

export function isSafeNodeSubsetEntry(projectRoot) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
    const scripts = pkg?.scripts
    if (!scripts || typeof scripts.test !== 'string') return false
    if (scripts.pretest || scripts.posttest) return false
    const cmd = scripts.test.trim()
    if (BARE_NODE_TEST_RE.test(cmd)) return true
    const wm = NODE_WRAPPER_RE.exec(cmd)
    if (wm) return isSafeWrapperScript(projectRoot, wm[1])
    return false
  } catch {
    return false
  }
}

function isRecognizedTestFile(rel, runner) {
  if (typeof rel !== 'string' || !rel || EXEMPT_TEST_DIR_RE.test(rel)) return false
  if (runner === 'node-test') return NODE_TEST_FILE_RE.test(rel)
  if (runner === 'pytest' || runner === 'unittest') return PYTEST_TEST_FILE_RE.test(rel)
  return false
}

function isSafeRelativeFile(projectRoot, rel) {
  if (typeof rel !== 'string' || !rel || rel.startsWith('-') || path.isAbsolute(rel) || /[\\\0\r\n]/.test(rel)) return false
  const parts = rel.split('/')
  if (parts.some(p => !p || p === '.' || p === '..')) return false
  const root = path.resolve(projectRoot)
  const full = path.resolve(root, rel)
  if (!full.startsWith(root + path.sep)) return false
  try {
    const st = fs.lstatSync(full)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

function existingPathsAtCommit(projectRoot, commit, repoPaths) {
  const existing = new Set()
  if (!commit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit) || !repoPaths.length) return existing
  const input = repoPaths.map(p => `${commit}:${p}`).join('\n') + '\n'
  const r = spawnSync('git', ['cat-file', '--batch-check=%(objectname) %(rest)'], {
    cwd: projectRoot,
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  if (r.status !== 0 || !r.stdout) return null
  const lines = r.stdout.split(/\r?\n/)
  for (let i = 0; i < repoPaths.length; i++) {
    const line = lines[i] || ''
    if (line && !line.endsWith(' missing')) existing.add(repoPaths[i])
  }
  return existing
}

export function isNewTestsOnly(projectRoot, dirtyFiles, gitSnap, plan, protection, opts = {}) {
  if (!Array.isArray(dirtyFiles) || !dirtyFiles.length) return null
  if (!gitSnap?.ok || !gitSnap.isRepo || gitSnap.unparsed || !Array.isArray(gitSnap.entries) || !gitSnap.entries.length) return null
  if (!plan || !['node-test', 'pytest', 'unittest'].includes(plan.runner)) return null
  if (plan.runner === 'node-test' && !isSafeNodeSubsetEntry(projectRoot)) return null

  const baseVerified = opts.baseVerifiedFiles && opts.currentHashes ? opts.baseVerifiedFiles : null
  const deltaSet = Array.isArray(opts.deltaFiles) ? new Set(opts.deltaFiles) : null
  const targetFiles = deltaSet ? dirtyFiles.filter(f => deltaSet.has(f)) : dirtyFiles
  if (!targetFiles.length) return null

  const newTests = []
  const newTestSet = new Set()
  const candidates = []
  for (const entry of gitSnap.entries) {
    if (!entry.exactPrefixMatch) return null
    const rel = entry.relPath
    if (baseVerified && deltaSet && !deltaSet.has(rel)) {
      // Previously verified dirty file must remain byte-for-byte identical.
      if (!Object.hasOwn(baseVerified, rel) || baseVerified[rel] !== opts.currentHashes[rel]) return null
      continue
    }
    if (entry.xy !== '??' && entry.xy !== 'A ' && entry.xy !== 'AM') return null
    if (!isRecognizedTestFile(rel, plan.runner)) return null
    if (!isSafeRelativeFile(projectRoot, rel)) return null
    candidates.push(entry)
  }
  if (!candidates.length) return null
  if (protection?.commit) {
    const existingSet = existingPathsAtCommit(projectRoot, protection.commit, candidates.map(e => e.repoPath))
    if (!existingSet || candidates.some(e => existingSet.has(e.repoPath))) return null
  }
  for (const entry of candidates) {
    const rel = entry.relPath
    if (!newTestSet.has(rel)) {
      newTestSet.add(rel)
      newTests.push(rel)
    }
  }
  if (!newTests.length) return null
  for (const f of targetFiles) {
    if (!newTestSet.has(f)) return null
  }
  return newTests.sort()
}

function fileStem(rel) {
  const base = path.posix.basename(rel)
  return base.replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/i, '').replace(/\.[cm]?[jt]sx?$/i, '').toLowerCase()
}

function isSafeTestTarget(projectRoot, rel) {
  if (!NODE_SUBSET_TEST_RE.test(rel) || EXEMPT_TEST_DIR_RE.test(rel)) return false
  if (!/^[\w./-]+$/.test(rel) && /[\0\r\n\\]/.test(rel)) return false
  return isSafeRelativeFile(projectRoot, rel)
}

export function collectSmartNodeTargets(projectRoot, dirtyFiles, opts = {}) {
  if (!Array.isArray(dirtyFiles) || !dirtyFiles.length) return null
  if (!isSafeNodeSubsetEntry(projectRoot)) return null

  let assets
  const graph = new Map()
  try {
    assets = inventory(projectRoot, graph, opts.gitSnap || null)
  } catch {
    return null
  }
  if (!assets || !graph.size) return null

  const testFiles = new Set()
  for (const t of assets.tests || []) {
    if (isSafeTestTarget(projectRoot, t.file)) testFiles.add(t.file)
  }
  if (testFiles.size <= 1) return null

  const mode = opts.mode || 'transitive'
  const rev = new Map()
  for (const [file, info] of graph) {
    for (const imp of info.imports || []) {
      if (!rev.has(imp)) rev.set(imp, new Set())
      rev.get(imp).add(file)
    }
  }

  if (mode === 'transitive') {
    const uncertainNodes = new Set()
    for (const [file, info] of graph) {
      if (info.uncertain || (info.imports || []).some(p => !graph.has(p))) uncertainNodes.add(file)
    }
    const affected = new Set()
    const queue = []
    for (const f of dirtyFiles) {
      if (!graph.has(f)) return null
      if (!affected.has(f)) {
        affected.add(f)
        queue.push(f)
      }
    }
    while (queue.length) {
      const cur = queue.shift()
      const parents = rev.get(cur)
      if (!parents) continue
      for (const p of parents) {
        if (!affected.has(p)) {
          affected.add(p)
          queue.push(p)
        }
      }
    }
    // Conservatively include tests whose forward dependency cone touches an uncertain node
    // instead of letting one unrelated script disable transitive selection repo-wide.
    if (uncertainNodes.size) {
      const uQueue = [...uncertainNodes]
      const uSeen = new Set(uncertainNodes)
      while (uQueue.length) {
        const cur = uQueue.shift()
        if (testFiles.has(cur)) affected.add(cur)
        const parents = rev.get(cur)
        if (!parents) continue
        for (const p of parents) {
          if (!uSeen.has(p)) { uSeen.add(p); uQueue.push(p) }
        }
      }
    }
    const targets = [...affected].filter(f => testFiles.has(f)).sort()
    const maxRatio = opts.maxRatio ?? 0.6
    if (!targets.length || targets.length >= testFiles.size * maxRatio) return null
    return {
      cmd: process.execPath,
      args: ['--test', ...targets.map(f => './' + f)],
      targets,
      note: `${targets.length} 个传递受影响测试`,
    }
  }

  if (mode === 'direct') {
    const requireAllCovered = opts.requireAllCovered !== false
    const testByStem = new Map()
    for (const tf of testFiles) {
      const stem = fileStem(tf).replace(/^test[_-]/, '')
      if (!stem || GENERIC_STEMS.has(stem) || stem.length < 3) continue
      if (!testByStem.has(stem)) testByStem.set(stem, [])
      testByStem.get(stem).push(tf)
    }
    let testContents = null
    const loadTestContents = () => {
      if (testContents) return testContents
      testContents = new Map()
      for (const tf of testFiles) {
        try {
          const full = path.join(projectRoot, tf)
          const st = fs.lstatSync(full)
          if (st.isFile() && !st.isSymbolicLink() && st.size <= 512 * 1024) {
            testContents.set(tf, fs.readFileSync(full, 'utf8'))
          }
        } catch {}
      }
      return testContents
    }
    const targets = new Set()
    for (const f of dirtyFiles) {
      if (testFiles.has(f)) {
        targets.add(f)
        continue
      }
      const matched = new Set()
      if (/\.[cm]?[jt]sx?$/i.test(f)) {
        for (const parent of rev.get(f) || []) {
          if (testFiles.has(parent)) matched.add(parent)
        }
        const stem = fileStem(f)
        if (stem && !GENERIC_STEMS.has(stem) && stem.length >= 3) {
          for (const tf of testByStem.get(stem) || []) matched.add(tf)
        }
      } else {
        // Non-JS assets (e.g. project.html, update-manifest.json, update-manifest.sig): scan test text by basename.
        const base = path.posix.basename(f)
        const stem = fileStem(f)
        if (base.length >= 5 && !GENERIC_STEMS.has(stem)) {
          for (const [tf, text] of loadTestContents()) {
            if (text.includes(base)) matched.add(tf)
          }
        }
      }
      if (!matched.size) {
        if (requireAllCovered) return null
        continue
      }
      for (const tf of matched) targets.add(tf)
    }
    const list = [...targets].sort()
    const maxRatio = opts.maxRatio ?? 0.45
    const maxTargets = opts.maxTargets ?? Math.floor(testFiles.size * maxRatio)
    if (!list.length || list.length >= testFiles.size || list.length > maxTargets) return null
    return {
      cmd: process.execPath,
      args: ['--test', ...list.map(f => './' + f)],
      targets: list,
      note: `${list.length} 个直接关联测试`,
    }
  }

  if (mode === 'unit-smoke') {
    const isUnit = tf => /(^|\/)unit\//i.test(tf)
    const testByStem = new Map()
    for (const tf of testFiles) {
      const stem = fileStem(tf).replace(/^test[_-]/, '')
      if (!stem || GENERIC_STEMS.has(stem) || stem.length < 3) continue
      if (!testByStem.has(stem)) testByStem.set(stem, [])
      testByStem.get(stem).push(tf)
    }
    for (const list of testByStem.values()) {
      list.sort((a, b) => Number(isUnit(b)) - Number(isUnit(a)) || a.localeCompare(b))
    }
    let testContents = null
    const loadTestContents = () => {
      if (testContents) return testContents
      testContents = new Map()
      for (const tf of testFiles) {
        try {
          const full = path.join(projectRoot, tf)
          const st = fs.lstatSync(full)
          if (st.isFile() && !st.isSymbolicLink() && st.size <= 512 * 1024) {
            testContents.set(tf, fs.readFileSync(full, 'utf8'))
          }
        } catch {}
      }
      return testContents
    }
    const targets = new Set()
    for (const f of dirtyFiles) {
      if (testFiles.has(f)) {
        targets.add(f)
        continue
      }
      const stem = fileStem(f)
      if (/\.[cm]?[jt]sx?$/i.test(f)) {
        if (stem && !GENERIC_STEMS.has(stem) && stem.length >= 3) {
          const matches = testByStem.get(stem) || []
          const unitMatches = matches.filter(isUnit)
          const picked = unitMatches.length ? unitMatches : matches.slice(0, 2)
          for (const tf of picked) targets.add(tf)
        }
      } else {
        const base = path.posix.basename(f)
        if (base.length >= 5 && !GENERIC_STEMS.has(stem)) {
          const matched = []
          for (const [tf, text] of loadTestContents()) {
            if (text.includes(base)) matched.push(tf)
          }
          matched.sort((a, b) => Number(isUnit(b)) - Number(isUnit(a)) || a.localeCompare(b))
          const unitMatches = matched.filter(isUnit)
          const picked = unitMatches.length ? unitMatches.slice(0, 2) : matched.slice(0, 2)
          for (const tf of picked) targets.add(tf)
        }
      }
    }
    const list = [...targets].sort()
    const maxTargets = opts.maxTargets ?? Math.min(6, Math.max(1, Math.floor(testFiles.size * 0.35)))
    if (!list.length || list.length > maxTargets || list.length >= testFiles.size) return null
    return {
      cmd: process.execPath,
      args: ['--test', ...list.map(f => './' + f)],
      targets: list,
      note: `${list.length} 个核心单测快验`,
    }
  }

  return null
}

// Re-export helper check for potential diagnostic callers.
export { isTest, localFile }
