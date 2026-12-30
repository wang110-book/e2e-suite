import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { parseJsAst } from './code-ast.mjs'
import { isPackageJsonSemanticChange } from './runner-detect.mjs'
import { MANIFEST, NS_TEST_JS, NS_TEST_PY } from './gate-namespace.mjs'

export const REUSABLE_PASSED_BLOCK_REASONS = new Set(['frozen-test', 'assertion-review', 'runner-changed', 'expectation-conflict'])
export const REUSABLE_DETERMINISTIC_UNEVALUATED = new Set([
  'tests-not-discovered',
  'no-tests-executed',
  'missing-test-summary',
  'coverage-reduced',
  'runner-changed',
])

function collectPatternNames(pattern, out) {
  if (!pattern) return
  if (pattern.type === 'Identifier' && pattern.name) out.add(pattern.name)
  else if (pattern.type === 'AssignmentPattern') collectPatternNames(pattern.left, out)
  else if (pattern.type === 'RestElement') collectPatternNames(pattern.argument, out)
  else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties || []) collectPatternNames(prop.type === 'RestElement' ? prop.argument : prop.value, out)
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements || []) collectPatternNames(el, out)
  }
}

function extractPublicExports(file, source) {
  const out = new Set()
  if (!source) return out
  if (/\.py$/i.test(file)) {
    for (const line of source.split(/\r?\n/)) {
      const m = /^(?:async\s+)?(?:def|class)\s+([A-Za-z]\w*)/.exec(line)
      if (m && !m[1].startsWith('_')) out.add(m[1])
    }
    return out
  }
  const isTs = /\.[cm]?tsx?$/i.test(file)
  if (isTs) {
    for (const line of source.split(/\r?\n/)) {
      const m = /^\s*export\s+(?:declare\s+)?(?:interface|type|enum|abstract\s+class)\s+([A-Za-z_$][\w$]*)/.exec(line)
      if (m) out.add(m[1])
    }
  }
  let ast = null
  try { ast = parseJsAst(source, { filename: file }) } catch { ast = null }
  if (ast && Array.isArray(ast.body)) {
    for (const node of ast.body) {
      if (node.type === 'ExportNamedDeclaration') {
        const decl = node.declaration
        if (decl) {
          if (decl.id?.name) out.add(decl.id.name)
          else if (decl.type === 'VariableDeclaration') {
            for (const d of decl.declarations || []) collectPatternNames(d.id, out)
          }
        }
        for (const s of node.specifiers || []) {
          const name = s.exported?.name || s.exported?.value
          if (name) out.add(String(name))
        }
      } else if (node.type === 'ExportDefaultDeclaration') {
        out.add(node.declaration?.id?.name || 'default')
      }
    }
    return out
  }
  for (const line of source.split(/\r?\n/)) {
    const m = /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|abstract\s+class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(line)
    if (m) out.add(m[1])
    const named = /^\s*export\s*\{([^}]+)\}/.exec(line)
    if (named) {
      for (const part of named[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/i).pop()?.trim()
        if (name && /^[A-Za-z_$][\w$]*$/.test(name)) out.add(name)
      }
    }
  }
  return out
}

export function detectDroppedPublicExports(projectRoot, dirtyFiles = [], baseRef = 'HEAD') {
  if (!projectRoot || !Array.isArray(dirtyFiles) || !dirtyFiles.length) return []
  const ref = (typeof baseRef === 'string' && /^[A-Za-z0-9_./~^-]+$/.test(baseRef)) ? baseRef : 'HEAD'
  const codeFiles = dirtyFiles.filter(f =>
    /\.(?:[cm]?js|[cm]?ts|tsx|jsx|py)$/i.test(f) &&
    !NS_TEST_JS.test(f.split('/').pop() || '') &&
    !NS_TEST_PY.test(f.split('/').pop() || '') &&
    !/(^|\/)(?:tests?|spec|__tests__|fixtures|mocks)\//i.test(f)
  )
  if (!codeFiles.length) return []
  const dropped = new Set()
  for (const file of codeFiles) {
    const posix = file.replaceAll('\\', '/')
    let before = ''
    try {
      const res = spawnSync('git', ['--no-optional-locks', 'show', `${ref}:./${posix}`], {
        cwd: projectRoot, encoding: 'utf8', timeout: 8000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
      })
      if (res.status !== 0) continue
      before = res.stdout || ''
    } catch { continue }
    const beforeExports = extractPublicExports(posix, before)
    if (!beforeExports.size) continue
    let after = ''
    try {
      after = fs.readFileSync(path.join(projectRoot, file), 'utf8')
    } catch (e) {
      if (e?.code !== 'ENOENT') continue
    }
    const afterExports = extractPublicExports(posix, after)
    for (const sym of beforeExports) {
      if (!afterExports.has(sym)) dropped.add(sym)
    }
  }
  return [...dropped].sort()
}

export function planSmartMilestone({
  protection,
  cachePlan,
  runner,
  safeSubsetEntry = false,
  entryChanged = false,
  effectiveRisk = null,
  droppedExports = [],
  hasUntrackedNonCodeAsset = false,
  frozenTest = false,
  checkIssue = null,
  dirtyFiles = [],
  isNonTriggerDoc = () => false,
  isTestFile = () => false,
} = {}) {
  if (!protection) return { action: 'full', escalationReason: 'no-protection-baseline' }
  if (!['node-test', 'pytest', 'unittest'].includes(runner) || (runner === 'node-test' && !safeSubsetEntry)) {
    return { action: 'full', escalationReason: 'runner-subset-unsafe' }
  }
  if (!cachePlan?.ready) return { action: 'full', escalationReason: 'file-cache-unavailable' }
  if (cachePlan.configChanged || entryChanged) return { action: 'full', escalationReason: 'config-or-entry-changed' }
  if (effectiveRisk || (Array.isArray(droppedExports) && droppedExports.length > 0) || hasUntrackedNonCodeAsset) {
    return { action: 'full', escalationReason: 'high-risk-or-untracked-asset' }
  }
  if (frozenTest || checkIssue === 'frozen-test') return { action: 'full', escalationReason: 'frozen-test-changed' }
  if (checkIssue && !['no-current-delta', 'docs-only', 'new-test-required', 'additive-tests-only'].includes(checkIssue)) {
    return { action: 'full', escalationReason: 'delivery-check-issue' }
  }
  const allTests = new Set(cachePlan.allTestFiles || [])
  const knownDeps = cachePlan.knownDeps instanceof Set ? cachePlan.knownDeps : new Set(cachePlan.knownDeps || [])
  const hasUntrackedCode = (dirtyFiles || []).some(f =>
    !isNonTriggerDoc(f) && !allTests.has(f) && !isTestFile(f) && !knownDeps.has(f)
  )
  if (hasUntrackedCode) return { action: 'full', escalationReason: 'untracked-code-file' }
  const stale = Array.isArray(cachePlan.staleFiles) ? cachePlan.staleFiles : []
  if (stale.length === 0) return { action: 'reuse', escalationReason: null, targets: [] }
  const total = Array.isArray(cachePlan.allTestFiles) ? cachePlan.allTestFiles.length : 0
  if (total > 0 && stale.length / total >= 0.7) {
    return { action: 'full', escalationReason: 'blast-radius-exceeded' }
  }
  return { action: 'closure', escalationReason: null, targets: stale }
}

export function spawnFailure(r) {
  if (!r.error) return null
  const code = r.error.code || ''
  if (code === 'ENOENT') return { kind: 'tool-missing', message: `命令不存在（${code}）` }
  if (code === 'ETIMEDOUT') return { kind: 'timeout', message: '执行超时' }
  if (code === 'ENOBUFS') return { kind: 'output-overflow', message: '输出超出缓冲上限' }
  return { kind: 'spawn-error', message: `${code || 'unknown'}: ${r.error.message || r.error}` }
}

export function riskReason(files, projectRoot = null, baseRef = 'HEAD') {
  if (files.some(f => {
    const base = path.basename(f)
    if (base === 'package.json') {
      return !projectRoot || isPackageJsonSemanticChange(projectRoot, f, baseRef)
    }
    return MANIFEST.has(base) || /(^|\/)(?:conftest\.py|__init__\.py|[^/]+\.config\.[^/]+)$/.test(f)
  })) return 'shared-config'
  if (files.some(f => /(^|\/)(shared|common|fixtures|harness|helpers|testdata|mocks)\//i.test(f))) return 'shared-code'
  if (files.length > 20) return 'large-change'
  return null
}

export function timeoutIdentity(root, dirty, plan, policy, protection, runtime) {
  if (!runtime || !dirty.length || !plan || process.env.TEST_GATE_GIT_CHECK === '0') return
  try {
    const digest = crypto.createHash('sha256')
    // Only the final digest is persisted. Keep ambient secrets out of the run record.
    digest.update(JSON.stringify([process.execPath, process.version, process.platform, process.arch,
      runtime, plan.runner, plan.test, plan.build,
      policy.values, policy.strict, protection?.id]))
    let remaining = 16 * 1024 * 1024
    for (const f of [...dirty].sort()) {
      const file = path.join(root, f)
      const stat = fs.lstatSync(file, { throwIfNoEntry: false })
      if (!stat) {
        digest.update(JSON.stringify([f, 'deleted']))
        continue
      }
      if (!stat.isFile() || (remaining -= stat.size) < 0) return
      digest.update(JSON.stringify([f,stat.size])).update(fs.readFileSync(file))
    }
    return digest.digest('hex')
  } catch { return undefined }
}

export function buildHumanDecisionPrompt(reason, ctx = {}) {
  const hasFailures = (ctx.failingCount || 0) > 0 || ctx.testResult === 'failed'
  const guidance = '参考模板，请结合当前代码改动背景用大白话灵活调整问题与选项，优先填入宿主原生提问弹窗（ask_question / AskUserQuestion）；无弹窗工具时退回简明文字选项。'
  if (reason === 'frozen-test') {
    if (hasFailures) {
      return {
        flexible: true,
        reason,
        needsFixFirst: true,
        suggestedQuestion: ctx.file ? `受保护测试 ${ctx.file} 有改动且当前仍有失败用例，请先修复或恢复原测试：` : '受保护测试文件有改动且当前存在失败用例，请先修复或恢复原测试：',
        suggestedOptions: ['先恢复原受保护测试并修复失败用例', '暂不改动，先查看失败详情与具体 diff'],
        guidance: '当前仍有失败用例，请优先修复代码或恢复原受保护测试，切勿在红盘状态下建议覆盖保护基线。',
      }
    }
    return {
      flexible: true,
      reason,
      suggestedQuestion: ctx.file ? `受保护测试 ${ctx.file} 有改动，你希望如何处理？` : '受保护测试文件有改动，你希望如何处理？',
      suggestedOptions: ['认可本次测试改动：提交后重建保护基线', '恢复原受保护测试文件，将新增用例拆到独立文件', '先暂不处理，让我核对具体 diff'],
      guidance,
    }
  }
  if (reason === 'assertion-review') {
    if (hasFailures) {
      return {
        flexible: true,
        reason,
        needsFixFirst: true,
        suggestedQuestion: `既有测试断言发生变化${ctx.files?.length ? '（' + ctx.files.slice(0, 3).join('、') + '）' : ''}且当前存在失败用例，请先修复或恢复原断言：`,
        suggestedOptions: ['恢复原有测试断言并修复代码回归', '暂不改动，先核对失败日志与断言 diff'],
        guidance: '当前仍有失败用例，请优先修复回归或恢复原断言，切勿在红盘状态下建议更新基线。',
      }
    }
    return {
      flexible: true,
      reason,
      suggestedQuestion: `既有测试断言发生变化${ctx.files?.length ? '（' + ctx.files.slice(0, 3).join('、') + '）' : ''}，是否符合预期？`,
      suggestedOptions: ['符合新需求预期：保留改动并在确认后更新基线', '非预期变更：恢复原有测试断言', '先让我核对具体断言 diff'],
      guidance,
    }
  }
  if (reason === 'expectation-conflict') {
    return {
      flexible: true,
      reason,
      suggestedQuestion: '当前测试结果与历史已登记的业务样例预期存在冲突，如何处理？',
      suggestedOptions: ['业务需求已更新：确认采用新预期并更新保护基线', '预期冲突属回归：修复代码以符合原业务样例', '先让我核对冲突样例详情'],
      guidance,
    }
  }
  if (reason === 'coverage-reduced') {
    if (hasFailures) {
      return {
        flexible: true,
        reason,
        needsFixFirst: true,
        suggestedQuestion: `受保护用例出现缺失或跳过${ctx.missingCases?.length ? '（共 ' + ctx.missingCases.length + ' 项）' : ''}，且当前仍有失败用例，请先处理失败与缺失：`,
        suggestedOptions: ['先恢复缺失用例并修复失败回归', '暂不改动，先核对失败详情与缺失清单'],
        guidance: '当前仍有失败用例，请优先修复回归或恢复被删/跳过用例，切勿在红盘状态下建议重建基线。',
      }
    }
    return {
      flexible: true,
      reason,
      suggestedQuestion: `受保护用例数量减少或未发现${ctx.missingCases?.length ? '（' + ctx.missingCases.slice(0, 3).join('、') + '）' : ''}，是否属于合法改名/重构？`,
      suggestedOptions: ['合法改名或重构：确认后重置并重建保护基线', '误删或误跳过：恢复缺失的受保护用例', '先让我核对具体 diff 与缺失清单'],
      guidance,
    }
  }
  return {
    flexible: true,
    reason,
    suggestedQuestion: `项目测试入口已从 ${ctx.from || '原入口'} 变为 ${ctx.to || '新入口'}，如何处理保护基线？`,
    suggestedOptions: ['合法切换：按当前测试入口重建保护基线', '误改动：恢复原测试入口配置'],
    guidance,
  }
}
