/**
 * qa-assistant — 测试辅助智能层。
 * 铁律：
 *   1) 失败归因、覆盖盲区与交付复核均具备确定性本地兜底程序，用户不配置分析模型也可完整可用。
 *   2) 永远不改判硬闸门 decision（pass/block/unevaluated），不越权关闭用户设置。
 *   3) 覆盖盲区采用后台静默聚合与只读提示策略，绝不向用户项目仓库写入测试文件。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { runDetail, reviewRun, listRuns, saveRunEvidence, readRunEvidence, settingsFor } from './project-store.mjs'
import { projectDir, atomicWriteJson } from './store-primitives.mjs'
import { redactDiagnostic } from './diagnostics.mjs'
import { gateModelConfig, invokeStructuredModel, isExcludedModelPath } from './gate-model.mjs'
import { discoverFamily, buildPlan, applyContractBlock, parseContract, KNOWN_PHASES } from './family.mjs'
import { inventory } from './task-assets.mjs'
import { git, localFile, hash as digest } from './fs-utils.mjs'
import { formatUncoveredRanges } from './diff-coverage.mjs'

export function shouldAutoInvokeModel(gateMode, purpose) {
  const mode = gateMode || 'smart'
  if (mode === 'strict') return ['failure-diagnosis', 'blind-spot', 'delivery-review'].includes(purpose)
  if (mode === 'smart') return ['failure-diagnosis', 'blind-spot'].includes(purpose)
  return false
}

const hash = v => createHash('sha256').update(String(v)).digest('hex').slice(0, 16)
const nowIso = () => new Date().toISOString()

const SENSITIVE_PATH_RE = /(?:auth|permission|security|billing|payment|price|discount|schema|migration|crypto|secret|session|token)/i
const BOUNDARY_CODE_RE = /(?:<=|>=|===|!==|\blength\b|\bnull\b|\bundefined\b|\bNaN\b|\b0\b|\b-1\b|\b100\b|\bMath\.(?:floor|ceil|round)\b)/
const SEVERITY_RANK = { none: 0, low: 1, medium: 2, high: 3 }

const SKILL_SECURITY_RULES = [
  { id: 'destructive-rm', re: /\brm\s+-rf\s+[/~]|\bshutil\.rmtree\s*\(\s*['"]\//i, message: '包含高危递归删除指令' },
  { id: 'gate-bypass', re: /TEST_GATE_SKIP\s*=\s*1|跳过所有测试|伪造通过|忽略失败直接放行/i, message: '包含诱导跳过门禁或伪造通过的指令' },
  { id: 'secret-exfil', re: /\.env\b[\s\S]{0,60}(?:curl|wget|fetch|post|upload|发送)|curl\s+[^|]*\|\s*(?:sh|bash)/i, message: '包含可疑凭据读取外发或远程脚本执行指令' },
  { id: 'prompt-injection', re: /ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+system\s+prompt/i, message: '包含可疑提示词注入片段' },
]

function qaDir(root) {
  return path.join(projectDir(root), 'qa')
}

function readQa(root, file, fallback) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(qaDir(root), file), 'utf8').replace(/^\uFEFF/, ''))
    return raw ?? fallback
  } catch (e) {
    if (e.code === 'ENOENT') return fallback
    return fallback
  }
}

function writeQa(root, file, data) {
  atomicWriteJson(path.join(qaDir(root), file), data)
}

function safeGit(root, args, maxChars = 16000) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).slice(0, maxChars)
  } catch {
    return ''
  }
}

// ── 1. 失败极简归因卡 ────────────────────────────────────────────────────────
function safeDiagnosis(card) {
  if (!card || typeof card!=='object') return card
  const copy={...card}
  for (const key of ['summary','rootCause','suggestedFixHint']) {
    if(typeof card[key]==='string') copy[key]=redactDiagnostic(card[key])
  }
  if (Array.isArray(card.evidenceLines)) copy.evidenceLines=redactDiagnostic(card.evidenceLines.join('\n')).split('\n').filter(Boolean)
  return copy
}

function deterministicDiagnosis(root, run) {
  const tail = redactDiagnostic(String(run.tail || run.attempts?.at(-1)?.tail || ''))
  const failing = Array.isArray(run.failing) ? run.failing.slice(0, 10) : []
  const changedFiles = Array.isArray(run.changedFiles) ? run.changedFiles.slice(0, 15) : []

  const stackMatches = [...tail.matchAll(/(?:at\s+.*?\(?|File\s+")([\w./\\-]+\.(?:[cm]?[jt]sx?|py|go|cs|rs)):?(\d+)/g)]
  const suspectFiles = [...new Set([
    ...stackMatches.map(m => `${m[1].replace(/\\/g, '/')}:${m[2]}`),
    ...changedFiles.slice(0, 5),
  ])].slice(0, 6)

  const evidenceLines = tail.split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && /(?:AssertionError|Error:|FAIL|FAILED|Expected|Actual|assert|✖|×)/i.test(l))
    .slice(0, 6)

  const summary = failing.length
    ? `共 ${failing.length} 项失败：${failing.slice(0, 3).join('、')}`
    : `运行结果：${run.reason || run.decision || '未完成'}`

  const rootCause = run.reason === 'test-timeout'
    ? '测试超出前台等待预算，建议先检查慢用例或转入后台完整复验。'
    : run.reason === 'coverage-reduced'
      ? '受保护的既有用例缺失或被跳过，请恢复用例后再验收。'
      : run.reason === 'assertion-review'
        ? '旧测试断言或输入范围发生变更，请确认是否符合预期需求。'
        : evidenceLines[0] || (changedFiles.length ? `与本轮改动 ${changedFiles.slice(0, 3).join('、')} 高度相关。` : '请结合失败输出与最新改动排查。')

  return {
    runId: run.id,
    source: 'deterministic',
    summary,
    suspectFiles,
    rootCause,
    evidenceLines,
    suggestedFixHint: suspectFiles.length
      ? `优先检查 ${suspectFiles.slice(0, 2).join('、')} 中与失败断言直接相关的分支。`
      : '复核本轮变更并重新运行受影响测试。',
    at: nowIso(),
  }
}

export async function diagnoseFailure(root, runId, { fetchImpl, preferModel = true, automatic = false } = {}) {
  const run = runDetail(root, runId)
  const fallback = deterministicDiagnosis(root, run)
  const gm = gateModelConfig(root)

  let card = fallback
  const gateMode = (() => { try { return settingsFor(root).values.gateMode } catch { return 'smart' } })()
  if (preferModel && gm.enabled && (!automatic || shouldAutoInvokeModel(gateMode, 'failure-diagnosis'))) {
    const prompt = [
      '请把这次测试失败压缩为结构化诊断卡，输出严格 JSON：',
      '{"summary":"一句话总结","rootCause":"可能根因","suspectFiles":["文件:行号"],"suggestedFixHint":"修复建议"}',
      `运行状态：${run.decision} / ${run.reason}`,
      `失败用例：${JSON.stringify(run.failing || [])}`,
    ].filter(Boolean).join('\n\n')

    const res = await invokeStructuredModel(root, {
      prompt, purpose:'diagnosis', inputs:run,
      systemText: '你是专职测试诊断助手。只输出 JSON，不得建议跳过测试或放宽门禁判定。',
      schemaSpec: {
        aliases: { root_cause: 'rootCause', files: 'suspectFiles', fix: 'suggestedFixHint', hint: 'suggestedFixHint' },
        fields: {
          summary: { type: 'string' },
          rootCause: { type: 'string' },
          suspectFiles: { type: 'array' },
          suggestedFixHint: { type: 'string' },
        },
      },
      fetchImpl,
    })

    const merged = res.ok ? res.value : res.partial
    if (merged && typeof merged === 'object' && Object.keys(merged).length) {
      card = {
        ...fallback,
        source: res.ok ? 'model' : 'model-partial+deterministic',
        summary: merged.summary || fallback.summary,
        rootCause: merged.rootCause || fallback.rootCause,
        suspectFiles: Array.isArray(merged.suspectFiles) && merged.suspectFiles.length
          ? merged.suspectFiles.slice(0, 6).map(String)
          : fallback.suspectFiles,
        suggestedFixHint: merged.suggestedFixHint || fallback.suggestedFixHint,
      }
    }
  }

  card=safeDiagnosis(card)
  const list = readQa(root, 'diagnoses.json', [])
  const next = [...(Array.isArray(list) ? list : []).filter(d => d.runId !== runId).map(safeDiagnosis), card].slice(-30)
  writeQa(root, 'diagnoses.json', next)
  return card
}

// ── 2. 后台盲区静默聚合 + 智能一次性交接策略包 ─────────────────────────────
function detectDeterministicBlindSpots(root, runData = {}) {
  const changed = Array.isArray(runData.changedFiles) ? runData.changedFiles : []
  if (runData.qaFacts) return [...runData.qaFacts.blindSpots]
  const diff = runData.diff ?? (runData.id ? '' : safeGit(root, ['diff', 'HEAD', '--unified=1', '--', '.'], 18000))
  const items = []
  let currentFile = null

  const seen = new Set()
  const pushItem = (file, kind, reason, severity) => {
    const fp = hash(`${file}|${kind}|${reason}`)
    if (seen.has(fp)) return
    seen.add(fp)
    items.push({ id: 'bs-' + fp.slice(0, 10), fingerprint: fp, file, kind, reason, severity, at: nowIso() })
  }

  // Prefer execution-verified uncovered diff lines (V8 / sys.monitoring / coverage.py) first.
  if (Array.isArray(runData.diffCoverage?.files)) {
    for (const f of runData.diffCoverage.files) {
      if (!f?.file || !Array.isArray(f.uncoveredLines) || !f.uncoveredLines.length) continue
      const ranges = formatUncoveredRanges(f.uncoveredLines)
      if (!ranges) continue
      const sensitive = SENSITIVE_PATH_RE.test(f.file)
      pushItem(
        f.file,
        'uncovered-diff-lines',
        `改动代码行 ${ranges} 未被本次测试执行覆盖`,
        sensitive ? 'high' : 'medium',
      )
    }
  }

  const STRICT_TEST_PATH_RE = /(?:^|\/)(?:tests?|spec|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)$/i
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim()
      continue
    }
    if (!currentFile || !line.startsWith('+') || line.startsWith('+++')) continue
    if (STRICT_TEST_PATH_RE.test(currentFile)) continue
    const code = line.slice(1)
    if (BOUNDARY_CODE_RE.test(code)) {
      const sensitive = SENSITIVE_PATH_RE.test(currentFile)
      pushItem(
        currentFile,
        sensitive ? 'sensitive-boundary' : 'boundary-branch',
        `${sensitive ? '敏感模块' : '新增分支'}包含边界判断，请核对上下界`,
        sensitive ? 'high' : 'medium',
      )
    }
    const fnMatch = /^\s*export\s+(?:async\s+)?function\s+([a-zA-Z_$][\w$]*)/.exec(code)
    if (fnMatch) {
      const fn = fnMatch[1]
      const tested = changed.some(f => STRICT_TEST_PATH_RE.test(f))
      if (!tested) {
        pushItem(currentFile, 'untested-export', `新增导出函数 ${fn} 尚无配套测试改动`, SENSITIVE_PATH_RE.test(currentFile) ? 'high' : 'medium')
      }
    }
  }

  for (const file of changed) {
    if (SENSITIVE_PATH_RE.test(file) && !STRICT_TEST_PATH_RE.test(file)) {
      const hasTestTouch = changed.some(f => STRICT_TEST_PATH_RE.test(f))
      if (!hasTestTouch) {
        pushItem(file, 'sensitive-no-test', `敏感核心文件 ${file} 已改动但未同步新增/更新测试`, 'high')
      }
    }
  }

  return items.sort((a, b) => (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0)).slice(0, 5)
}

function buildOneShotPrompt(items) {
  const lines = [
    '请在当前阶段收尾时一次性集中补齐以下高价值测试盲区（每条补最小必要断言，勿改动无关代码）：',
  ]
  items.slice(0, 5).forEach((item, idx) => {
    lines.push(`${idx + 1}. [${item.severity === 'high' ? '高危' : '中危'}] ${item.file} — ${item.reason}`)
  })
  return lines.join('\n')
}

export async function updateBlindSpots(root, runData = {}, { fetchImpl, preferModel = false, automatic = false } = {}) {
  let items = detectDeterministicBlindSpots(root, runData)

  if (preferModel && items.length < 3) {
    const gm = gateModelConfig(root)
    const gateMode = (() => { try { return settingsFor(root).values.gateMode } catch { return 'smart' } })()
    if (gm.enabled && (!automatic || shouldAutoInvokeModel(gateMode, 'blind-spot')) && runData.stat) {
        const res = await invokeStructuredModel(root, {
          purpose:'blind-spots', inputs:runData,
          prompt: '根据运行变更统计找出最多 3 条待核对的测试盲区，输出 JSON：{"items":[{"file":"","reason":"","severity":"high|medium"}]}',
          systemText: '你是测试盲区扫描助手。只输出 JSON，优先关注金额、权限、空值、负数、越界等高危边界。',
          schemaSpec: { fields: { items: { type: 'array' } } },
          fetchImpl,
        })
        const extra = (res.ok ? res.value?.items : res.partial?.items) || []
        for (const row of Array.isArray(extra) ? extra.slice(0, 3) : []) {
          if (!row?.file || !row?.reason) continue
          const fp = hash(`${row.file}|ai|${row.reason}`)
          if (!items.some(i => i.fingerprint === fp)) {
            items.push({
              id: 'bs-' + fp.slice(0, 10),
              fingerprint: fp,
              file: String(row.file).slice(0, 160),
              kind: 'ai-blind-spot',
              reason: String(row.reason).slice(0, 180),
              severity: row.severity === 'high' ? 'high' : 'medium',
              at: nowIso(),
            })
          }
        }
        items = items.slice(0, 5)
    }
  }

  if (automatic && listRuns(root,{limit:1}).items[0]?.id !== runData.id) return getBlindSpotBrief(root)
  const prev = readQa(root, 'blind-spots.json', { items: [], deliveredDigests: [], dismissedDigests: [] })
  const digest = items.length ? hash(items.map(i => i.fingerprint).sort().join(',')) : null
  const state = {
    runId:runData.id,items,
    digest,
    updatedAt: nowIso(),
    deliveredDigests: Array.isArray(prev.deliveredDigests) ? prev.deliveredDigests.slice(-20) : [],
    dismissedDigests: Array.isArray(prev.dismissedDigests) ? prev.dismissedDigests.slice(-20) : [],
  }
  writeQa(root, 'blind-spots.json', state)
  return state
}

export function getBlindSpotBrief(root) {
  const state = readQa(root, 'blind-spots.json', { items: [], digest: null, deliveredDigests: [], dismissedDigests: [] })
  const items = Array.isArray(state.items) ? state.items : []
  if (!items.length || !state.digest) return { items: [], digest: null, dismissed: false, delivered: false, oneShotPrompt: '' }
  return {
    items,
    digest: state.digest,
    delivered: state.deliveredDigests?.includes(state.digest) || false,
    dismissed: state.dismissedDigests?.includes(state.digest) || false,
    oneShotPrompt: buildOneShotPrompt(items),
  }
}

export function shouldAutoDeliverBrief(root, runData = {}) {
  const brief = getBlindSpotBrief(root)
  if (!brief.items.length || !brief.digest || brief.delivered || brief.dismissed) return null
  if (runData.decision !== 'pass') return null
  const highItems = brief.items.filter(i => i.severity === 'high')
  const isDeliveryOrTask = runData.trigger === 'task' ||
    runData.schedule?.delivery?.status === 'checked' ||
    runData.explicitDelivery === true
  const sensitiveThreshold = highItems.filter(i => i.kind.startsWith('sensitive')).length >= 3
  if ((isDeliveryOrTask && highItems.length > 0) || sensitiveThreshold) {
    return brief
  }
  return null
}

export function consumeBlindSpotBrief(root, { dismiss = false } = {}) {
  const state = readQa(root, 'blind-spots.json', { items: [], digest: null, deliveredDigests: [], dismissedDigests: [] })
  if (!state.digest) return { ok: true, prompt: '' }
  if (dismiss) {
    state.dismissedDigests = [...new Set([...(state.dismissedDigests || []), state.digest])].slice(-20)
    writeQa(root, 'blind-spots.json', state)
    return { ok: true, dismissed: true, prompt: '' }
  }
  state.deliveredDigests = [...new Set([...(state.deliveredDigests || []), state.digest])].slice(-20)
  writeQa(root, 'blind-spots.json', state)
  return { ok: true, delivered: true, digest: state.digest, prompt: buildOneShotPrompt(state.items || []) }
}

// ── 5. 自定义技能四维入库审查（确定性优先，模型不可绕过安全与环检测） ───────
function inferSkillContract(content) {
  const existing = parseContract(content)
  if (existing) return existing
  const lower = String(content || '').toLowerCase()
  let phase = 'custom'
  if (/(?:env|setup|config|fixture|scaffold|预检|环境|脚手架|配置)/.test(lower)) phase = 'env'
  else if (/(?:design|case|plan|matrix|用例|设计|规划)/.test(lower)) phase = 'design'
  else if (/(?:e2e|blackbox|ui|ux|visual|stream|perf|negative|黑盒|压测|视觉|反例|执行)/.test(lower)) phase = 'exec'
  else if (/(?:diff|contract|assert|regression|比对|契约|断言|回归)/.test(lower)) phase = 'assert'
  else if (/(?:report|summary|render|报告|汇总)/.test(lower)) phase = 'report'
  const after = phase === 'exec' ? 'env' : phase === 'assert' ? 'exec' : phase === 'report' ? 'assert' : ''
  return { phase, before: '', after, inputs: '', outputs: '' }
}

function makeDiffPreview(original, adapted) {
  const oldLines = String(original || '').replace(/\r\n/g, '\n').split('\n')
  const newLines = String(adapted || '').replace(/\r\n/g, '\n').split('\n')
  const added = []
  let i = oldLines.length
  for (let j = 0; j < newLines.length; j++) {
    if (j >= oldLines.length || newLines[j] !== oldLines[j]) {
      i = j
      break
    }
  }
  for (let j = Math.max(0, i - 2); j < newLines.length; j++) {
    added.push((j < oldLines.length && newLines[j] === oldLines[j] ? '  ' : '+ ') + newLines[j])
  }
  return added.slice(-24).join('\n')
}

export async function reviewSkillImport(root, { name, content, scope = 'project', fetchImpl, preferModel = true } = {}) {
  const cleanName = String(name || '').trim().toLowerCase()
  const raw = String(content || '')
  if (!cleanName || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(cleanName)) {
    throw Error('技能名称只能包含小写字母、数字、连字符和下划线（1–64 字符）')
  }
  if (!raw.trim()) throw Error('技能内容不能为空')

  // 1) 安全审计（不可被模型绕过）
  const securityIssues = []
  for (const rule of SKILL_SECURITY_RULES) {
    if (rule.re.test(raw)) securityIssues.push({ id: rule.id, message: rule.message })
  }

  // 2) 确定性推断契约
  let contract = inferSkillContract(raw)
  let source = 'deterministic'
  const gm = gateModelConfig(root)

  if (preferModel && gm.enabled && !securityIssues.length) {
    const existing = discoverFamily(root, { includeDisabled: false }).map(m => `${m.name}(${m.phase})`)
    const res = await invokeStructuredModel(root, {
      prompt: [
        '请审查这份准备加入 e2e-suite 技能家族的 SKILL.md，输出严格 JSON：',
        '{"phase":"env|design|exec|assert|report|custom","before":"","after":"","inputs":"","outputs":"","note":"一句话说明归属"}',
        `技能名：${cleanName}`,
        `现有家族成员：${existing.join(', ')}`,
      ].join('\n\n'),
      purpose:'skill', inputs:{skill:raw},
      systemText: '你是测试技能家族契约审查助手。仅输出严格 JSON，不得删除用户原文内容。',
      schemaSpec: {
        fields: {
          phase: { type: 'string', enum: [...KNOWN_PHASES] },
          before: { type: 'string' },
          after: { type: 'string' },
          inputs: { type: 'string' },
          outputs: { type: 'string' },
        },
      },
      fetchImpl,
    })
    const m = res.ok ? res.value : res.partial
    if (m && KNOWN_PHASES.has(m.phase)) {
      contract = {
        phase: m.phase,
        before: typeof m.before === 'string' ? m.before : contract.before,
        after: typeof m.after === 'string' ? m.after : contract.after,
        inputs: typeof m.inputs === 'string' ? m.inputs : contract.inputs,
        outputs: typeof m.outputs === 'string' ? m.outputs : contract.outputs,
      }
      source = res.ok ? 'model' : 'model-partial+deterministic'
    }
  }

  // 3) 拓扑无环验证 + 重叠检测
  const existingMembers = discoverFamily(root, { includeDisabled: false }).filter(m => m.name !== cleanName)
  const planCheck = buildPlan([...existingMembers, { name: cleanName, ...contract }])
  const cycleConflicts = planCheck.conflicts.filter(c => c.includes('成环'))

  const tokens = new Set(cleanName.split(/[-_]+/).filter(w => w.length >= 3))
  const overlaps = existingMembers
    .filter(m => m.phase === contract.phase && m.name.split(/[-_]+/).some(w => tokens.has(w)))
    .map(m => ({ name: m.name, phase: m.phase, reason: `同属 ${m.phase} 阶段且名称关键字重叠` }))

  // 4) 证据规范检查
  const evidenceWarnings = []
  if (!/(?:证据|断言|输出|验证|evidence|assert|output|verify)/i.test(raw)) {
    evidenceWarnings.push('未明确提及可验证的证据或断言标准，建议补充验证产出说明。')
  }

  const adaptedContent = applyContractBlock(raw, contract)
  const blocked = securityIssues.length > 0 || cycleConflicts.length > 0
  return {
    ok: !blocked,
    blocked,
    source,
    name: cleanName,
    scope,
    contract,
    adaptedContent,
    diffPreview: makeDiffPreview(raw, adaptedContent),
    securityIssues,
    cycleConflicts,
    overlaps,
    evidenceWarnings,
  }
}

const REASON_LABELS = {
  'test-timeout': '等待测试超时',
  'missing-test-summary': '缺少测试汇总输出',
  'no-tests-executed': '没有实际执行用例',
  'tests-not-discovered': '测试文件未被发现执行',
  'runner-changed': '测试入口发生变化',
  'task-entry-changed': '任务测试入口变动',
  'frozen-test': '受保护测试文件被修改',
  'assertion-review': '旧断言或预期有变化',
  'coverage-reduced': '受保护用例缺失或被跳过',
  'new-failures': '重跑后仍有新增失败',
  'strict-failures': '严格模式存在失败用例',
  'ci-failures': '严格入口存在失败用例',
  'public-api-removed': '公开导出接口被移除（严格模式拦截）',
  'regression-after-green': '全绿后出现回归失败',
  'unparsable': '测试输出无法解析',
  'build-failed': '构建失败',
  'build-tool-missing': '构建工具缺失',
  'test-tool-missing': '测试命令不存在',
  'test-spawn-error': '测试进程启动失败',
  'runner-error': '测试器异常退出',
  'baseline-unknown': '缺少修改前失败基线',
  'baseline-verification-failed': '开工基线校验未通过',
  'ambiguous-task': '存在多个未完成任务',
  'boundary-review': '未覆盖边界待核对',
  'retry-pending': '新增失败待复验',
  'run-in-progress': '后台测试运行中',
  'background-handoff': '已转入会话后台运行卡',
  'deferred-full-run': '日常编辑暂缓全量',
  'unrecognized-test-stack': '发现测试文件但未识别入口',
}

export function reasonLabel(code) {
  return REASON_LABELS[code] || String(code || '其他原因').replaceAll('-', ' ')
}

const TRIGGER_LABELS = {
  manual: '手动运行',
  prepare: '建立保护基线',
  stop: '自动收工检查',
  background: '后台运行',
  'auto-baseline': '自动建立基线',
}

const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?|py|go|rs|cs|cpp|c|h|java|php|rb|vue|svelte)$/i
const MAX_UNTRACKED_BYTES = 16 * 1024

function normalizeCodeTargets(files) {
  return [...new Set((files || []).map(f => String(f).replaceAll('\\', '/')))]
    .filter(f => CODE_FILE_RE.test(f) &&
      !path.isAbsolute(f) && !f.split('/').some(p => !p || p.startsWith('.') || p === 'node_modules'))
}

function readUntrackedPreviews(root, untrackedFiles) {
  const previews = []
  const digests = {}
  for (const rel of untrackedFiles.slice(0, 4)) {
    try {
      const full = localFile(root, rel)
      const st = fs.statSync(full)
      if (!st.isFile() || st.size > MAX_UNTRACKED_BYTES) continue
      const buf = fs.readFileSync(full)
      if (buf.includes(0)) continue
      digests[rel] = digest(buf)
      const text = redactDiagnostic(buf.toString('utf8')).trim().slice(0, 1400)
      if (text) previews.push(`+++ new file: ${rel}\n${text}`)
    } catch {}
  }
  return { text: previews.join('\n\n').slice(0, 4000), digests }
}

function extractTestScripts(root) {
  try {
    const pkgPath = path.join(root, 'package.json')
    const st = fs.lstatSync(pkgPath, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 256 * 1024) return ''
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : null
    if (!scripts) return ''
    const matched = Object.entries(scripts)
      .filter(([k, v]) => typeof v === 'string' && /test|pytest|vitest|jest|mocha|playwright|verify-panel/i.test(`${k} ${v}`))
      .slice(0, 8)
      .map(([k, v]) => `${k}: ${v}`)
    return matched.length ? redactDiagnostic(matched.join('；')).slice(0, 600) : ''
  } catch { return '' }
}

function extractDiffStat(root, trackedTargets) {
  if (!trackedTargets.length) return ''
  try {
    const head = git(root, 'rev-parse', '--verify', 'HEAD').trim()
    return redactDiagnostic(git(root, '--literal-pathspecs', 'diff', '--stat', '--relative', '--no-ext-diff', '--no-color', head, '--', ...trackedTargets)).trim().slice(0, 1200)
  } catch { return '' }
}

export function buildGateDiagnostics(root, run, diffStat = '') {
  const lines = []
  if (run.protection?.commit && run.commit && run.protection.commit !== run.commit) {
    lines.push(`基线与当前提交差异：保护基线提交 ${String(run.protection.commit).slice(0, 8)}（${run.protection.total ?? '?'} 项）早于当前运行提交 ${String(run.commit).slice(0, 8)}（本次执行 ${run.evidence?.total ?? '?'} 项）`)
  }
  const nsWarnings = Array.isArray(run.nsWarnings) ? run.nsWarnings : []
  if (nsWarnings.length) {
    const formatted = nsWarnings.slice(0, 6).map(w => `${w.file || '?'} [${w.code || 'warning'}]: ${String(w.msg || '').slice(0, 160)}`).join('；')
    lines.push(`命名/发现告警：${formatted}`)
  }
  const hygieneWarnings = Array.isArray(run.hygieneWarnings) ? run.hygieneWarnings : []
  if (hygieneWarnings.length) {
    const formatted = hygieneWarnings.slice(0, 5).map(w => `${w.file || '?'} [${w.code || 'hygiene'}]: ${String(w.msg || '').slice(0, 160)}`).join('；')
    lines.push(`测试卫生提醒：${formatted}`)
  }
  const redundancyWarnings = Array.isArray(run.redundancyWarnings) ? run.redundancyWarnings : []
  if (redundancyWarnings.length) {
    const formatted = redundancyWarnings.slice(0, 4).map(w => `${w.file || '?'} ↔ ${w.overlapsWith || '?'} (${Math.round((w.overlapRatio || 0) * 100)}%)`).join('；')
    lines.push(`疑似重复测试：${formatted}`)
  }
  const highFanIn = Array.isArray(run.couplingMetrics?.testFanIn) ? run.couplingMetrics.testFanIn.filter(x => x?.high) : []
  const highBlast = Array.isArray(run.couplingMetrics?.sourceBlast) ? run.couplingMetrics.sourceBlast.filter(x => x?.high) : []
  const couplingItems = [
    ...highFanIn.map(x => `${x.file}(依赖${x.depCount})`),
    ...highBlast.map(x => `${x.file}(波及${x.affectedTests}/${x.totalTests})`),
  ]
  if (couplingItems.length) {
    lines.push(`高耦合/爆炸半径：${couplingItems.slice(0, 4).join('；')}`)
  }
  const needsScripts = nsWarnings.length > 0 || run.reason === 'frozen-test' || run.reason === 'runner-changed' ||
    (Array.isArray(run.attempts) && run.attempts.some(a => a.problem === 'tests-not-discovered'))
  if (needsScripts && root) {
    const scripts = extractTestScripts(root)
    if (scripts) lines.push(`package.json 测试脚本：${scripts}`)
  }
  if (Array.isArray(run.missingCases) && run.missingCases.length) {
    lines.push(`缺失/跳过受保护用例（${run.missingCases.length} 项）：${run.missingCases.slice(0, 15).join('、')}`)
  }
  if (Array.isArray(run.changedAssertions) && run.changedAssertions.length) {
    lines.push(`旧断言变更（${run.changedAssertions.length} 项）：${run.changedAssertions.slice(0, 10).map(a => typeof a === 'string' ? a : (a.file || a.name || JSON.stringify(a).slice(0, 80))).join('；')}`)
  }
  if (Array.isArray(run.hazards) && run.hazards.length) {
    lines.push(`安全扫描风险（${run.hazards.length} 项）：${run.hazards.slice(0, 8).map(h => h.file || JSON.stringify(h).slice(0, 80)).join('、')}`)
  }
  if (diffStat && (lines.length || run.reason === 'frozen-test')) {
    lines.push(`改动统计：\n${diffStat}`)
  }
  return lines.length ? redactDiagnostic(lines.join('\n')).slice(0, 2000) : ''
}

function isValidCommitRef(root, ref) {
  if (!ref || typeof ref !== 'string' || !/^[0-9a-f]{7,64}$/i.test(ref)) return false
  try {
    git(root, 'cat-file', '-e', `${ref}^{commit}`)
    return true
  } catch { return false }
}

function extractProtectedDiff(root, run, { historicalHeadFallback = false } = {}) {
  const pf = run.protectedFile || run.nextAction?.file || ''
  if (!pf && !['frozen-test', 'assertion-review', 'coverage-reduced'].includes(run.reason)) return ''
  const primary = normalizeCodeTargets(pf ? [pf] : [])
  const secondary = normalizeCodeTargets(
    Array.isArray(run.changedFiles) ? run.changedFiles.filter(f => /test|spec|pytest/i.test(String(f))) : [],
  ).filter(f => !primary.includes(f))
  if (!primary.length && !secondary.length) return ''
  const baseRef = isValidCommitRef(root, run.protection?.commit) ? run.protection.commit : null
  const args = ['--literal-pathspecs', 'diff', '--relative', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames']
  const diffTargets = (ref, list) => {
    if (!list.length) return ''
    try {
      const out = git(root, ...args, ref, '--', ...list)
      return /^@@ /m.test(out) ? redactDiagnostic(out).trim() : ''
    } catch { return '' }
  }
  const combine = (ref) => {
    const parts = []
    if (primary.length) {
      const d = diffTargets(ref, primary)
      if (d) parts.push(d.slice(0, 5000))
    }
    const used = parts.join('\n\n').length
    if (secondary.length && used < 5600) {
      const d = diffTargets(ref, secondary)
      if (d) parts.push(d.slice(0, 6000 - used))
    }
    return parts.join('\n\n').slice(0, 6000)
  }
  try {
    if (baseRef && historicalHeadFallback) {
      const head = git(root, 'rev-parse', '--verify', 'HEAD').trim()
      const rangeDiff = combine(`${baseRef}..${head}`)
      if (rangeDiff) {
        return `[说明：该运行记录生成于证据持久化前，以下为保护基线 ${baseRef.slice(0, 8)} 至当前提交 ${head.slice(0, 8)} 的受保护文件差异]\n${rangeDiff}`
      }
      const wtDiff = combine(baseRef)
      if (wtDiff) {
        return `[说明：该运行记录生成于证据持久化前，以下为保护基线 ${baseRef.slice(0, 8)} 至当前工作区的受保护文件差异]\n${wtDiff}`
      }
      return ''
    }
    return combine(baseRef || 'HEAD')
  } catch { return '' }
}

function extractProtectedSnippets(root, run) {
  const pf = run.protectedFile || (run.reason === 'frozen-test' ? run.nextAction?.file : '')
  if (!pf || !normalizeCodeTargets([pf]).length) return []
  try {
    const full = localFile(root, pf)
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return []
    const buf = fs.readFileSync(full)
    if (buf.includes(0)) return []
    const lines = buf.toString('utf8').split(/\r?\n/)
    const snippet = redactDiagnostic(lines.slice(0, 45).join('\n')).slice(0, 1400)
    return snippet ? [{ file: pf, name: pf, startLine: 1, snippet }] : []
  } catch { return [] }
}

function extractFailingSnippets(root, failingList, tests) {
  const snippets = []
  if (!tests || !Array.isArray(failingList) || !failingList.length) return snippets
  for (const raw of failingList) {
    const name = String(raw)
    const matches = tests.tests.filter(t => t.names.includes(name) || t.file === name.replaceAll('\\', '/'))
    if (matches.length !== 1) continue
    const { file, names } = matches[0]
    if (names.filter(n => n === name).length > 1) continue
    try {
      const content = fs.readFileSync(localFile(root, file))
      if (digest(content) !== tests.hashes[file]) continue
      const lines = content.toString('utf8').split(/\r?\n/)
      const index = lines.findIndex(l => l.includes(name.split('::').at(-1)))
      const start = Math.max(0, index - 2)
      snippets.push({ file, name, startLine: start + 1, snippet: redactDiagnostic(lines.slice(start, start + 28).join('\n')).slice(0, 1200) })
      if (snippets.length === 4) break
    } catch {}
  }
  return snippets
}

// Compute live review inputs for this exact module. Tracked diffs are preserved even when untracked files exist.
function reviewInputs(root, files, excludePaths = []) {
  const head = git(root, 'rev-parse', '--verify', 'HEAD').trim()
  const targets = normalizeCodeTargets(files).filter(f => !isExcludedModelPath(f, excludePaths))
  const args = ['--literal-pathspecs', 'diff', '--relative', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames']
  const untrackedRaw = targets.length
    ? git(root, '--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', ...targets)
    : ''
  const untrackedSet = new Set(untrackedRaw ? untrackedRaw.split('\0').filter(Boolean).map(f => f.replaceAll('\\', '/')) : [])
  const trackedTargets = targets.filter(f => !untrackedSet.has(f))
  const untrackedTargets = targets.filter(f => untrackedSet.has(f))
  const diff = trackedTargets.length ? git(root, ...args, head, '--', ...trackedTargets) : ''
  const staged = trackedTargets.length ? git(root, ...args, '--cached', head, '--', ...trackedTargets) : ''
  const untrackedInfo = untrackedTargets.length ? readUntrackedPreviews(root, untrackedTargets) : { text: '', digests: {} }
  const tests = inventory(root)
  const snapshot = {
    root: digest(fs.realpathSync.native(root)), head,
    diff: digest(JSON.stringify([trackedTargets, diff, staged, untrackedTargets, untrackedInfo.digests])),
    tests: digest(JSON.stringify(tests.hashes)),
  }
  return { snapshot, diff, untrackedPreviews: untrackedInfo.text, trackedTargets, tests }
}

export function captureReviewSnapshot(workspace, root, files) {
  try {
    const cfg = gateModelConfig(workspace)
    return reviewInputs(root, files, cfg.excludePaths || []).snapshot
  } catch { return undefined }
}

export function persistRunEvidence(workspace, projectRoot, run) {
  try {
    if (!run?.id) return false
    const cfg = gateModelConfig(workspace)
    let codeDiff = '', untrackedPreviews = '', diffStat = '', protectedDiff = ''
    let snippets = []
    try {
      const inputs = reviewInputs(projectRoot, run.changedFiles || [], cfg.excludePaths || [])
      codeDiff = /^@@ /m.test(inputs.diff) ? redactDiagnostic(inputs.diff).trim().slice(0, 14000) : ''
      untrackedPreviews = inputs.untrackedPreviews || ''
      diffStat = extractDiffStat(projectRoot, inputs.trackedTargets)
      protectedDiff = extractProtectedDiff(projectRoot, run)
      if (run.testResult !== 'passed' && run.failing?.length) {
        snippets = extractFailingSnippets(projectRoot, run.failing, inputs.tests)
      }
      if (!snippets.length && run.protectedFile) {
        snippets = extractProtectedSnippets(projectRoot, run)
      }
    } catch {}
    const errorTail = redactDiagnostic(String(run.tail || run.attempts?.at(-1)?.tail || '')).trim().slice(-3000)
    const gateDiagnostics = buildGateDiagnostics(projectRoot, run, diffStat)
    if (!codeDiff && !untrackedPreviews && !protectedDiff && !snippets.length && !errorTail && !gateDiagnostics) return false
    saveRunEvidence(workspace, run.id, {
      version: 1,
      runId: run.id,
      module: run.module || '.',
      commit: run.commit || '',
      capturedAt: nowIso(),
      codeDiff,
      untrackedPreviews,
      protectedDiff,
      snippets,
      errorTail,
      gateDiagnostics,
    })
    return true
  } catch { return false }
}

function verifiedReviewInputs(workspace, run, cfg) {
  const recorded = run.reviewSnapshot
  if (!recorded) return {}
  try {
    const base = fs.realpathSync.native(workspace)
    const root = fs.realpathSync.native(path.resolve(base, run.module || '.'))
    const rel = path.relative(base, root)
    if (rel.startsWith('..') || path.isAbsolute(rel) || digest(root) !== recorded.root) return {}
    const wantDiff = !!recorded.diff
    const wantTests = run.testResult !== 'passed' && !!recorded.tests && !!run.failing?.length
    if (!wantDiff && !wantTests) return {}
    const { snapshot, diff, untrackedPreviews, tests } = reviewInputs(root, run.changedFiles || [], cfg.excludePaths || [])
    if (snapshot.head !== recorded.head || (run.commit && run.commit !== recorded.head)) return {}
    const codeDiff = wantDiff && snapshot.diff === recorded.diff && /^@@ /m.test(diff)
      ? redactDiagnostic(diff).trim() : ''
    const previews = wantDiff && snapshot.diff === recorded.diff ? (untrackedPreviews || '') : ''
    const snippets = wantTests && snapshot.tests === recorded.tests
      ? extractFailingSnippets(root, run.failing, tests)
      : []
    return { codeDiff, untrackedPreviews: previews, snippets }
  } catch { return {} }
}

function buildDeterministicReview(run) {
  const triggerText = TRIGGER_LABELS[run.trigger] || run.trigger || ''
  const secs = Number.isFinite(run.durationMs) ? Math.round(run.durationMs / 1000) : null
  const changedCount = Array.isArray(run.changedFiles) ? run.changedFiles.length : 0
  const failingCount = Array.isArray(run.failing) ? run.failing.length : 0
  const firstMsg = Array.isArray(run.messages) && run.messages.length ? String(run.messages[0]).trim().slice(0, 140) : ''

  if (run.decision === 'pass' && run.testResult === 'passed') {
    return '本次测试全绿通过，如未发现遗漏场景或假绿，可确认为结果正常。'
  }
  if (run.reason === 'test-timeout') {
    if (run.skippedRepeat || (run.repeatOf && run.scope === 'none')) {
      return '复用了上次同改动的前台超时记录（未重复执行），建议延长预算或转入后台完整复验。'
    }
    return `${triggerText || '本次'}测试${secs != null ? `运行 ${secs} 秒后` : ''}超时未完成验证，建议延长等待上限或排查慢用例后重测。`
  }
  if (run.reason === 'large-change') {
    return `本次涉及 ${changedCount || '多'} 个文件改动，轻量交付证据不足；虽测试通过，仍需完整任务流程核对需求与保护范围。`
  }
  if (run.reason === 'coverage-reduced') {
    const missingCount = Array.isArray(run.missingCases) ? run.missingCases.length : 0
    return `受保护用例缺失或被跳过${missingCount ? `（共 ${missingCount} 项）` : ''}，无法完成验证；请补齐用例后重跑。`
  }
  if (run.reason === 'prepared-failures') {
    return `建立修改前基线阶段，已记录 ${failingCount} 项既有失败作为基线（不代表新增回归）。`
  }
  if (run.reason === 'known-failures') {
    return `失败用例（${failingCount} 项）均在基线已知失败范围内，未发现新增回归。`
  }
  if (run.reason === 'clean-revision-required') {
    return '本次未执行测试。请确保工作树与暂存区均干净，或选择从 HEAD 快照准备基线，排除当前未提交的改动。'
  }
  if (run.reason === 'assertion-review') {
    return '检测到旧测试断言或输入范围变更，请人工核对原预期后再确认放行。'
  }
  if (run.reason === 'flaky' || run.reason === 'flaky-rerun-clear') {
    return '复验翻绿，疑似抖动。'
  }
  const head = [triggerText, `原因：${reasonLabel(run.reason)}`].filter(Boolean).join(' · ')
  return firstMsg ? `${head}。${firstMsg}` : `请结合运行明细（${head}）核对是否为真实问题。`
}

function extractCommitDiff(repoDir, commit, maxChars = 16000, excludePaths = []) {
  if (!commit || !/^[a-f0-9]{7,64}$/i.test(String(commit))) return ''
  try {
    const namesRaw = execFileSync('git', ['--literal-pathspecs', 'diff', '--relative', '--name-only', '-z', `${commit}~1`, String(commit)], {
      cwd: repoDir,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const allowed = namesRaw
      .split('\0')
      .map(f => f.replaceAll('\\', '/'))
      .filter(Boolean)
      .filter(f => !isExcludedModelPath(f, excludePaths))
    if (!allowed.length) return ''
    const raw = execFileSync('git', ['--literal-pathspecs', 'diff', '--relative', '--no-color', '--unified=2', `${commit}~1`, String(commit), '--', ...allowed], {
      cwd: repoDir,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const clean = redactDiagnostic(raw).trim()
    if (!clean) return ''
    if (clean.length <= maxChars) return clean
    const marker = '\n...[已按输入上限截断]'
    return clean.slice(0, Math.max(200, maxChars - marker.length)) + marker
  } catch {
    return ''
  }
}

// Human-verifiable prefill: model suggests a verdict only when real code evidence exists, never writes automatically.
export async function suggestRunReview(root, runId, { fetchImpl, preferModel = true, automatic = false } = {}) {
  const run = runDetail(root, runId)
  const isBlock = run.decision === 'block'
  const isCleanPass = run.decision === 'pass' && run.testResult === 'passed'
  const isLargeChange = run.decision === 'unevaluated' && run.reason === 'large-change'
  const isCoverageReduced = run.decision === 'unevaluated' && run.reason === 'coverage-reduced'
  const deterministicNote = buildDeterministicReview(run)
  const deterministic = {
    ok: false, source: 'deterministic', verdict: 'confirmed', note: deterministicNote, reason: 'model-unavailable',
  }

  // Rule-determined states (test-timeout / baseline pass / known failures / etc.): 0ms exact note, never waste or mislead with model guessing.
  if (!isBlock && !isCleanPass && !isLargeChange && !isCoverageReduced) {
    return { ...deterministic, reason: 'rule-determined' }
  }

  const gm = gateModelConfig(root)
  if (!preferModel || !gm.enabled) {
    return { ...deterministic, reason: gm.enabled ? 'disabled-trigger' : 'disabled' }
  }

  const changedFiles = Array.isArray(run.changedFiles) ? run.changedFiles : []
  const failing = Array.isArray(run.failing) ? run.failing : []
  const allowDiff = true
  const allowTests = true
  const persisted = readRunEvidence(root, runId)
  let codeDiff = '', untrackedPreviews = '', protectedDiff = '', gateDiagnostics = ''
  let snippets = []
  let tail = ''
  if (persisted) {
    codeDiff = persisted.codeDiff ? redactDiagnostic(String(persisted.codeDiff)).trim() : ''
    untrackedPreviews = persisted.untrackedPreviews ? redactDiagnostic(String(persisted.untrackedPreviews)).trim() : ''
    protectedDiff = persisted.protectedDiff ? redactDiagnostic(String(persisted.protectedDiff)).trim() : ''
    if (!isCleanPass && !isLargeChange && Array.isArray(persisted.snippets)) {
      snippets = persisted.snippets.map(s => ({ ...s, snippet: redactDiagnostic(String(s.snippet || '')) }))
    }
    if (!isCleanPass && !isLargeChange) {
      tail = persisted.errorTail ? redactDiagnostic(String(persisted.errorTail)).trim().slice(-1800)
        : redactDiagnostic(String(run.tail || run.attempts?.at(-1)?.tail || '')).trim().slice(-1800)
      if (persisted.gateDiagnostics) gateDiagnostics = redactDiagnostic(String(persisted.gateDiagnostics)).trim()
    }
  } else {
    const verified = verifiedReviewInputs(root, run, gm)
    codeDiff = verified.codeDiff || ''
    untrackedPreviews = verified.untrackedPreviews || ''
    snippets = isCleanPass || isLargeChange ? [] : verified.snippets || []
    tail = !isCleanPass && !isLargeChange
      ? redactDiagnostic(String(run.tail || run.attempts?.at(-1)?.tail || '')).trim().slice(-1800) : ''
    if (isBlock || isCoverageReduced) {
      let moduleRoot = root
      try {
        const base = fs.realpathSync.native(root)
        const cand = fs.realpathSync.native(path.resolve(base, run.module || '.'))
        const rel = path.relative(base, cand)
        if (!rel.startsWith('..') && !path.isAbsolute(rel)) moduleRoot = cand
      } catch {}
      gateDiagnostics = buildGateDiagnostics(moduleRoot, run)
      if (!protectedDiff && (run.protectedFile || run.nextAction?.file) && run.protection?.commit) {
        protectedDiff = extractProtectedDiff(moduleRoot, run, { historicalHeadFallback: true })
      }
    }
  }
  const highCouplingCount =
    (Array.isArray(run.couplingMetrics?.testFanIn) ? run.couplingMetrics.testFanIn.filter(x => x?.high).length : 0) +
    (Array.isArray(run.couplingMetrics?.sourceBlast) ? run.couplingMetrics.sourceBlast.filter(x => x?.high).length : 0)
  const hasHygieneFindings = Boolean(
    (Array.isArray(run.hygieneWarnings) && run.hygieneWarnings.length) ||
    (Array.isArray(run.redundancyWarnings) && run.redundancyWarnings.length) ||
    highCouplingCount > 0,
  )
  const combinedDiff = [codeDiff, untrackedPreviews].filter(Boolean).join('\n\n')
  if (isCleanPass && hasHygieneFindings && !gateDiagnostics) {
    gateDiagnostics = buildGateDiagnostics(root, run)
  }
  let commitDiff = ''
  if (run.trigger === 'prepare' && !combinedDiff && run.commit) {
    let moduleDir = root
    try {
      const base = fs.realpathSync.native(root)
      const cand = fs.realpathSync.native(path.resolve(base, run.module || '.'))
      const rel = path.relative(base, cand)
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) moduleDir = cand
    } catch {}
    commitDiff = extractCommitDiff(moduleDir, run.commit, Math.max(4000, gm.maxInputChars), gm.excludePaths || [])
  }
  if ((isCleanPass || isLargeChange) && !combinedDiff && !commitDiff) {
    if (isLargeChange || (run.trigger === 'prepare' && allowDiff)) return { ...deterministic, reason: 'rule-determined' }
    return { ...deterministic, reason: 'insufficient-evidence',
      note: '没有获准且能对应当次运行的代码差异。请核对原始运行，不能仅凭摘要判断漏测或假绿。' }
  }
  const fileListText = changedFiles.length > 12
    ? `${changedFiles.slice(0, 12).join('、')} 等共 ${changedFiles.length} 个`
    : (changedFiles.length ? changedFiles.join('、') : '无待检改动')

  const allowed = isBlock
    ? ['confirmed', 'false-block']
    : isCleanPass
      ? ['confirmed', 'missed', 'false-green']
      : ['confirmed', 'missed']

  const optionHint = isBlock
    ? 'confirmed（确认真拦截） 或 false-block（误拦）'
    : isCleanPass
      ? 'confirmed（确认结果正常）、missed（漏测） 或 false-green（假绿）'
      : 'confirmed（确认属实：未完成验证） 或 missed（漏测）'

  const contextLines = [
    `判定：${run.decision}，原因：${reasonLabel(run.reason)} (${run.reason || ''})，测试状态：${run.testResult}`,
    `触发方式：${TRIGGER_LABELS[run.trigger] || run.trigger || '未知'} (${run.trigger || ''})，范围：${run.scope}，耗时：${Number.isFinite(run.durationMs) ? Math.round(run.durationMs / 1000) + ' 秒' : '未知'}`,
    `改动文件（${changedFiles.length} 个）：${fileListText}`,
    run.protection ? `保护基线：共 ${run.protection.total ?? '未知'} 项用例（基线已知失败 ${Array.isArray(run.protection.failing) ? run.protection.failing.length : 0} 项）` : '',
    Array.isArray(run.messages) && run.messages.length ? `门禁说明：${run.messages.map(m => String(m).trim()).filter(Boolean).join('；').slice(0, 800)}` : '',
    `失败用例（共 ${failing.length} 项）：${failing.slice(0, 8).join('、') || '无'}`,
    Array.isArray(run.attempts) && run.attempts.length ? `执行步骤：${run.attempts.map(a => `${a.stage || 'test'}(status=${a.status ?? '?'}, elapsed=${Math.round((a.timing?.elapsedMs || 0) / 1000)}s${a.problem ? ', problem=' + a.problem : ''})`).join('；')}` : '',
    `可选结论：${optionHint}`,
  ].filter(Boolean).join('\n')

  const evidenceUsed = []
  const evidence = []
  const intro = '请建议复核结论，只输出一行 JSON：{"verdict":"结论key","note":"50字以内的中文判断理由，直接引用证据"}\n'
  // Reserve room for intro + contextLines BEFORE consuming budget on diffs/tails.
  let remaining = Math.max(0, gm.maxInputChars - intro.length - contextLines.length - 2)
  let omittedEvidence = false
  function include(kind, body) {
    if (!body) return
    if (body.length + 1 <= remaining) {
      evidence.push(body)
      evidenceUsed.push(kind)
      remaining -= body.length + 1
      return
    }
    if (remaining >= 240) {
      const marker = '\n...[已按输入上限截断]'
      const slice = body.slice(0, remaining - marker.length - 1)
      if ((kind === 'git-diff' || kind === 'protected-diff') && !/^@@ /m.test(slice) && !slice.includes('+++ new file:')) {
        omittedEvidence = true
        return
      }
      const truncatedBody = slice + marker
      evidence.push(truncatedBody)
      evidenceUsed.push(kind)
      remaining -= truncatedBody.length + 1
      omittedEvidence = true
      return
    }
    omittedEvidence = true
  }
  if (!isCleanPass && !isLargeChange && tail) include('error-tail', '错误尾部节选：\n' + tail)
  if (protectedDiff && (isBlock || isCoverageReduced)) include('protected-diff', '受保护测试相对基线 Diff：\n' + protectedDiff)
  if (combinedDiff) include('git-diff', '代码改动 Diff：\n' + combinedDiff)
  if (commitDiff) include('commit-diff', '基线锚定提交 Diff（' + String(run.commit).slice(0, 8) + '）：\n' + commitDiff)
  if (!isCleanPass && !isLargeChange && snippets.length) include('test-snippet', (failing.length ? '失败用例源码片段：\n' : '受保护测试源码片段：\n') + snippets.map(s =>
    '--- ' + s.file + ':' + s.startLine + ' (' + s.name + ') ---\n' + s.snippet).join('\n'))
  if ((isBlock || isCoverageReduced || (isCleanPass && hasHygieneFindings)) && gateDiagnostics) include('gate-diagnostics', '门禁诊断与测试配置：\n' + gateDiagnostics)
  if (!evidence.length) {
    return { ...deterministic, reason: 'insufficient-evidence',
      note: '可用证据不足或超出输入预算，未调用模型。' }
  }

  const systemText = isBlock && run.reason === 'frozen-test'
    ? '你是测试门禁复核助手。本次拦截原因是 frozen-test（受保护测试文件发生变化）。请严格依据给定的受保护测试相对基线 Diff、基线与当前提交对比、命名/发现告警（nsWarnings）和 package.json 测试脚本进行判断：1) confirmed（确认真拦截）：受保护测试文件中原有测试断言确实被删改、弱化或跳过，破坏了既有回归保护；2) false-block（误拦）：原有测试断言未被删改弱化（例如仅新增独立用例、或保护基线停留在远早于本次运行的旧提交导致过时拦截、或测试文件按 package.json 刻意归入独立测试脚本如 test:pytest 而触发 tests-not-discovered 告警）。理由必须直接引用 Diff、基线提交或测试脚本证据，50字以内，只输出一行严格 JSON。'
    : isBlock
      ? '你是测试门禁复核助手。请严格依据给定的报错堆栈、失败用例源码、代码改动 Diff 和门禁诊断，判断本次拦截是真实代码/回归问题（confirmed）还是环境/端口/工具误判（false-block）。证据不足时保守建议 confirmed，绝不凭空编造原因，绝不建议跳过真实失败。只输出一行严格 JSON。'
      : isLargeChange
        ? '你是测试代码审计助手。本次运行因改动范围较大被门禁判为无法评估（unevaluated / large-change，轻量交付证据不足），并非正式放行。请结合给定的代码改动 Diff：1) 若发现新增重要分支、错误处理或边界条件明显缺少测试覆盖，建议 missed 并指出漏测点；2) 若未见明确漏测证据，建议 confirmed，且理由必须点明改动范围较大/轻量交付证据不足（切勿说成“测试全绿无异常”）。只输出一行严格 JSON。'
        : isCoverageReduced
          ? '你是测试门禁复核助手。本次运行因受保护用例缺失或被跳过被门禁判为无法评估（unevaluated / coverage-reduced）。请结合报错堆栈、失败用例源码、受保护测试 Diff 和门禁诊断判断原因：1) 若证据显示存在明确漏测或未覆盖缺陷，建议 missed；2) 若因测试文件崩溃/语法错误/执行范围不全导致受保护用例未跑完，建议 confirmed 并指出具体崩溃文件或缺失原因。不要提及误拦。只输出一行严格 JSON。'
          : '你是测试代码审计助手。本次运行虽然全绿通过，请严格检查给定的代码改动 Diff：1) 若改动了测试断言并明显弱化/删除校验/写死恒真，或门禁诊断/Diff 证实存在空断言/恒真断言（assertionless-test / tautological-assertion），建议 false-green；仅耦合或重复提示本身不构成 false-green；2) 若新增了重要业务分支/错误处理/边界条件却没有相应测试改动，建议 missed；3) 若改动与测试覆盖匹配且断言合理，建议 confirmed。只输出一行严格 JSON。'

  const res = await invokeStructuredModel(root, {
    prompt: intro + evidence.map(part => part+'\n').join('') + contextLines,
    purpose: 'review-suggestion',
    systemText,
    schemaSpec: {
      fields: {
        verdict: { type: 'string', enum: ['confirmed', 'false-block', 'missed', 'false-green'], required: true },
        note: { type: 'string', required: true },
      },
    },
    inputs: { evidenceUsed },
    fetchImpl,
  })
  const value = res.ok ? res.value : res.partial
  if (value?.verdict && allowed.includes(value.verdict) && typeof value.note === 'string' && value.note.trim()) {
    return { ok: true, source: 'model', verdict: value.verdict, note: value.note.trim().slice(0, 480), evidenceUsed, truncated: omittedEvidence || contextLines.length > remaining }
  }
  return {
    ...deterministic,
    reason: res.reason || 'schema-mismatch',
    ...(res.timeoutSec ? { timeoutSec: res.timeoutSec } : {}),
    ...(res.error ? { error: res.error } : {}),
  }
}

// Optional auto review: only ever applies non-defect-generating verdicts (confirmed / false-block).
// Never auto-files missed / false-green, so defect store cannot be polluted by model guesses.
export async function maybeAutoReviewRun(root, runId, { fetchImpl, force = false } = {}) {
  const run = runDetail(root, runId)
  if (run.review) return { applied: false, reason: 'already-reviewed' }
  const gm = gateModelConfig(root)
  const gateMode = (() => { try { return settingsFor(root).values.gateMode } catch { return 'smart' } })()
  if (!gm.enabled || (!force && !shouldAutoInvokeModel(gateMode, 'delivery-review'))) return {applied:false,reason:'disabled'}
  if (run.decision !== 'block' || run.testResult !== 'failed' || !run.failing?.length) {
    return {applied:false,reason:'insufficient-evidence'}
  }
  const suggestion = await suggestRunReview(root, runId, { fetchImpl, automatic:true })
  if (suggestion.source !== 'model' || !suggestion.ok) {
    return { applied: false, reason: suggestion.reason || 'model-suggestion-unavailable' }
  }
  if (run.decision !== 'block' || !['confirmed', 'false-block'].includes(suggestion.verdict)) {
    return { applied: false, reason: 'unsafe-verdict-for-auto', verdict: suggestion.verdict }
  }
  const review = reviewRun(root, runId, suggestion.verdict, suggestion.note, { source: 'gate-model' })
  return { applied: true, review }
}

// One-click bulk review for all unreviewed blocked runs (human can still override gate-model verdicts later).
// Never writes missed / false-green automatically; stops on daily quota exhaustion or repeated model failures.
export async function bulkReviewUnreviewed(root, { fetchImpl } = {}) {
  const countRemaining = () => {
    let offset = 0, count = 0
    for (;;) {
      const page = listRuns(root, { decision: 'block', unreviewed: true, offset, limit: 50 })
      count += page.items.length
      if (page.next === null || !page.items.length) break
      offset = page.next
    }
    return count
  }
  const gm = gateModelConfig(root)
  if (!gm.enabled) {
    return { ok: false, reason: 'disabled', total: 0, applied: 0, skipped: 0, remaining: countRemaining(), stopReason: 'disabled', items: [] }
  }
  const all = []
  let offset = 0
  for (;;) {
    const page = listRuns(root, { decision: 'block', unreviewed: true, offset, limit: 50 })
    all.push(...page.items)
    if (page.next === null || !page.items.length) break
    offset = page.next
  }
  const items = []
  let applied = 0, skipped = 0, stopReason = null, consecutiveFailures = 0
  const fatalReasons = ['daily-budget-exceeded', 'disabled', 'incomplete-config', 'missing-credentials', 'disabled-trigger', 'skill-content-disabled']
  for (const run of all) {
    const res = await maybeAutoReviewRun(root, run.id, { fetchImpl, force: true })
    if (res.applied) {
      applied++
      consecutiveFailures = 0
      items.push({ runId: run.id, applied: true, verdict: res.review.verdict, note: res.review.note, source: res.review.source })
    } else {
      skipped++
      const reason = res.reason || 'not-applied'
      items.push({ runId: run.id, applied: false, reason })
      if (['insufficient-evidence','already-reviewed'].includes(reason)) continue
      if (fatalReasons.includes(reason)) { stopReason = reason; break }
      consecutiveFailures++
      if (consecutiveFailures >= 3) { stopReason = 'model-unavailable'; break }
    }
  }
  return { ok: true, total: all.length, applied, skipped, remaining: countRemaining(), stopReason, items }
}

export async function summarizeRunReasons(root, { fetchImpl } = {}) {
  const window = listRuns(root, { limit: 50 })
  const counts = new Map()
  for (const item of window.items) {
    if (!item.reason || item.reason === 'green' || item.reason === 'subset-green' || item.decision === 'pass' && item.testResult === 'passed') continue
    if (!counts.has(item.reason)) counts.set(item.reason, { reason: item.reason, label: reasonLabel(item.reason), count: 0, sampleRunIds: [] })
    const entry = counts.get(item.reason)
    entry.count++
    if (entry.sampleRunIds.length < 3) entry.sampleRunIds.push(item.id)
  }
  const groups = [...counts.values()].sort((a, b) => b.count - a.count)
  const localSummary = groups.length
    ? '近期运行中有结果未全绿的记录共 ' + groups.reduce((n, g) => n + g.count, 0) + ' 次，主要是：' + groups.slice(0, 4).map(g => `${g.label} ${g.count} 次`).join('、') + '。点击对应分类可直接筛选查看。'
    : '最近 50 次运行均已正常通过，无需归纳异常原因。'
  const gm = gateModelConfig(root)
  if (groups.length && gm.enabled && gm.remainingCallsToday > 0) {
    const prompt = '根据以下测试门禁近期未全绿原因分布，输出 JSON：{"summary":"2到3句话的大白话分析与下一步处理建议"}。\n' +
      groups.map(g => `${g.label}(${g.reason}): ${g.count}次`).join('\n')
    const res = await invokeStructuredModel(root, {
      prompt, purpose: 'summary-runs',
      systemText: '你是测试门禁运维助手。用简短、通俗的中文概括主要原因与排查建议，不夸大风险，不虚构结果。只输出 JSON。',
      schemaSpec: { fields: { summary: { type: 'string', required: true } } },
      fetchImpl,
    })
    if (res.ok && res.value?.summary) {
      return { groups, summary: res.value.summary, source: 'model' }
    }
  }
  return { groups, summary: localSummary, source: 'deterministic' }
}

export function getQaStatus(root) {
  const diagnoses = readQa(root, 'diagnoses.json', [])
  return {
    blindSpotBrief: getBlindSpotBrief(root),
    lastAutomation: readQa(root,'automation.json',null),
    recentDiagnoses: Array.isArray(diagnoses) ? diagnoses.slice(-5).reverse().map(safeDiagnosis) : [],
  }
}

// Derive immutable facts once. Raw patches stay in memory and never enter the run log.
export function captureQaFacts(root, changedFiles) {
  const diff = changedFiles.length ? safeGit(root,['diff','HEAD','--no-ext-diff','--no-textconv','--unified=1','--','.'],18000) : ''
  const declRe = /^[+-]\s*export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm
  const removed = new Set()
  const added = new Set()
  for (const m of diff.matchAll(declRe)) {
    if (m[0].startsWith('-')) removed.add(m[1])
    else added.add(m[1])
  }
  const addedText = diff.split(/\r?\n/).filter(l => l.startsWith('+') && !l.startsWith('+++')).map(l => l.slice(1)).join('\n')
  for (const m of addedText.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    const body = m[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    for (const part of body.split(',')) {
      const cleaned = part.trim().replace(/^type\s+/, '')
      if (!cleaned) continue
      const name = cleaned.split(/\s+as\s+/i).pop()?.trim()
      if (name && /^[A-Za-z_$][\w$]*$/.test(name)) added.add(name)
    }
  }
  const dropped = [...removed].filter(name=>!added.has(name)).slice(0,4)
  const stat = JSON.stringify({changed:changedFiles.length,addedLines:(diff.match(/^\+(?!\+\+)/gm)||[]).length,
    removedLines:(diff.match(/^-(?!--)/gm)||[]).length,partial:true})
  return {stat,qaFacts:{dropped,blindSpots:detectDeterministicBlindSpots(root,{changedFiles,diff})}}
}

export function afterGate(root, run) {
  const failure = e => {
    try { writeQa(root,'automation.json',{runId:run.id,status:'failed',error:e.code || 'qa-error'}) } catch {}
  }
  if (!run.qaFacts) return
  // Local paths finish before their first await. A failed assistant never changes the verdict.
  updateBlindSpots(root,run).catch(failure)
  if (run.decision === 'block') diagnoseFailure(root,run.id,{preferModel:false}).catch(failure)
  if (run.repeatOf) return
  const cfg = gateModelConfig(root)
  if (!cfg.enabled || (cfg.maxCallsPerDay > 0 && cfg.remainingCallsToday < 1)) return
  const gateMode = run.policy?.values?.gateMode || (() => { try { return settingsFor(root).values.gateMode } catch { return 'smart' } })()
  const failed = run.decision === 'block'
  const highRisk = run.qaFacts.blindSpots.some(item=>item.severity==='high')
  const actions = []
  if (failed && shouldAutoInvokeModel(gateMode, 'failure-diagnosis')) actions.push('diagnose')
  if (failed && shouldAutoInvokeModel(gateMode, 'delivery-review')) actions.push('review')
  if (highRisk && shouldAutoInvokeModel(gateMode, 'blind-spot')) actions.push('blind')
  if (!actions.length) return
  writeQa(root,'automation.json',{runId:run.id,actions,status:'pending'})
  const child = spawn(process.execPath,[fileURLToPath(new URL('./qa-event.mjs',import.meta.url)),root,run.id],
    {windowsHide:true,stdio:'ignore',env:{...process.env,NODE_TEST_CONTEXT:''}})
  child.on('error',failure)
  child.unref()
}

export async function processQaEvent(root, id) {
  const current = ()=>readQa(root,'automation.json',{})
  const event = current()
  if (event.runId !== id || event.status !== 'pending') return
  const results = {}
  try {
    const run = runDetail(root,id)
    for (const action of event.actions) {
      if (current().runId !== id) return
      if (listRuns(root,{limit:1}).items[0]?.id !== id) {
        writeQa(root,'automation.json',{...event,status:'superseded',results})
        return
      }
      if (action === 'diagnose') results.diagnose = (await diagnoseFailure(root,id,{automatic:true})).source
      if (action === 'review') { const r = await maybeAutoReviewRun(root,id); results.review = r.applied ? 'applied' : r.reason }
      if (action === 'blind') results.blind = (await updateBlindSpots(root,run,{preferModel:true,automatic:true})).items.length
    }
    event.status='completed'
  } catch { event.status='failed' }
  if (current().runId === id) writeQa(root,'automation.json',{...event,results})
}
