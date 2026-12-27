import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { projectDir, atomicWriteFile, atomicWriteJson, safeRmSync } from './project-store.mjs'

const GATE_CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'gate-cli.mjs')
const TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go)|test\.[cm]?[jt]sx?|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/
const MAX_CONTENT_BYTES = 512 * 1024
const hash = value => createHash('sha256').update(value).digest('hex')
const nowIso = () => new Date().toISOString()

function l5Dir(root) {
  return path.join(projectDir(root), 'l5')
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (e) {
    if (e.code === 'ENOENT') return fallback
    throw Error('L5 存储读取失败：' + path.basename(file))
  }
}

function writeJson(root, name, value) {
  atomicWriteJson(path.join(l5Dir(root), name), value)
}

function loadStore(root) {
  const dir = l5Dir(root)
  return {
    defects: readJson(path.join(dir, 'defects.json'), []),
    candidates: readJson(path.join(dir, 'candidates.json'), []).map(candidate => {
      // Legacy full-suite success is not case evidence. Never alter already-applied files.
      if (candidate.status === 'verified' && candidate.verification?.proofVersion !== 2) {
        return { ...candidate, status:'candidate', verification:{ok:false, reason:'case-evidence-required'} }
      }
      return candidate
    }),
    audit: readJson(path.join(dir, 'audit.json'), []),
    rules: readJson(path.join(dir, 'rules.json'), []),
    stats: readJson(path.join(dir, 'stats.json'), { duplicateReportsMerged: 0, extraSummaryCalls: 0 }),
  }
}

function cleanRelPath(rel, label = '路径') {
  if (typeof rel !== 'string' || !rel.trim()) throw Error(label + ' 不能为空')
  const normalized = rel.trim()
  if (normalized.length > 260 || /[\\:\0\r\n]/.test(normalized) || normalized.startsWith('/')) {
    throw Error(label + ' 必须是项目内相对路径')
  }
  const parts = normalized.split('/')
  if (parts.some(p => !p || p === '.' || p === '..' || p === 'node_modules' || p === '.git' || /[. ]$/.test(p))) {
    throw Error(label + ' 包含非法片段：' + normalized)
  }
  return normalized
}

function cleanModule(mod) {
  if (mod === undefined || mod === null || mod === '' || mod === '.') return '.'
  return cleanRelPath(mod, 'module')
}

function assertSafeTarget(root, rel) {
  const clean = cleanRelPath(rel, 'file')
  const realRoot = fs.realpathSync.native(root)
  let current = realRoot
  const parts = clean.split('/')
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i])
    const stat = fs.lstatSync(current, { throwIfNoEntry: false })
    if (!stat) continue
    if (stat.isSymbolicLink()) throw Error('拒绝写入包含符号链接的路径：' + clean)
    const last = i === parts.length - 1
    if (last && (!stat.isFile() || stat.nlink !== 1)) throw Error('目标文件不可安全覆盖：' + clean)
    if (!last && !stat.isDirectory()) throw Error('父路径不是目录：' + clean)
  }
  const resolved = path.resolve(realRoot, clean)
  if (!resolved.startsWith(realRoot + path.sep) && resolved !== realRoot) {
    throw Error('目标路径越界：' + clean)
  }
  return { clean, abs: resolved }
}

const SENSITIVE_ENV_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH|COOKIE|PRIVATE|BEARER)/i
const DANGEROUS_CODE_RE = /\b(?:child_process|execSync|spawnSync|execFileSync|rmSync|unlinkSync|rmdirSync|shutil\.rmtree|os\.system|subprocess\.(?:run|Popen|call)|eval\s*\(|new\s+Function|readFileSync|writeFileSync|node:fs|fs\/promises|node:http|node:https|node:net|node:tls|node:dgram|node:dns|node:worker_threads|process\.binding|process\.dlopen|urllib|http\.client|socket|ctypes|__import__)\b|\b(?:fetch|exec)\s*\(/
const ASSERT_RE = /\b(?:assert|expect|test|it|def\s+test_|pytest\.raises|unittest)\b/

export function sandboxEnv(tmpHome, baseEnv = process.env) {
  const clean = {}
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue
    if (SENSITIVE_ENV_RE.test(k) || /^GIT_CONFIG_(COUNT|VALUE_\d+|PARAMETERS)$/i.test(k)) continue
    clean[k] = v
  }
  return {
    ...clean,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    E2E_SUITE_HOME: tmpHome,
    CI: 'true',
  }
}

export function staticGateCheck(kind, spec = {}) {
  if (kind === 'selection-rule') {
    if (!Array.isArray(spec.targets) || !spec.targets.length) {
      return { ok: false, reason: 'static-gate-rejected', detail: '选测规则缺少目标文件' }
    }
    return { ok: true }
  }
  const content = typeof spec.content === 'string' ? spec.content : ''
  if (!content.trim()) {
    return { ok: false, reason: 'static-gate-rejected', detail: '候选内容为空' }
  }
  if (DANGEROUS_CODE_RE.test(content)) {
    const match = content.match(DANGEROUS_CODE_RE)?.[0] || ''
    return { ok: false, reason: 'static-gate-rejected', detail: `静态闸门拦截高危调用：${match}` }
  }
  if (kind === 'regression-test') {
    if (!TEST_FILE_RE.test(String(spec.file || ''))) {
      return { ok: false, reason: 'static-gate-rejected', detail: '测试文件路径不符合规范命名' }
    }
    if (!ASSERT_RE.test(content)) {
      return { ok: false, reason: 'static-gate-rejected', detail: '回归测试缺少有效断言或测试定义' }
    }
  }
  return { ok: true }
}

function gitEnv() {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  }
}

function resolveCommit(root, ref) {
  if (typeof ref !== 'string' || !ref.trim() || ref.startsWith('-')) return null
  try {
    const out = execFileSync('git', ['rev-parse', '--verify', ref.trim() + '^{commit}'], {
      cwd: root,
      env: gitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000,
    }).trim()
    return /^[a-f0-9]{40,64}$/.test(out) ? out : null
  } catch {
    return null
  }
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
  } catch {}
}

function runIsolatedGate(srcRoot, commit, candidateFile, candidateContent, tmpHome, method = null) {
  const rootReal = fs.realpathSync.native(srcRoot)
  let repoTop = rootReal
  try {
    repoTop = fs.realpathSync.native(execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: rootReal, env: gitEnv(), encoding: 'utf8', windowsHide: true, timeout: 5000,
    }).trim())
  } catch {}
  const relPrefix = path.relative(repoTop, rootReal).replaceAll('\\', '/')
  const cloneDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-l5-replay-')))
  const createdLinks = []
  let safeToRemove = true
  try {
    execFileSync('git', ['clone', '--no-hardlinks', '--local', '--quiet', repoTop, cloneDir], {
      env: gitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    })
    execFileSync('git', ['checkout', '--detach', '--quiet', commit], {
      cwd: cloneDir,
      env: gitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    })
    const cloneModule = relPrefix ? path.join(cloneDir, ...relPrefix.split('/')) : cloneDir
    const excludeFile = path.join(cloneDir, '.git', 'info', 'exclude')
    linkNodeModules(repoTop, cloneDir, '/node_modules', excludeFile, createdLinks)
    if (relPrefix) {
      linkNodeModules(rootReal, cloneModule, `/${relPrefix}/node_modules`, excludeFile, createdLinks)
    }
    if (candidateFile) {
      const target = assertSafeTarget(cloneModule, candidateFile)
      fs.mkdirSync(path.dirname(target.abs), { recursive: true })
      if (!method && fs.existsSync(target.abs)) return {status:null, parsed:null, reason:'existing-regression-target'}
      fs.writeFileSync(target.abs, candidateContent, {encoding:'utf8',flag:method ? 'w' : 'wx'})
    }
    const res = spawnSync(process.execPath, [GATE_CLI, 'run', cloneModule, '--ci', ...(method ? ['--replay-method',method] : ['--replay-file',candidateFile])], {
      cwd: cloneModule,
      env: sandboxEnv(tmpHome),
      encoding: 'utf8',
      timeout: 90000,
      maxBuffer: 8 * 1024 * 1024,
    })
    let parsed = null
    try {
      parsed = JSON.parse(res.stdout || '')
    } catch { /* 保留原始输出摘要供诊断 */ }
    return { status: res.status, parsed, stderr: (res.stderr || '').slice(-1000), stdout: (res.stdout || '').slice(-2000) }
  } finally {
    for (const link of createdLinks) {
      try { fs.unlinkSync(link) }
      catch {
        try { fs.rmdirSync(link) } catch { safeToRemove = false }
      }
    }
    if (safeToRemove) safeRmSync(cloneDir)
  }
}

function normalizeToken(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
}

// The file being loaded or a name appearing in a failure log is insufficient.
// Accept exact case IDs only, including the file-qualified forms produced by the runners.
function replayCase(parsed, key, file, testName) {
  if (parsed?.scope !== 'full' || !Array.isArray(parsed[key])) return false
  if (['node-test','jest'].includes(parsed.runner)) {
    const matches = parsed.replayCases?.filter(c=>c.name === testName) || []
    return matches.length === 1 && matches[0].outcome === key && parsed[key].includes(testName)
  }
  const id = parsed.runner === 'pytest' ? file+'::'+testName : file+' > '+testName
  return parsed[key].includes(id)
}

function targetSnapshot(root, spec) {
  const files = spec.file ? [spec.file,...(spec.callers || [])] : spec.targets
  return {head:resolveCommit(root,'HEAD'), files:files.map(file=>{
    const {abs} = assertSafeTarget(root,file)
    return [file,fs.existsSync(abs) ? hash(fs.readFileSync(abs)) : null]
  })}
}

export function activeSelectionRules(root) {
  return readJson(path.join(l5Dir(root), 'rules.json'), [])
}

export function recordExtraSummaryCall(root) {
  const stats = readJson(path.join(l5Dir(root), 'stats.json'), { duplicateReportsMerged: 0, extraSummaryCalls: 0 })
  stats.extraSummaryCalls = (stats.extraSummaryCalls || 0) + 1
  writeJson(root, 'stats.json', stats)
  return stats.extraSummaryCalls
}

export function reportDefect(root, input = {}) {
  const summary = String(input.summary ?? input.behavior ?? '').trim()
  if (!summary || summary.length > 500) throw Error('缺陷 summary 必填且不超过 500 字符')
  const behavior = String(input.behavior ?? summary).trim().slice(0, 500)
  const mod = cleanModule(input.module)
  const failureSignature = String(input.failureSignature ?? '').trim().slice(0, 300)
  const note = String(input.note ?? '').trim().slice(0, 500)
  const fingerprint = hash(JSON.stringify([mod, normalizeToken(behavior), normalizeToken(failureSignature)]))
  const store = loadStore(root)
  const occurrence = {
    at: nowIso(),
    source: String(input.source || 'manual').slice(0, 80),
    runId: input.runId || null,
    verdict: input.verdict || null,
    note,
  }
  const existing = store.defects.find(d => d.fingerprint === fingerprint)
  if (existing) {
    existing.occurrences.push(occurrence)
    if (!existing.bugCommit && input.bugCommit) existing.bugCommit = String(input.bugCommit).trim()
    if (!existing.fixedCommit && input.fixedCommit) existing.fixedCommit = String(input.fixedCommit).trim()
    existing.updatedAt = occurrence.at
    store.stats.duplicateReportsMerged = (store.stats.duplicateReportsMerged || 0) + 1
    writeJson(root, 'defects.json', store.defects)
    writeJson(root, 'stats.json', store.stats)
    return { defect: existing, merged: true }
  }
  const defect = {
    id: 'def-' + randomUUID().slice(0, 12),
    fingerprint,
    summary,
    behavior,
    module: mod,
    failureSignature,
    bugCommit: input.bugCommit ? String(input.bugCommit).trim() : null,
    fixedCommit: input.fixedCommit ? String(input.fixedCommit).trim() : null,
    status: 'open',
    createdAt: occurrence.at,
    updatedAt: occurrence.at,
    occurrences: [occurrence],
    candidateIds: [],
  }
  store.defects.push(defect)
  writeJson(root, 'defects.json', store.defects)
  return { defect, merged: false }
}

export function proposeCandidate(root, input = {}) {
  const kind = input.kind
  if (!['regression-test', 'selection-rule', 'shared-method'].includes(kind)) {
    throw Error('kind 必须是 regression-test、selection-rule 或 shared-method')
  }
  const store = loadStore(root)
  const defect = input.defectId ? store.defects.find(d => d.id === input.defectId) : null
  if (input.defectId && !defect) throw Error('找不到关联缺陷：' + input.defectId)

  let spec, targetKey
  if (kind === 'regression-test') {
    const file = cleanRelPath(input.file, 'file')
    if (!TEST_FILE_RE.test(file)) throw Error('回归测试文件需符合常规发现命名规则：' + file)
    if (fs.existsSync(assertSafeTarget(root,file).abs)) throw Error('回归测试必须使用独立新文件，不能替换已有测试')
    const testName = String(input.testName || '').trim()
    if (!testName || testName.length > 200) throw Error('regression-test 需要有效的 testName')
    const content = typeof input.content === 'string' ? input.content : ''
    if (!content.trim() || Buffer.byteLength(content) > MAX_CONTENT_BYTES) throw Error('content 不能为空且不得超过 512 KiB')
    const bugCommit = (input.bugCommit ?? defect?.bugCommit ?? null)
    const fixedCommit = (input.fixedCommit ?? defect?.fixedCommit ?? null)
    spec = { file, testName, content, bugCommit, fixedCommit }
    targetKey = hash(JSON.stringify([kind, file, testName, hash(content), bugCommit, fixedCommit]))
  } else if (kind === 'selection-rule') {
    const mod = cleanModule(input.module ?? defect?.module)
    if (!Array.isArray(input.targets) || !input.targets.length) throw Error('selection-rule 需要非空 targets 数组')
    const targets = [...new Set(input.targets.map(t => cleanRelPath(t, 'target')))].sort()
    const historyCases = Array.isArray(input.historyCases) ? input.historyCases.map(c => ({
      dirtyFiles: Array.isArray(c?.dirtyFiles) ? c.dirtyFiles.map(f => cleanRelPath(f, 'dirtyFile')) : [],
      expectedTargets: Array.isArray(c?.expectedTargets) ? c.expectedTargets.map(t => cleanRelPath(t, 'expectedTarget')) : [],
    })) : []
    spec = { module: mod, targets, historyCases }
    targetKey = hash(JSON.stringify([kind, mod, targets, historyCases]))
  } else {
    const file = cleanRelPath(input.file, 'file')
    const symbol = String(input.symbol || '').trim()
    if (!symbol || !/^[a-zA-Z_$][\w$]*$/.test(symbol)) throw Error('shared-method 需要合法 symbol 标识符')
    const content = typeof input.content === 'string' ? input.content : ''
    if (!content.trim() || Buffer.byteLength(content) > MAX_CONTENT_BYTES) throw Error('content 不能为空且不得超过 512 KiB')
    const purpose = String(input.purpose || '').trim().slice(0, 300)
    const callers = Array.isArray(input.callers) ? [...new Set(input.callers.map(c => cleanRelPath(c, 'caller')))] : []
    spec = { file, symbol, content, purpose, callers }
    targetKey = hash(JSON.stringify([kind, file, symbol, hash(content), callers]))
  }

  const duplicate = store.candidates.find(c => c.targetKey === targetKey && c.defectId === (defect?.id || null))
  if (duplicate) return { candidate: duplicate, duplicate: true }

  const candidate = {
    id: 'cand-' + randomUUID().slice(0, 12),
    kind,
    defectId: defect?.id || null,
    targetKey,
    status: 'candidate',
    spec,
    verification: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  }
  store.candidates.push(candidate)
  if (defect && !defect.candidateIds.includes(candidate.id)) {
    defect.candidateIds.push(candidate.id)
    defect.updatedAt = candidate.createdAt
    writeJson(root, 'defects.json', store.defects)
  }
  writeJson(root, 'candidates.json', store.candidates)
  return { candidate, duplicate: false }
}

function matchesRule(rule, dirtyFiles) {
  if (!dirtyFiles.length) return false
  if (rule.module === '.') return true
  return dirtyFiles.some(f => f === rule.module || f.startsWith(rule.module + '/'))
}

export function evaluateSelectionRule(root, candidateRule, existingRules, historyCases) {
  if (!Array.isArray(historyCases) || !historyCases.length) {
    return { ok: false, reason: 'missing-samples', detail: '缺少用于重放验证的历史变更样本' }
  }
  for (const target of candidateRule.targets) {
    if (!TEST_FILE_RE.test(target)) {
      return { ok: false, reason: 'invalid-target', detail: '目标文件不符合测试命名规则：' + target }
    }
    try {
      const safe = assertSafeTarget(root, target)
      if (!fs.existsSync(safe.abs)) return { ok: false, reason: 'missing-target', detail: '目标测试文件不存在：' + target }
    } catch (e) {
      return { ok: false, reason: 'invalid-target', detail: e.message }
    }
  }
  const details = []
  for (const sample of historyCases) {
    const dirty = sample.dirtyFiles || []
    const expected = sample.expectedTargets || []
    if (!dirty.length || !expected.length) {
      return { ok: false, reason: 'missing-samples', detail: '历史样本需包含 dirtyFiles 与 expectedTargets' }
    }
    if (!matchesRule(candidateRule,dirty)) {
      // Unrelated history may be satisfied by an older rule, but must not be the only evidence.
      if (!existingRules.some(r=>matchesRule(r,dirty))) return {ok:false,reason:'unrelated-sample'}
    }
    const baseSet = new Set()
    for (const r of existingRules) {
      if (matchesRule(r, dirty)) for (const t of r.targets) baseSet.add(t)
    }
    // The serving path always takes a union. Replay validates that positive history actually matches.
    const nextSet = new Set(baseSet)
    if (matchesRule(candidateRule,dirty)) for (const t of candidateRule.targets) nextSet.add(t)
    const missed = expected.filter(t => !nextSet.has(t))
    if (missed.length) {
      return { ok: false, reason: 'coverage-reduced', detail: '新规则未能选中历史漏跑用例：' + missed.join(', ') }
    }
    details.push({ dirtyFiles: dirty, selected: [...nextSet].sort(), expected,
      matched:matchesRule(candidateRule,dirty) && expected.some(t=>candidateRule.targets.includes(t)) })
  }
  if (!details.some(row=>row.matched)) return {ok:false,reason:'unrelated-sample'}
  return { ok: true, reason: 'verified', casesPassed: details.length, details }
}

export function verifyCandidate(root, candidateId) {
  const store = loadStore(root)
  const candidate = store.candidates.find(c => c.id === candidateId)
  if (!candidate) throw Error('找不到候选资产：' + candidateId)
  if (candidate.status === 'applied') return { candidate, verification:candidate.verification }
  const snapshot = targetSnapshot(root, candidate.spec)
  const start = Date.now()
  const defect = candidate.defectId ? store.defects.find(d => d.id === candidate.defectId) : null
  let verification

  const gate = staticGateCheck(candidate.kind, candidate.spec)
  if (!gate.ok) {
    verification = {
      ok: false,
      reason: gate.reason,
      detail: gate.detail,
      durationMs: Date.now() - start,
      at: nowIso(),
    }
    candidate.status = 'rejected'
  } else if (candidate.kind === 'regression-test') {
    const { file, testName, content, bugCommit, fixedCommit } = candidate.spec
    const bugSha = resolveCommit(root, bugCommit)
    const fixSha = resolveCommit(root, fixedCommit)
    if (snapshot.files[0][1] !== null) {
      verification = {ok:false, reason:'existing-regression-target',detail:'回归测试必须使用独立新文件',at:nowIso()}
      candidate.status = 'rejected'
    } else if (!bugSha || !fixSha || bugSha === fixSha) {
      verification = {
        ok: false,
        reason: 'missing-samples',
        bugFailed: false,
        fixedPassed: false,
        regularDiscovered: false,
        detail: !bugSha || !fixSha ? '缺少可解析的缺陷提交或修复提交' : '缺陷提交与修复提交不能相同',
        durationMs: Date.now() - start,
        at: nowIso(),
      }
      candidate.status = 'candidate'
      if (defect) {
        defect.status = 'unreproducible'
        defect.updatedAt = verification.at
        writeJson(root, 'defects.json', store.defects)
      }
    } else {
      const tmpHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-l5-home-')))
      try {
        const bugRun = runIsolatedGate(root, bugSha, file, content, tmpHome)
        const bugFailed = (bugRun.parsed?.decision === 'block' || bugRun.parsed?.testResult === 'failed' || bugRun.status === 1) &&
          replayCase(bugRun.parsed, 'failing', file, testName)
        const fixRun = runIsolatedGate(root, fixSha, file, content, tmpHome)
        const fixedPassed = fixRun.status === 0 && fixRun.parsed?.decision === 'pass'
        const regularDiscovered = fixedPassed && replayCase(fixRun.parsed, 'passed', file, testName)
        const ok = bugFailed && fixedPassed && regularDiscovered
        const reason = bugRun.reason || fixRun.reason || (ok ? 'verified'
          : !bugFailed ? 'bug-not-reproduced'
          : !fixedPassed ? 'fix-did-not-pass'
          : 'not-discovered-by-regular-entry')
        verification = {
          ok,
          reason,
          caseMatched: ok,
          bugCommit: bugSha,
          fixedCommit: fixSha,
          bugFailed,
          fixedPassed,
          regularDiscovered,
          bugDecision: bugRun.parsed?.decision || null,
          fixDecision: fixRun.parsed?.decision || null,
          bugFailing: bugRun.parsed?.failing || [],
          durationMs: Date.now() - start,
          at: nowIso(),
        }
        candidate.status = ok ? 'verified' : 'rejected'
        if (defect) {
          defect.status = ok ? 'verified' : 'unreproducible'
          defect.updatedAt = verification.at
          writeJson(root, 'defects.json', store.defects)
        }
      } finally {
        safeRmSync(tmpHome)
      }
    }
  } else if (candidate.kind === 'selection-rule') {
    const check = evaluateSelectionRule(root, candidate.spec, store.rules, candidate.spec.historyCases)
    verification = { ...check, durationMs: Date.now() - start, at: nowIso() }
    candidate.status = check.ok ? 'verified' : (check.reason === 'missing-samples' ? 'candidate' : 'rejected')
  } else {
    const { file, symbol, content } = candidate.spec
    const head = resolveCommit(root, 'HEAD')
    if (!head || !content.includes(symbol)) {
      verification = {
        ok: false,
        reason: !head ? 'missing-samples' : 'symbol-missing',
        detail: !head ? '仓库缺少可重放的 HEAD 提交' : '候选内容未定义声明的 symbol：' + symbol,
        durationMs: Date.now() - start,
        at: nowIso(),
      }
      candidate.status = !head ? 'candidate' : 'rejected'
    } else {
      const tmpHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-l5-home-')))
      try {
        const id = file + '#' + symbol
        const run = runIsolatedGate(root, head, file, content, tmpHome, id)
        const evidence = run.parsed?.methodEvidence
        const observed = evidence?.methods?.find(m=>m.id===id)
        const passed = run.status === 0 && run.parsed?.decision === 'pass'
        const ok = Boolean(passed && evidence?.complete && observed?.calls > 0 && observed.callers?.length &&
          candidate.spec.callers.every(c=>observed.callers.includes(c)))
        verification = {
          ok,
          reason: ok ? 'verified' : passed ? 'missing-call-evidence' : 'regression-detected',
          callers: observed?.callers || [], issues: evidence?.issues, reasonDetail:run.parsed?.reason,
          head,
          decision: run.parsed?.decision || null,
          failing: run.parsed?.failing || [],
          durationMs: Date.now() - start,
          at: nowIso(),
        }
        candidate.status = ok ? 'verified' : 'rejected'
      } finally {
        safeRmSync(tmpHome)
      }
    }
  }

  if (verification.ok) {
    verification.proofVersion = 2
    verification.snapshot = snapshot
  }
  candidate.verification = verification
  candidate.updatedAt = verification.at
  writeJson(root, 'candidates.json', store.candidates)
  return { candidate, verification }
}

export function proposeAndVerifyCandidate(root, input = {}) {
  const proposed = proposeCandidate(root, input)
  const verified = verifyCandidate(root, proposed.candidate.id)
  return { ...verified, duplicate: proposed.duplicate }
}

export function applyCandidate(root, _session, candidateId, { capLevel = 0 } = {}) {
  if (capLevel < 5) throw Error('需要 L5 授权才能应用候选资产（请启用自主模式、任务修复、正数预算与保护基线并将 level 设为 5）')
  const store = loadStore(root)
  const candidate = store.candidates.find(c => c.id === candidateId)
  if (!candidate) throw Error('找不到候选资产：' + candidateId)
  if (candidate.status !== 'verified') {
    throw Error('仅允许应用已重放验证通过的候选资产（verified），当前状态为 ' + candidate.status)
  }
  const at = nowIso()
  const proof = candidate.verification
  if (!proof?.ok || proof.proofVersion !== 2 ||
      JSON.stringify(proof.snapshot) !== JSON.stringify(targetSnapshot(root,candidate.spec))) {
    throw Error('验证后的提交或目标文件已变化，请重新验证后再应用')
  }
  let entry, rollbackFile = null
  if (candidate.kind === 'selection-rule') {
    const rule = {
      id: 'rule-' + randomUUID().slice(0, 12),
      candidateId: candidate.id,
      module: candidate.spec.module,
      targets: candidate.spec.targets,
      appliedAt: at,
    }
    const beforeRules = store.rules.slice()
    store.rules.push(rule)
    writeJson(root, 'rules.json', store.rules)
    entry = {
      id: 'aud-' + randomUUID().slice(0, 12),
      at,
      action: 'apply',
      candidateId: candidate.id,
      kind: candidate.kind,
      ruleId: rule.id,
      beforeRules,
      afterRules: store.rules.slice(),
      verification: candidate.verification,
      reverted: false,
    }
  } else {
    const { clean, abs } = assertSafeTarget(root, candidate.spec.file)
    const beforeContent = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null
    if (candidate.kind === 'regression-test' && beforeContent !== null) throw Error('回归测试必须使用独立新文件')
    if (beforeContent === null) {
      fs.mkdirSync(path.dirname(abs), {recursive:true})
      fs.writeFileSync(abs, candidate.spec.content, {flag:'wx',mode:0o644})
    } else {
      if (hash(beforeContent) !== proof.snapshot.files[0][1]) throw Error('目标文件已变化，请重新验证')
      atomicWriteFile(abs, candidate.spec.content, {mode:fs.statSync(abs).mode})
    }
    rollbackFile = { abs, beforeContent }
    entry = {
      id: 'aud-' + randomUUID().slice(0, 12),
      at,
      action: 'apply',
      candidateId: candidate.id,
      kind: candidate.kind,
      file: clean,
      beforeContent,
      beforeHash: beforeContent === null ? null : hash(beforeContent),
      afterHash: hash(candidate.spec.content),
      verification: candidate.verification,
      reverted: false,
    }
  }

  try {
    candidate.status = 'applied'
    candidate.appliedAt = at
    candidate.updatedAt = at
    const defect = candidate.defectId ? store.defects.find(d => d.id === candidate.defectId) : null
    if (defect) {
      defect.status = 'applied'
      defect.updatedAt = at
      writeJson(root, 'defects.json', store.defects)
    }
    store.audit.push(entry)
    writeJson(root, 'candidates.json', store.candidates)
    writeJson(root, 'audit.json', store.audit)
  } catch (err) {
    if (rollbackFile) {
      try {
        if (hash(fs.readFileSync(rollbackFile.abs)) !== entry.afterHash) throw Error('目标已变化，保留现场')
        if (rollbackFile.beforeContent === null) fs.rmSync(rollbackFile.abs, { force: true })
        else atomicWriteFile(rollbackFile.abs, rollbackFile.beforeContent)
      } catch {}
    }
    throw err
  }
  return { candidate, audit: entry }
}

export function revertAsset(root, targetId) {
  const store = loadStore(root)
  const applyEntry = [...store.audit].reverse().find(e =>
    e.action === 'apply' && !e.reverted && (e.id === targetId || e.candidateId === targetId)
  )
  if (!applyEntry) throw Error('找不到可撤销的已应用资产记录：' + targetId)
  const at = nowIso()
  if (applyEntry.kind === 'selection-rule') {
    store.rules = store.rules.filter(r => r.id !== applyEntry.ruleId && r.candidateId !== applyEntry.candidateId)
    writeJson(root, 'rules.json', store.rules)
  } else {
    const { abs } = assertSafeTarget(root, applyEntry.file)
    if (!fs.existsSync(abs) && applyEntry.beforeContent !== null) throw Error('应用后文件已被删除，请手动核对')
    if (fs.existsSync(abs) && applyEntry.afterHash) {
      const currentHash = hash(fs.readFileSync(abs, 'utf8'))
      if (currentHash !== applyEntry.afterHash) {
        throw Error('目标文件在应用后已被修改，为防覆盖请先手动核对：' + applyEntry.file)
      }
    }
    if (applyEntry.beforeContent === null) {
      fs.rmSync(abs, { force: true })
    } else {
      atomicWriteFile(abs, applyEntry.beforeContent)
    }
  }
  applyEntry.reverted = true
  applyEntry.revertedAt = at
  delete applyEntry.beforeContent
  const candidate = store.candidates.find(c => c.id === applyEntry.candidateId)
  if (candidate) {
    candidate.status = 'reverted'
    candidate.updatedAt = at
    writeJson(root, 'candidates.json', store.candidates)
  }
  const defect = candidate?.defectId ? store.defects.find(d => d.id === candidate.defectId) : null
  if (defect && defect.status === 'applied') {
    defect.status = 'verified'
    defect.updatedAt = at
    writeJson(root, 'defects.json', store.defects)
  }
  const revertEntry = {
    id: 'aud-' + randomUUID().slice(0, 12),
    at,
    action: 'revert',
    revertsAuditId: applyEntry.id,
    candidateId: applyEntry.candidateId,
    kind: applyEntry.kind,
    file: applyEntry.file || null,
    ruleId: applyEntry.ruleId || null,
  }
  store.audit.push(revertEntry)
  const activeApplies = store.audit.filter(e => e.action === 'apply' && !e.reverted)
  const archived = store.audit.filter(e => !(e.action === 'apply' && !e.reverted)).slice(-200)
  const keepSet = new Set([...activeApplies, ...archived])
  store.audit = store.audit.filter(e => keepSet.has(e))
  writeJson(root, 'audit.json', store.audit)
  return { reverted: applyEntry, audit: revertEntry, candidate }
}

export function dismissDefect(root, defectId, { reason = '用户标记为误登记' } = {}) {
  const store = loadStore(root)
  const d = store.defects.find(x => x.id === defectId)
  if (!d) throw Error('找不到缺陷记录：' + defectId)
  d.status = 'dismissed'
  d.dismissedAt = nowIso()
  d.dismissReason = String(reason || '误登记').slice(0, 200)
  writeJson(root, 'defects.json', store.defects)
  return { ok: true, defect: d }
}

export function l5Summary(root, candidateId) {
  const store = loadStore(root)
  if (candidateId !== undefined) {
    const candidate = store.candidates.find(c => c.id === candidateId)
    if (!candidate) throw Error('找不到当前项目中的候选资产')
    return { candidate }
  }
  const regressionCandidates = store.candidates.filter(c => c.kind === 'regression-test' && c.verification)
  const captured = regressionCandidates.filter(c => c.verification.caseMatched).length
  const discovered = regressionCandidates.filter(c => c.verification.regularDiscovered && c.verification.caseMatched !== undefined).length
  const durations = store.candidates.map(c => c.verification?.durationMs).filter(Number.isFinite)
  const avgVerifyDurationMs = durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null
  const countStatus = s => store.candidates.filter(c => c.status === s).length
  const activeDefects = store.defects.filter(d => d.status !== 'dismissed')
  return {
    defectsTotal: activeDefects.length,
    duplicateReportsMerged: store.stats.duplicateReportsMerged || 0,
    unreproducibleDefects: activeDefects.filter(d => d.status === 'unreproducible').length,
    candidatesTotal: store.candidates.length,
    verifiedCandidates: countStatus('verified'),
    appliedAssets: countStatus('applied'),
    revertedAssets: countStatus('reverted'),
    rejectedCandidates: countStatus('rejected'),
    activeSelectionRules: store.rules.length,
    replayCaptureRate: regressionCandidates.length ? captured / regressionCandidates.length : null,
    regularDiscoveryRate: regressionCandidates.length ? discovered / regressionCandidates.length : null,
    avgVerifyDurationMs,
    extraSummaryCalls: store.stats.extraSummaryCalls || 0,
    defects: activeDefects,
    candidates: store.candidates.map(c => ({
      id: c.id,
      kind: c.kind,
      defectId: c.defectId,
      status: c.status,
      file: c.spec.file || null,
      testName: c.spec.testName || null,
      module: c.spec.module || null,
      targets: c.spec.targets || null,
      symbol: c.spec.symbol || null,
      verification: c.verification,
      updatedAt: c.updatedAt,
    })),
    rules: store.rules,
    audit: store.audit.slice(-30).map(({ beforeContent, beforeRules, afterRules, ...rest }) => rest),
  }
}
