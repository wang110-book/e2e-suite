/**
 * PreToolUse Git command guard (shared by Antigravity and ZCode hooks).
 *
 * Uses vendored MIT `shell-quote` plus a thin PowerShell normalization layer
 * to accurately detect `git commit` (incl. --amend, --no-verify) and `git push`
 * without brittle regex matching on raw command strings.
 *
 * Never spawns test commands directly: always delegates verification to runGate().
 * Never writes to user repositories (100% read-only git inspections).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { parse as parseShell } from './vendor/shell-quote.mjs'
import {
  computeTreeDigest, FULL_PASSED_DELIVERY_ESCALATIONS, isIgnorableUntrackedFile, backgroundHandoffThresholdMs, typicalFullDurationMs, } from './smart-schedule.mjs'
import { runGate } from './gate-core.mjs'
import { findRoot } from './gate-namespace.mjs'
import { detect } from './runner-detect.mjs'
import { headRevision } from './gate-state.mjs'
import { protectionFor, settingsFor, listRuns, runDetail } from './project-store.mjs'

const CLI_PATH = fileURLToPath(new URL('./gate-cli.mjs', import.meta.url))
const NON_TRIGGER_DOC_RE = /^(?:README(?:\.[\w-]+)?|CHANGELOG(?:\.[\w-]+)?|LICENSE(?:\.\w+)?|docs\/)/i
const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s
const PWSH_ENV_RE = /^\s*\$env:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:'([^']*)'|"([^"]*)"|([^\s;|&\r\n]+))\s*(?:[;\r\n]+|$)/i
const SHELL_SEP_OPS = new Set(['&&', '||', ';', '|', '|&', '&', ';;', ';&', ';;&'])

function stripGitExe(token) {
  if (typeof token !== 'string') return ''
  const base = path.win32.basename(token).toLowerCase()
  return (base === 'git' || base === 'git.exe') ? 'git' : token
}

function unescapePwshBackticks(src) {
  let out = ''
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      out += ch
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      out += ch
      continue
    }
    if (ch === '`' && !inSingle) {
      const next = src[i + 1]
      if (next === '\r' && src[i + 2] === '\n') { i += 2; continue }
      if (next === '\n') { i += 1; continue }
      if (next !== undefined) {
        out += '\\' + next
        i += 1
        continue
      }
    }
    out += ch
  }
  return out
}

export function normalizePowerShellCommand(raw) {
  const pwshEnv = Object.create(null)
  let s = String(raw || '')
  // Extract leading / chained PowerShell $env:VAR = VAL assignments.
  let rest = s
  const prefixMatches = []
  rest = rest.replace(/(?:^|[;\r\n])\s*\$env:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:'([^']*)'|"([^"]*)"|([^\s;|&\r\n]+))/gi, (full, name, sq, dq, bare) => {
    const val = sq !== undefined ? sq : dq !== undefined ? dq : bare
    pwshEnv[name] = val
    prefixMatches.push(`${name}=${val}`)
    return full.startsWith(';') || full.startsWith('\n') || full.startsWith('\r') ? full[0] : ''
  })
  // Strip any leftover leading $env: statement cleanly.
  while (PWSH_ENV_RE.test(rest)) {
    const m = PWSH_ENV_RE.exec(rest)
    const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4]
    pwshEnv[m[1]] = val
    rest = rest.slice(m[0].length)
  }
  // Normalize PowerShell call operator `& "git.exe"` / `& 'git'` / `& git`
  rest = rest.replace(/(^|[;\r\n|&])\s*&\s+(?:"([^"]*git(?:\.exe)?)"|'([^']*git(?:\.exe)?)'|([^\s;|&]*git(?:\.exe)?))/gi, (_m, sep, dq, sq, bare) => {
    const bin = dq || sq || bare
    return `${sep} "${bin}"`
  })
  // Normalize statement newlines into `;` so shell-quote separates them reliably.
  rest = unescapePwshBackticks(rest).replace(/\r?\n/g, ' ; ')
  return { normalized: rest.trim(), pwshEnv }
}

function splitSegments(tokens) {
  const segments = []
  let cur = []
  for (const tok of tokens) {
    if (tok && typeof tok === 'object' && typeof tok.op === 'string') {
      if (SHELL_SEP_OPS.has(tok.op)) {
        if (cur.length) segments.push(cur)
        cur = []
      }
      // Redirection / subshell ops are ignored for command word extraction
      continue
    }
    if (tok && typeof tok === 'object' && 'comment' in tok) continue
    if (typeof tok === 'string') cur.push(tok)
  }
  if (cur.length) segments.push(cur)
  return segments
}

function resolveDir(baseDir, candidate) {
  if (!candidate || typeof candidate !== 'string') return baseDir
  const cleaned = candidate.trim()
  if (!cleaned) return baseDir
  if (path.isAbsolute(cleaned) || /^[A-Za-z]:[\\/]/.test(cleaned)) {
    return path.resolve(cleaned)
  }
  return path.resolve(baseDir, cleaned)
}

function matchWorkspace(dir, workspacePaths = []) {
  if (!Array.isArray(workspacePaths) || !workspacePaths.length) return dir
  const isWin = process.platform === 'win32'
  const norm = p => {
    const r = path.resolve(p)
    return isWin ? r.toLowerCase() : r
  }
  const targetCmp = norm(dir)
  const sorted = [...workspacePaths].filter(Boolean).sort((a, b) => b.length - a.length)
  for (const ws of sorted) {
    const wsCmp = norm(ws)
    if (targetCmp === wsCmp || targetCmp.startsWith(wsCmp + path.sep)) return dir
  }
  return dir
}

export function parseGitIntent(commandLine, { cwd = process.cwd(), workspacePaths = [], env = process.env } = {}) {
  const empty = {
    matched: false,
    action: null,
    targetDir: path.resolve(cwd || process.cwd()),
    amend: false,
    commitAll: false,
    noVerifyFlag: false,
    skipEnv: env?.TEST_GATE_SKIP === '1',
    dryRun: false,
  }
  if (typeof commandLine !== 'string' || !commandLine.trim()) return empty

  const { normalized, pwshEnv } = normalizePowerShellCommand(commandLine)
  if (!normalized) return empty

  const mergedEnv = { ...env, ...pwshEnv }
  let tokens
  try {
    tokens = parseShell(normalized, name => mergedEnv[name] ?? '')
  } catch {
    return empty
  }
  const segments = splitSegments(tokens)
  let currentDir = path.resolve(cwd || process.cwd())
  let globalSkip = mergedEnv.TEST_GATE_SKIP === '1'
  let bestIntent = null

  for (const seg of segments) {
    const segEnv = Object.create(null)
    let idx = 0
    while (idx < seg.length) {
      const m = ENV_ASSIGN_RE.exec(seg[idx])
      if (m && !seg[idx].includes('/') && !seg[idx].includes('\\')) {
        segEnv[m[1]] = m[2]
        idx += 1
        continue
      }
      break
    }
    if (segEnv.TEST_GATE_SKIP === '1') {
      globalSkip = true
    }
    if (idx >= seg.length) continue

    const cmdWord = seg[idx]
    const cmdLower = cmdWord.toLowerCase()

    // Handle `cd <dir>`, `Set-Location <dir>`, `sl <dir>`, `pushd <dir>`
    if (cmdLower === 'cd' || cmdLower === 'set-location' || cmdLower === 'sl' || cmdLower === 'pushd') {
      const dirArgs = seg.slice(idx + 1).filter(a => a !== '/d' && a !== '-Path' && a !== '-LiteralPath')
      if (dirArgs[0]) currentDir = resolveDir(currentDir, dirArgs[0])
      continue
    }

    if (stripGitExe(cmdWord) !== 'git') continue

    // Parse git global flags (`-C <dir>`, `-c k=v`, `--git-dir`, etc.) before subcommand
    let gitDir = currentDir
    let j = idx + 1
    let subcmd = null
    while (j < seg.length) {
      const a = seg[j]
      if (a === '-C' && seg[j + 1]) {
        gitDir = resolveDir(gitDir, seg[j + 1])
        j += 2
        continue
      }
      if (a.startsWith('-C') && a.length > 2) {
        gitDir = resolveDir(gitDir, a.slice(2))
        j += 1
        continue
      }
      if (a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace' || a === '--exec-path') {
        j += 2
        continue
      }
      if (a.startsWith('-')) {
        j += 1
        continue
      }
      subcmd = a.toLowerCase()
      j += 1
      break
    }

    if (subcmd !== 'commit' && subcmd !== 'push') continue

    const subArgs = seg.slice(j)
    const segSkip = globalSkip || segEnv.TEST_GATE_SKIP === '1'
    let dryRun = false
    let amend = false
    let commitAll = false
    let noVerifyFlag = false

    for (let k = 0; k < subArgs.length; k++) {
      const arg = subArgs[k]
      if (arg === '--') break
      if (arg === '--dry-run') { dryRun = true; continue }
      if (subcmd === 'push' && arg === '-n') { dryRun = true; continue }
      if (subcmd === 'commit') {
        if (arg === '--amend') { amend = true; continue }
        if (arg === '--all' || arg === '-a') { commitAll = true; continue }
        if (arg === '--no-verify' || arg === '-n') { noVerifyFlag = true; continue }
        // Combined short flags like `-am`, `-an`, `-anm`
        if (/^-[a-zA-Z]+$/.test(arg)) {
          if (arg.includes('a')) commitAll = true
          if (arg.includes('n')) noVerifyFlag = true
        }
      }
    }

    const intent = {
      matched: true,
      action: subcmd,
      targetDir: matchWorkspace(gitDir, workspacePaths),
      amend,
      commitAll,
      noVerifyFlag,
      skipEnv: segSkip,
      dryRun,
    }
    // Prefer commit over push if chained (`git commit && git push`) so commit gate runs first
    if (!bestIntent || (!bestIntent.matched) || (bestIntent.action === 'push' && subcmd === 'commit')) {
      bestIntent = intent
    }
  }

  return bestIntent || empty
}

function readGitPathList(projectRoot, args) {
  const r = spawnSync('git', ['--no-optional-locks', ...args], {
    cwd: projectRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (r.status !== 0 || typeof r.stdout !== 'string') return null
  return r.stdout.split('\0').filter(Boolean).map(p => p.replace(/\\/g, '/'))
}

export function detectPartialStaging(projectRoot, { commitAll = false } = {}) {
  if (commitAll) return { partial: false, hasStaged: true, overlappingFiles: [] }
  const staged = readGitPathList(projectRoot, ['diff', '--cached', '--name-only', '-z'])
  if (staged === null) return { partial: false, hasStaged: false, overlappingFiles: [] }
  if (staged.length === 0) return { partial: false, hasStaged: false, overlappingFiles: [] }

  const unstaged = readGitPathList(projectRoot, ['diff', '--name-only', '-z']) || []
  const stagedSet = new Set(staged)
  const overlappingFiles = unstaged.filter(f => stagedSet.has(f))
  const unstagedNonDoc = unstaged.filter(f => !NON_TRIGGER_DOC_RE.test(f) && !isIgnorableUntrackedFile(f))

  const stagedDigest = computeTreeDigest(projectRoot, { stagedOnly: true })
  const workingDigest = computeTreeDigest(projectRoot, { stagedOnly: false })

  if (overlappingFiles.length > 0 || (stagedDigest && workingDigest && stagedDigest !== workingDigest && unstagedNonDoc.length > 0)) {
    return {
      partial: true,
      hasStaged: true,
      stagedFiles: staged,
      overlappingFiles,
      unstagedFiles: unstagedNonDoc,
      stagedDigest,
      workingDigest,
    }
  }
  return { partial: false, hasStaged: true, stagedFiles: staged, overlappingFiles: [], stagedDigest, workingDigest }
}

function isVerifiedRunForMode(run, gateMode) {
  if (!run || run.testResult !== 'passed') return false
  const okDecision = run.decision === 'pass' ||
    (run.decision === 'unevaluated' && run.scope === 'full' && FULL_PASSED_DELIVERY_ESCALATIONS.has(run.reason))
  if (!okDecision) return false
  const runMode = run.verifiedGateMode || run.policy?.values?.gateMode || 'smart'
  if (gateMode === 'strict') return run.scope === 'full' && (runMode === 'strict' || run.policy?.strict === true)
  if (gateMode === 'standard') return run.scope === 'full'
  return run.scope === 'full' || run.schedule?.reason === 'smart-milestone-closure'
}

function findVerifiedSnapshotForTree(projectRoot, treeDigest, gateMode) {
  if (!treeDigest) return null
  try {
    const items = listRuns(projectRoot, { limit: 10 }).items || []
    for (const s of items) {
      if (!s?.id) continue
      let d = null
      try { d = runDetail(projectRoot, s.id) } catch {}
      if (!d) continue
      if (d.verifiedTreeDigest === treeDigest && isVerifiedRunForMode(d, gateMode)) return d
    }
  } catch {}
  return null
}

function isProtectedSatisfyingMode(protection, head, gateMode) {
  if (!protection || !head || protection.commit !== head) return false
  if (gateMode === 'strict') {
    return protection.verifiedGateMode === 'strict' && protection.verifiedScope === 'full'
  }
  if (gateMode === 'standard') {
    return protection.verifiedScope === 'full' || protection.origin === 'prepare' || protection.origin === 'auto-head' || protection.origin === 'full-advance'
  }
  return true
}

function isDocsOnlyFiles(files) {
  if (!Array.isArray(files) || !files.length) return false
  return files.every(f => NON_TRIGGER_DOC_RE.test(f) || isIgnorableUntrackedFile(f))
}

function buildHandoffMessage(projectRoot, res) {
  const est = res?.handoff?.estimatedSec ? `（预计约 ${res.handoff.estimatedSec} 秒）` : ''
  const cli = res?.handoff?.cliPath || CLI_PATH
  return `e2e-suite 提交前拦截：当前改动需要运行完整测试${est}。请先用后台命令执行：\nnode "${cli}" run "${projectRoot}" --full --stream\n跑绿后再次执行提交/推送即可 0 秒命中缓存放行。`
}

export function evaluateGitCommandGate(commandLine, { cwd = process.cwd(), workspacePaths = [], session, host = 'antigravity', env = process.env } = {}) {
  try {
    const intent = parseGitIntent(commandLine, { cwd, workspacePaths, env })
    if (!intent.matched) return { decision: 'allow', reason: 'not-gated', intent }
    if (intent.dryRun) return { decision: 'allow', reason: 'dry-run', intent }
    if (intent.skipEnv) return { decision: 'allow', reason: 'skip-env', intent }

    const projectRoot = findRoot(intent.targetDir)
    if (!fs.existsSync(path.join(projectRoot, '.git'))) {
      // Check ancestor git repo
      const checkGit = spawnSync('git', ['--no-optional-locks', 'rev-parse', '--show-toplevel'], {
        cwd: projectRoot, encoding: 'utf8', windowsHide: true, timeout: 3000,
      })
      if (checkGit.status !== 0) return { decision: 'allow', reason: 'not-git-repo', intent }
    }

    const plan = detect(projectRoot)
    if (!plan) return { decision: 'allow', reason: 'no-test-stack', intent }

    const { values } = settingsFor(projectRoot, session)
    const gateMode = values.gateMode || 'smart'
    let protection = null
    try { protection = protectionFor(projectRoot) } catch {}

    if (intent.action === 'commit') {
      const staging = detectPartialStaging(projectRoot, { commitAll: intent.commitAll })
      if (!staging.hasStaged && !intent.amend) {
        return { decision: 'allow', reason: 'nothing-staged', intent }
      }
      if (staging.partial) {
        const list = (staging.overlappingFiles?.length ? staging.overlappingFiles : staging.unstagedFiles || []).slice(0, 5).join('、')
        return {
          decision: 'deny',
          reason: 'partial-staging',
          intent,
          message: `e2e-suite 提交前拦截：检测到部分暂存或工作区与暂存区不一致（${list || 'staged vs working-tree'}）。为防止验证结果与实际提交内容错位，请先完成 git add 或暂存未提交改动后再提交。`,
        }
      }
      const stagedList = staging.stagedFiles || (intent.commitAll ? readGitPathList(projectRoot, ['diff', '--name-only', 'HEAD', '-z']) : [])
      if (stagedList?.length && isDocsOnlyFiles(stagedList) && !intent.amend) {
        return { decision: 'allow', reason: 'docs-only', intent }
      }

      const treeDigest = computeTreeDigest(projectRoot, { stagedOnly: !intent.commitAll })
      if (treeDigest && findVerifiedSnapshotForTree(projectRoot, treeDigest, gateMode)) {
        return { decision: 'allow', reason: 'verified-snapshot', intent, projectRoot, treeDigest }
      }

      const res = runGate(projectRoot, {
        workspace: projectRoot,
        session,
        explicitDelivery: true,
        allowBackgroundHandoff: true,
        trigger: 'pre-commit',
      })
      const passedOk = res.decision === 'pass' ||
        (res.scope === 'full' && res.testResult === 'passed' && FULL_PASSED_DELIVERY_ESCALATIONS.has(res.reason))
      if (passedOk) {
        return { decision: 'allow', reason: 'verified-now', intent, projectRoot, runId: res.runId }
      }
      if (res.reason === 'background-handoff') {
        return { decision: 'deny', reason: 'background-handoff', intent, projectRoot, message: buildHandoffMessage(projectRoot, res) }
      }
      const noVerifyNote = intent.noVerifyFlag ? '（注意：PreToolUse 门禁不会因 --no-verify 跳过）' : ''
      const tailHint = res.runId ? `（运行记录 ${res.runId}）` : ''
      const summary = res.messages?.[0] || `验证未通过（${res.reason}）`
      return {
        decision: 'deny',
        reason: res.reason || 'verification-failed',
        intent,
        projectRoot,
        runId: res.runId,
        message: `e2e-suite 提交前拦截：${summary}${noVerifyNote}${tailHint}`,
      }
    }

    if (intent.action === 'push') {
      const head = headRevision(projectRoot)
      const headTreeDigest = computeTreeDigest(projectRoot, { ref: 'HEAD' })
      if (isProtectedSatisfyingMode(protection, head, gateMode)) {
        return { decision: 'allow', reason: 'head-protected', intent, projectRoot, head }
      }
      if (headTreeDigest && findVerifiedSnapshotForTree(projectRoot, headTreeDigest, gateMode)) {
        return { decision: 'allow', reason: 'head-verified-snapshot', intent, projectRoot, head, headTreeDigest }
      }

      // Check if worktree is clean enough to run verification right now; otherwise instruct background run
      const fullMs = typicalFullDurationMs(projectRoot, '.')
      const bgThreshold = backgroundHandoffThresholdMs()
      if (fullMs !== null && Number.isFinite(bgThreshold) && fullMs >= bgThreshold) {
        return {
          decision: 'deny',
          reason: 'background-handoff',
          intent,
          projectRoot,
          message: buildHandoffMessage(projectRoot, { handoff: { cliPath: CLI_PATH, estimatedSec: Math.round(fullMs / 1000) } }),
        }
      }

      const res = runGate(projectRoot, {
        workspace: projectRoot,
        session,
        explicitDelivery: true,
        allowBackgroundHandoff: true,
        trigger: 'pre-push',
      })
      const passedOk = res.decision === 'pass' ||
        (res.scope === 'full' && res.testResult === 'passed' && FULL_PASSED_DELIVERY_ESCALATIONS.has(res.reason))
      if (passedOk) {
        return { decision: 'allow', reason: 'verified-now', intent, projectRoot, runId: res.runId }
      }
      if (res.reason === 'background-handoff') {
        return { decision: 'deny', reason: 'background-handoff', intent, projectRoot, message: buildHandoffMessage(projectRoot, res) }
      }
      return {
        decision: 'deny',
        reason: res.reason || 'unverified-head',
        intent,
        projectRoot,
        runId: res.runId,
        message: `e2e-suite 推送前拦截：待推送的 HEAD（${(head || '').slice(0, 8)}）尚未通过 ${gateMode} 模式验证（${res.reason}）。请先运行：node "${CLI_PATH}" run "${projectRoot}" --full --stream`,
      }
    }

    return { decision: 'allow', reason: 'not-gated', intent }
  } catch (err) {
    return {
      decision: 'allow',
      reason: 'guard-error',
      warning: `PreToolUse 门禁异常，已放行：${err?.message || err}`,
    }
  }
}
