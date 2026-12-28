import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { redactDiagnostic } from '../lib/diagnostics.mjs'
import { recentFailures } from '../lib/history-impact.mjs'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { callTask, recentTask, recentTaskList, implicitTask } from '../lib/tasks.mjs'
import { implicitWrite } from '../lib/tasks.mjs'
import { runGate, stateFor, detect, isProjectAnchor, status, reset } from '../lib/gate-core.mjs'
import { advanceBaseline, approveBaselineFiles } from '../lib/baseline-advance.mjs'
import { ensureAutoBaseline, prepareBaselineFromHead, readAutoBaselineState, PROTECTED_RUNNERS } from '../lib/auto-baseline.mjs'
import { discoverFamily, buildPlan, importSkill, enableSkill, disableSkill, uninstallSkill, applySkillPreset } from '../lib/family.mjs'
import { modulesConfig, updateModulesConfig } from '../lib/modules-store.mjs'
import { diagnoseFailure, updateBlindSpots, shouldAutoDeliverBrief, consumeBlindSpotBrief, autoDraftL5, evaluateGoalDrift, resolveGoalDrift, reconcileGoalDrift, listGoalDriftAlerts, reviewSkillImport, getQaStatus, suggestRunReview, bulkReviewUnreviewed, summarizeRunReasons } from '../lib/qa-assistant.mjs'
import { preparePluginUpdate, applyPreparedUpdate } from '../lib/plugin-update-service.mjs'
import { getCurrentChannel, readChannelMarker } from '../lib/plugin-channel.mjs'
import { inventory } from '../lib/task-assets.mjs'
import { dismissDefect } from '../lib/l5-assets.mjs'
import { refuse } from '../lib/task-guidance.mjs'
import { trackTask, taskFlow } from '../lib/task-flow.mjs'
import { clearDeliveryCache } from '../lib/delivery.mjs'
import { clearAssetCache } from '../lib/task-assets.mjs'
import { compactOverview, compactRun, compactTask, conditional } from '../lib/compact.mjs'
import { reportDefect, proposeCandidate, verifyCandidate, proposeAndVerifyCandidate, applyCandidate, revertAsset, l5Summary } from '../lib/l5-assets.mjs'
import { gateModelConfig, configureGateModel, testGateModelConnection, analyzeWithGateModel, resetGateModelHealth } from '../lib/gate-model.mjs'
import { detectHost } from '../lib/host-compat.mjs'
import { capabilities, settingsFor, changeSettings, fields, UNLIMITED_BUDGET_MS, hostSession, listRuns, runDetail,
  protectionFor, qualitySummary, reviewRun, listProtectionHistory, protectionDetail, readRunningProgress } from '../lib/project-store.mjs'

export const resourceUri = 'ui://e2e-suite/project.html'
export const mimeType = 'text/html;profile=mcp-app'

// Identify local builds sharing the same release number. Exclude host data and project files.
let buildId
function runtimeBuild() {
  if (buildId) return buildId
  const digest=createHash('sha256')
  for (const folder of ['lib','hooks','mcp']) {
    const dir=fileURLToPath(new URL('../'+folder+'/',import.meta.url))
    for (const file of fs.readdirSync(dir,{withFileTypes:true}).filter(f=>f.isFile() && /\.(mjs|cjs|html|py)$/.test(f.name)).map(f=>f.name).sort()) {
      digest.update(folder+'/'+file+'\0').update(fs.readFileSync(path.join(dir,file))).update('\0')
    }
  }
  return buildId=digest.digest('hex').slice(0,12)
}
const binding = { type: 'string' }
const scope = { enum: ['project', 'global', 'session'], default: 'project' }
const write = { binding, scope, revision: { type: 'string' }, operationId: { type: 'string' } }
const wireFields = {
  ...fields,
  foregroundBudgetMs: { anyOf: [fields.foregroundBudgetMs, { const: UNLIMITED_BUDGET_MS }] },
}
const onceFields = (({ autoBaseline: _a, ...rest }) => rest)(wireFields)
const patchFields = Object.fromEntries(Object.entries(wireFields).map(([k, spec]) => [k, { anyOf: [spec, { type: 'null' }] }]))
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
function tool(name, description, properties, required, readOnly = false) {
  if (readOnly && properties.binding) required = required.filter(k=>k!=='binding')
  if (name.startsWith('task_') || name === 'project_overview' || name === 'project_run') {
    properties = {...properties,view:name === 'project_overview' ? {enum:['compact','full','projects','folders','tasks']} :
      name === 'project_run' ? {enum:['compact','full','panel']} :
      ['task_get','task_verify','task_repair'].includes(name)?repairView:view}
  }
  if (name==='task_backfill' || name==='task_repair') required=required.filter(k=>!['id','revision'].includes(k))
  return { name, description, inputSchema: object(properties, required), annotations: { readOnlyHint: readOnly } }
}

const text = { type: 'string' }
const view = { enum:['compact','full'] }
const repairView = {enum:['compact','full','repair']}
const ifNoneMatch = { type:'string',pattern:'^[a-f0-9]{32}$' }
const strings = { type: 'array', items: text }
const taskRef = { binding, id: text, revision: { type: 'integer' } }
const jsonType = { enum: ['array', 'object', 'null', 'number', 'string', 'boolean'] }
const exampleTypes = { argTypes: { type: 'array', items: jsonType }, expectedType: jsonType, literalStrings: strings }
const check = object({ behavior: text, test: text, pure:{const:true}, examples:{type:'array',maxItems:64,description:'[[args,expected]]'} }, ['behavior', 'test'])
const method = object({ id: text, purpose: text, output: text, sideEffects: { anyOf: [text, { const: false }] },
  planned: { type:'boolean' }, cleanup: { type: 'string' }, cleanupNote: text },
  ['id', 'purpose', 'output', 'sideEffects'])
export const projectTools = [
  tool('task_assets', '查资产',
    { binding, query: text, id: text, offset:{type:'integer',minimum:0}, limit:{type:'integer',minimum:1,maximum:100} }, ['binding'], true),
  tool('task_start', '建任务(files=实现)',
    { binding, title: text, readOnly:{type:'boolean'}, autoBackfill:{type:'boolean'}, files: strings, checks: { type: 'array', items: check }, methods: { type: 'array', items: method } },
    ['binding', 'title', 'files', 'checks']),
  tool('task_get', '读任务', { binding, id: text, ifNoneMatch }, ['binding'], true),
  tool('task_characterize', '特征',
    taskRef, ['binding','id','revision']),
  tool('task_probe','变异',
    {...taskRef,test:text,limit:{type:'integer',minimum:1,maximum:8},budgetMs:{type:'integer',minimum:100,maximum:30000}},
    ['binding','id','revision','test']),
  tool('task_backfill','补测',
    { ...taskRef, test: text, file: text, method: text, args: { type: 'array', items: {} }, expected: {}, via: text,
      matrix:object({auto:{type:'boolean'},exhaustive:{type:'boolean'},examples:{type:'array',maxItems:64,items:{type:'array',minItems:2,maxItems:2}},
        ranges:{type:'array',maxItems:8,items:object({args:{type:'array'},index:{type:'integer'},max:{type:'integer'},
          bands:{type:'array'},points:{type:'array'}},['args','index','max','bands'])}}),
      previewOnly: { type: 'boolean' }, ...exampleTypes },
    ['binding', 'id', 'revision', 'test', 'file', 'method']),
  tool('task_correct_test', '纠错',
    { ...taskRef, file: text, decode: strings, fromPlan:{type:'boolean'}, reason: text, ...exampleTypes },
    ['binding', 'id', 'revision', 'file', 'reason']),
  tool('task_verify', '验收',
    { ...taskRef, matrix:{type:'object'}, reuseRunId:text, requestId:{type:'string',minLength:1,maxLength:100} }, ['binding']),
  tool('task_repair', '修复',
    { ...taskRef, failure: text, file: text, before: text, after: text, reason: text,
      edits:{type:'array',minItems:1,maxItems:8,items:object({file:text,before:text,after:text},['file','before','after'])},
      requestId:{type:'string',minLength:1,maxLength:100} },
    ['binding', 'id', 'revision', 'reason']),
  { ...tool('project_overview', '总览', { binding, ifNoneMatch, refresh:{type:'boolean'} }, [], true),
    _meta: {
      ui: { resourceUri, surface: 'project', visibility: ['model', 'app'] },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '测试门禁' },
          { type: 'global', title: '测试门禁' },
        ],
      },
    } },
  tool('settings_get', '查配置', { binding }, ['binding'], true),
  tool('settings_update', '改配置',
    { ...write, patch: object(patchFields) }, ['binding', 'revision', 'operationId', 'patch']),
  tool('settings_revert', '撤销', { ...write, changeId: { type: 'string' } },
    ['binding', 'revision', 'operationId', 'changeId']),
  tool('runs_list', '查运行', { binding, offset: { type: 'integer' }, limit: { type: 'integer' },
    module: { type: 'string' }, from: { type: 'integer' }, until: { type: 'integer' },
    decision: { enum: ['pass', 'block', 'unevaluated'] }, reason: { type: 'string' }, sessionOnly: { type: 'boolean' }, unreviewed: {type:'boolean'} }, ['binding'], true),
  tool('run_detail', '详情', { binding, id: { type: 'string' } }, ['binding', 'id'], true),
  tool('project_run', '运行',
    { binding, requestId:text, once: object(onceFields), feedbackOnly:{type:'boolean'}, delivery:{type:'boolean'} }, ['binding']),
  tool('baseline_prepare', '基线',
    { binding, requestId:text, requirement: text, fromHead: { type: 'boolean' }, background: { type: 'boolean' }, advance: { type: 'boolean' }, files: strings, reason: text }, ['binding']),
  tool('run_review', '复核',
    { binding, id: { type: 'string' }, verdict: { enum: ['confirmed', 'false-block', 'missed', 'false-green'] },
      note: { type: 'string', maxLength: 500 } }, ['binding', 'id', 'verdict']),
  tool('project_resume', '复验',
    { binding, id: { type: 'string' } }, ['binding', 'id']),
  tool('project_settings', '修复偏好', {
    binding, revision: { type: ['integer', 'string'] }, autoRepair: { type: 'boolean' },
  }, ['binding', 'revision', 'autoRepair']),
  tool('l5_assets', 'L5', {
    binding, action: { enum: ['summary', 'report_defect', 'dismiss_defect', 'propose', 'verify', 'propose_and_verify', 'apply', 'revert'] },
    runId: text, defectId: text, candidateId: text, auditId: text,
    kind: { enum: ['regression-test', 'selection-rule', 'shared-method'] },
    summary: text, behavior: text, module: text, failureSignature: text, source: text,
    bugCommit: text, fixedCommit: text, file: text, testName: text, content: text,
    symbol: text, callers: strings, targets: strings, historyCases: { type: 'array', items: { type: 'object' } }, note: text,
  }, ['binding', 'action']),
  tool('gate_model', '模型', {
    binding, action: { enum: ['get', 'configure', 'test_connection', 'analyze', 'reset_health'] },
    scope: { enum: ['project', 'global'] }, inherit: strings, enabled: { type: 'boolean' },
    provider: { enum: ['openai-compatible', 'anthropic', 'gemini', 'custom-bearer'] },
    authMode: { enum: ['api-key', 'env', 'authorized-host'] },
    baseUrl: text, model: text, apiKey: text, apiKeyEnv: text, clearApiKey: { type: 'boolean' }, copySecretFrom: { enum: ['project', 'global'] },
    reasoningEffort: { enum: ['', 'low', 'medium', 'high'] },
    allowReviewDiff: {type:'boolean'}, allowReviewTests: {type:'boolean'},
    allowSkillContent: {type:'boolean'}, dataScope: { enum: ['summary-only', 'diff-and-errors'] },
    maxCallsPerDay: { type: 'integer' }, timeoutMs: { type: 'integer' }, maxOutputTokens: { type: 'integer' }, maxInputChars: { type: 'integer' },
    autoTriggers: { type: 'object' },
    runId: text, defectId: text, prompt: text,
  }, ['binding', 'action']),
]

export const projectAppTools = [
  { ...tool('project_reset', '重置当前项目的保护基线、绿史、脏标记与抖动隔离区。', { binding }, ['binding']),
    _meta: { ui: { visibility: ['app'] } } },
  { ...tool('modules_manage', '管理当前项目或全局的工具能力包、三层技能启停/导入/卸载与设计目标，并检查/应用插件增量更新。', {
    binding, id: text,
    action: { enum: ['get', 'set_packs', 'set_goals', 'skill_enable', 'skill_disable', 'skill_uninstall', 'skill_preset', 'skill_review', 'skill_import', 'check_update', 'apply_update', 'channel_info', 'baseline_history', 'baseline_detail', 'test_cases', 'test_case_detail', 'run_progress', 'cancel_run'] },
    scope: { enum: ['project', 'global'] }, channel: { enum: ['stable', 'dev'] }, planToken: text,
    toolPacks: { type: 'object' },
    designGoals: { type: 'object' },
    driftSensitivity: { enum: ['low', 'medium', 'high'] },
    name: text, file: text, devSourceDir: text, tier: { enum: ['project', 'global', 'builtin'] }, preset: { enum: ['all', 'backend', 'core'] },
    content: text, contract: { type: 'object' }, sourceLabel: text, tag: text,
  }, ['binding', 'action']),
    _meta: { ui: { visibility: ['app'] } } },
  { ...tool('qa_assist', '执行失败归因、盲区策略包、L5 自动起草与设计目标偏离提醒（均含本地确定性兜底）。', {
    binding,
    action: { enum: ['status', 'diagnose', 'refresh_blind_spots', 'consume_brief', 'dismiss_brief', 'auto_draft_l5', 'evaluate_drift', 'resolve_drift', 'suggest_review', 'bulk_review', 'summarize_runs', 'list_drift', 'reconcile_drift'] },
    runId: text, defectId: text, alertId: text,
    resolution: { enum: ['send_to_main', 'update_goal', 'ignore', 'start_review', 'dismiss_one', 'clear_resolved'] },
    newGoalText: text,
  }, ['binding', 'action']),
    _meta: { ui: { visibility: ['app'] } } },
]


const DEV_PLUGIN_MARKER_FILE = 'dev-source.json'

function getChannelInfoAuto(root) {
  const marker = readChannelMarker()
  const out = { channel: getCurrentChannel(), devSourceDir: marker.devSourceDir || null }
  if (out.devSourceDir && fs.existsSync(out.devSourceDir)) return out
  // 后台自动探测本机开发市场绑定的仓库路径（用户无需填写）
  const candidates = [
    path.join(os.homedir(), '.e2e-suite-dev', 'source-repo.json'),
    path.join(os.homedir(), '.e2e-suite-dev', 'market', DEV_PLUGIN_MARKER_FILE),
  ]
  for (const f of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'))
      if (j.devSourceDir && fs.existsSync(j.devSourceDir)) { out.devSourceDir = j.devSourceDir; return out }
    } catch {}
  }
  return out
}

function safeProjectRel(root, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) throw Error('文件路径无效')
  const base = path.resolve(root)
  const realBase = fs.realpathSync.native(base)
  const abs = path.resolve(root, rel)
  const normBase = process.platform === 'win32' ? base.toLowerCase() : base
  const normAbs = process.platform === 'win32' ? abs.toLowerCase() : abs
  if (!normAbs.startsWith(normBase + path.sep)) throw Error('文件路径必须在项目目录内')
  if (fs.existsSync(abs)) {
    const realAbs = fs.realpathSync.native(abs)
    const normRealBase = process.platform === 'win32' ? realBase.toLowerCase() : realBase
    const normRealAbs = process.platform === 'win32' ? realAbs.toLowerCase() : realAbs
    if (!normRealAbs.startsWith(normRealBase + path.sep)) throw Error('文件路径不能通过符号链接超出项目目录')
  }
  return { abs, rel: path.relative(root, abs).replaceAll('\\', '/') }
}

const TEST_PREVIEW_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec)\//i
const TEST_PREVIEW_NAME_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|test_[^/]+\.py|_test\.(?:py|go)|Tests\.cs)$/i
function isAllowedTestPreviewFile(root, rel, knownFiles) {
  const norm = rel.replaceAll('\\', '/')
  if (/(?:^|\/)\.(?:env|git)(?:\/|$|\.)/i.test(norm)) return false
  if (knownFiles.has(norm)) return true
  return TEST_PREVIEW_FILE_RE.test(norm) || TEST_PREVIEW_NAME_RE.test(norm)
}

function collectDynamicTestPatterns(root, tests) {
  const patterns = []
  for (const t of (tests || [])) {
    if (!t?.file || /\.py$/i.test(t.file)) continue
    let text
    try { text = fs.readFileSync(path.join(root, t.file), 'utf8') } catch { continue }
    for (const m of text.matchAll(/\b(?:test|it)\s*\(\s*`([^`]+)`/g)) {
      const tpl = m[1]
      const literalChars = tpl.replace(/\$\{[^}]*\}/g, '')
      if (literalChars.trim().length < 4) continue
      const reStr = '^' + tpl.split(/\$\{[^}]*\}/).map(seg => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*?') + '$'
      try { patterns.push({ file: t.file, re: new RegExp(reStr), weight: literalChars.length }) } catch {}
    }
    // 同时识别 `'固定前缀' + expr` 形式的动态用例名
    for (const m of text.matchAll(/\b(?:test|it)\s*\(\s*(['"])([^'"]{6,})\1\s*\+/g)) {
      const prefix = m[2]
      const reStr = '^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      try { patterns.push({ file: t.file, re: new RegExp(reStr), weight: prefix.length }) } catch {}
    }
  }
  patterns.sort((a, b) => b.weight - a.weight)
  return patterns
}

export function listTestCases(root) {
  const prot = protectionFor(root)
  const protectedSet = new Set(prot?.cases || [])
  const failingSet = new Set(prot?.failing || [])
  const caseFiles = prot?.caseFiles && typeof prot.caseFiles === 'object' ? prot.caseFiles : {}
  const map = new Map()
  const byName = new Map()
  const addEntry = (key, entry) => {
    map.set(key, entry)
    let bucket = byName.get(entry.name)
    if (!bucket) { bucket = []; byName.set(entry.name, bucket) }
    bucket.push(entry)
  }
  for (const name of protectedSet) {
    const knownFile = typeof caseFiles[name] === 'string' ? caseFiles[name] : ''
    addEntry(name + '\0' + knownFile, { name, file: knownFile, protected: true, failing: failingSet.has(name), l5: false, source: '保护基线' })
  }
  let assets = null
  try {
    assets = inventory(root)
    for (const t of (assets.tests || [])) {
      for (const name of (t.names || [])) {
        const cleanName = String(name)
        const hit = (byName.get(cleanName) || []).find(x => !x.file || x.file === t.file)
        if (hit) { hit.file = hit.file || t.file; continue }
        addEntry(cleanName + '\0' + t.file, { name: cleanName, file: t.file, protected: protectedSet.has(cleanName), failing: failingSet.has(cleanName), l5: false, source: '项目测试' })
      }
    }
  } catch {}
  // 对静态引号正则未能命中的模板字符串/动态生成用例名，动态扫描测试文件中的 `test(\`...\${...}\`)` 模式定位源文件
  const unresolved = [...map.values()].filter(x => !x.file)
  if (unresolved.length && assets?.tests?.length) {
    const patterns = collectDynamicTestPatterns(root, assets.tests)
    for (const item of unresolved) {
      const hit = patterns.find(p => p.re.test(item.name))
      if (hit) item.file = hit.file
    }
  }
  try {
    const summary = l5Summary(root)
    for (const c of (summary.candidates || [])) {
      if (c.status !== 'applied' || !c.testName) continue
      const hit = map.get(c.testName + '\0' + (c.file || '')) || (byName.get(c.testName) || [])[0]
      if (hit) { hit.l5 = true; hit.source = 'L5 回归'; continue }
      addEntry(c.testName + '\0' + (c.file || ''), { name: c.testName, file: c.file || '', protected: protectedSet.has(c.testName), failing: failingSet.has(c.testName), l5: true, source: 'L5 回归' })
    }
  } catch {}
  return [...map.values()].sort((a, b) => (b.protected - a.protected) || a.file.localeCompare(b.file) || a.name.localeCompare(b.name))
}

export function testCaseDetail(root, file, name) {
  const prot = protectionFor(root)
  const allCases = listTestCases(root)
  const knownFiles = new Set(allCases.map(x => x.file).filter(Boolean))
  let targetFile = file || ''
  if (!targetFile && name) {
    const found = allCases.find(x => x.name === name && x.file)
    if (found) targetFile = found.file
    else {
      // 无基线缓存时也动态扫描测试文件中的模板字符串 / 前缀拼接用例名
      try {
        const hit = collectDynamicTestPatterns(root, inventory(root).tests || []).find(p => p.re.test(name))
        if (hit) targetFile = hit.file
      } catch {}
    }
  }
  if (!targetFile) throw Error('找不到该用例对应的测试文件')
  let { abs, rel } = safeProjectRel(root, targetFile)
  let text = ''
  if (!fs.existsSync(abs) && name) {
    const found = allCases.find(x => x.name === name && x.file)
    if (found) { ({ abs, rel } = safeProjectRel(root, found.file)) }
  }
  if (!isAllowedTestPreviewFile(root, rel, knownFiles)) {
    throw Error('仅允许预览项目内的测试文件')
  }
  try { text = fs.readFileSync(abs, 'utf8') } catch { throw Error('找不到用例所在文件：' + rel) }
  const lines = text.split('\n')
  const isPy = /\.py$/i.test(rel)
  let lineIdx = lines.findIndex(l => isPy
    ? l.includes('def ' + String(name).split('::').pop() + '(')
    : (l.includes(`('${name}'`) || l.includes(`("${name}"`) || l.includes(`'${name}'`) || l.includes(`"${name}"`)))
  if (lineIdx < 0 && !isPy && name) {
    lineIdx = lines.findIndex(l => {
      const m = l.match(/\b(?:test|it)\s*\(\s*`([^`]+)`/)
      if (m) {
        const tpl = m[1]
        const literalChars = tpl.replace(/\$\{[^}]*\}/g, '')
        if (literalChars.trim().length >= 4) {
          const reStr = '^' + tpl.split(/\$\{[^}]*\}/).map(seg => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*?') + '$'
          try { if (new RegExp(reStr).test(name)) return true } catch {}
        }
      }
      const p = l.match(/\b(?:test|it)\s*\(\s*(['"])([^'"]{6,})\1\s*\+/)
      if (p && String(name).startsWith(p[2])) return true
      return false
    })
  }
  if (lineIdx < 0) lineIdx = 0
  const start = Math.max(0, lineIdx - 3), end = Math.min(lines.length, lineIdx + 25)
  const snippet = redactDiagnostic(lines.slice(start, end).map((l, i) => `${start + i + 1}: ${l}`).join('\n'))
  return {
    name, file: rel, protected: Boolean(prot?.cases?.includes(name)), failing: Boolean(prot?.failing?.includes(name)),
    runner: prot?.runner || detectPlanRunner(root), startLine: start + 1, snippet,
  }
}

function detectPlanRunner(root) {
  try { return detect(root)?.runner || 'node-test' } catch { return 'node-test' }
}

export function fromRoots(roots) {
  return roots.flatMap(root => {
    try { return [fileURLToPath(root?.uri)] } catch { return [] }
  })
}

function legacy(root, file) {
  try { return JSON.parse(fs.readFileSync(path.join(stateFor(root).stateDir, file), 'utf8')) }
  catch { return null }
}

const background = new Map()
const bgWorkers = new Set()
function resume(root, session, id) {
  const last = listRuns(root, { limit: 1 }).items[0]
  if (!last || last.id !== id || last.module !== '.' || !last.pending || last.trigger === 'background' ||
      !/(?:-timeout|^retry-pending)$/.test(last.reason)) throw Error('只能复验最近超时或待复验的项目根目录运行')
  if (background.get(root)?.active) return background.get(root)
  const bgBudgetMs = Math.max(600_000, settingsFor(root, session).values.foregroundBudgetMs || 0)
  const job = { active: true, kind: 'background', parentRunId: id, startedAt: new Date().toISOString(), budgetMs: bgBudgetMs }
  const worker = new Worker(new URL('../lib/background.mjs', import.meta.url), {
    workerData: { root, session, id }, execArgv: [] })
  bgWorkers.add(worker)
  background.set(root, job)
  worker.once('message', result => {
    if (!result.runId) job.error = '后台验证未能生成记录：' + result.reason
  })
  worker.once('error', error => { job.error = error.message })
  worker.once('exit', code => {
    bgWorkers.delete(worker)
    job.active = false
    if (code && !job.error) job.error = '后台验证中断'
    if (!job.error) background.delete(root)
  })
  return job
}
export function clearBackgroundError(root) {
  const job = background.get(root)
  if (job && !job.active) background.delete(root)
}
export function terminateBackground() {
  for (const w of bgWorkers) {
    try { w.terminate() } catch {}
  }
  bgWorkers.clear()
}

const ignored = new Set(['node_modules','__pycache__','venv','dist','build','target','vendor','coverage'])
function projectMarker(name) {
  return isProjectAnchor(name) || name === '.git' || name === 'pom.xml' || /\.(?:slnx?|csproj)$/i.test(name)
}

function checkDirectory(root, expectedReal = undefined) {
  try {
    if (!fs.statSync(root).isDirectory()) throw Error('not a directory')
    const currentReal = fs.realpathSync.native(root)
    const targetReal = expectedReal ? expectedReal : (() => { try { return fs.realpathSync.native(root) } catch { return root } })()
    const same = process.platform === 'win32' ? currentReal.toLowerCase() === targetReal.toLowerCase() : currentReal === targetReal
    if (same) return
  } catch { /* 已移动或无法访问 */ }
  throw Error('项目路径已变化，请刷新项目列表')
}

export function createProjectService(session = hostSession(), {defaultView = 'full', hostOptions = {}} = {}) {
  let projects = []
  // 浏览子目录不更改宿主根列表，也不改变单根只读工具的默认目标。
  const byPath = new Map(), byBinding = new Map()
  const realRoots = new Map()
  function register(root, workspaceBound = false) {
    let absRoot = path.resolve(root)
    let realKey = absRoot
    try { realKey = fs.realpathSync.native(absRoot); absRoot = realKey } catch {}
    const key = process.platform === 'win32' ? realKey.toLowerCase() : realKey
    if (byPath.has(key)) {
      const existing = byPath.get(key)
      if (workspaceBound) existing.workspaceBound = true
      return existing
    }
    const project = { root: absRoot, name: path.basename(absRoot) || root, binding: randomUUID(), workspaceBound: Boolean(workspaceBound) }
    realRoots.set(project.binding, realKey)
    byPath.set(key, project)
    byBinding.set(project.binding, project)
    return project
  }
  function hostInfo() {
    return detectHost(process.env, { surface: 'mcp-stdio', session, ...hostOptions })
  }
  function bind(paths, { workspaceBound = true } = {}) {
    byPath.clear()
    byBinding.clear()
    clearDeliveryCache()
    clearAssetCache()
    const roots = new Set()
    for (const p of paths) {
      if (!p || !path.isAbsolute(p)) continue
      try {
        if (fs.statSync(p).isDirectory()) { try { roots.add(fs.realpathSync.native(p)) } catch { roots.add(path.resolve(p)) } }
      } catch { /* 仅绑定可用的本地根 */ }
    }
    projects = [...roots].map(root => register(root, workspaceBound))
  }
  function bindExact(entries = []) {
    byPath.clear()
    byBinding.clear()
    projects = []
    for (const entry of entries) {
      if (!entry?.root || !entry?.binding) continue
      const project = { root: entry.root, name: entry.name || path.basename(entry.root) || entry.root, binding: entry.binding, workspaceBound: Boolean(entry.workspaceBound) }
      byPath.set(path.resolve(project.root), project)
      byBinding.set(project.binding, project)
      projects.push(project)
    }
  }
  function resolveProject(args = {}) {
    if (args.binding !== undefined) return byBinding.get(args.binding) || null
    return projects.length === 1 ? projects[0] : null
  }

  function folders(parent, candidatesOnly) {
    checkDirectory(parent.root, realRoots.get(parent.binding))
    const items = []
    for (const entry of fs.readdirSync(parent.root, {withFileTypes:true})) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.') || ignored.has(entry.name)) continue
      const child = path.join(parent.root, entry.name)
      try {
        if (!fs.statSync(child).isDirectory()) continue
        if (candidatesOnly && !fs.readdirSync(child).some(projectMarker)) continue
        items.push(register(child, false))
      } catch { /* 跳过不可访问的目录 */ }
    }
    return items.sort((a,b) => a.name.localeCompare(b.name,'zh-CN'))
  }

  function directoryList() {
    const candidates = new Set(), unavailable = []
    for (const parent of projects) {
      try {
        for (const child of folders(parent,true)) if (!projects.includes(child)) candidates.add(child)
      } catch { unavailable.push(parent.root) }
    }
    return { projects, candidates:[...candidates], unavailable, host:hostInfo() }
  }

  function invoke(name, args) {
    const tool = [...projectTools, ...projectAppTools].find(t => t.name === name)
    const schema = tool?.inputSchema
    if (!schema) throw Error('只能使用宿主提供的工作区绑定与声明的字段')
    if (Object.keys(args).some(k => !Object.hasOwn(schema.properties, k))) {
      if (name.startsWith('task_')) refuse('unexpected-fields', '只能使用宿主提供的工作区绑定与声明的字段。请对照工具参数表重新提交。',
        'review-fields', name, { allowed: Object.keys(schema.properties) })
      throw Error('只能使用宿主提供的工作区绑定与声明的字段')
    }
    if (name === 'project_overview' && args.view === 'projects' &&
        (args.binding !== undefined || args.ifNoneMatch !== undefined)) throw Error('列出项目时请省略 binding 和 ifNoneMatch')
    if (args.refresh !== undefined && (args.view !== 'projects' || typeof args.refresh !== 'boolean')) throw Error('仅项目列表支持刷新')
    const autoVerify=name==='task_verify' && implicitTask(name,args)
    const required = name==='task_get' && projects.length===1 ? []
      : name==='task_verify' && !autoVerify ? ['binding','id','revision']
      : name==='task_correct_test' && args.fromPlan!==true ? [...schema.required,'decode']
      : name==='task_backfill' && args.matrix===undefined ? [...schema.required,'args','expected']
      : name==='task_repair' && args.edits===undefined ? [...schema.required,'before','after'] : schema.required
    const needsRef=['task_backfill','task_repair'].includes(name) && !implicitWrite(name,args)
    const missing = (needsRef?[...required,'id','revision']:required).find(k => args[k] === undefined)
    if (missing === 'binding') refuse('missing-field', '缺少参数 binding。请传入 task_get 或 project_overview 返回的 binding。',
      'get-binding', 'project_overview', { required })
    if (missing && name.startsWith('task_')) refuse('missing-field', '缺少参数 ' + missing,
      'review-fields', name, { required })
    if (missing) throw Error('缺少参数 ' + missing)
    const implicit = args.binding === undefined && projects.length === 1 && tool.annotations.readOnlyHint
    const project = implicit ? projects[0] : byBinding.get(args.binding)
    if (name === 'project_overview' && args.view === 'projects' && args.binding === undefined) return directoryList()
    if (name === 'project_overview' && args.view === 'folders' && project) {
      return { parent:project, folders:folders(project,false) }
    }
    if (name === 'modules_manage' && args.binding === '__global__' &&
        ['check_update', 'apply_update', 'channel_info'].includes(args.action)) {
      if (hostOptions.surface === 'mcp-http') {
        throw Error('远程 HTTP 连接器不允许修改本机插件或全局配置')
      }
      if (args.action === 'check_update') return preparePluginUpdate({ channel: args.channel })
      if (args.action === 'apply_update') return applyPreparedUpdate({ token: args.planToken, hostInfo: hostInfo() })
      return getChannelInfoAuto()
    }
    if (!project) {
      if (name !== 'project_overview' || args.binding !== undefined) throw Error('工作区绑定已失效，请重新打开控制台')
      return { projects, message: projects.length ? '请选择当前项目' : '请在客户端打开项目文件夹，再刷新项目列表。' }
    }
    const { root } = project
    if (implicit) args = {...args,binding:project.binding}
    checkDirectory(root, realRoots.get(project.binding))
    const compact = (args.view ?? defaultView) === 'compact'
    if (args.view !== undefined && !schema.properties.view.enum.includes(args.view)) throw Error('不支持的 view 参数')
    if (args.ifNoneMatch !== undefined && (!compact || typeof args.ifNoneMatch !== 'string' || !/^[a-f0-9]{32}$/.test(args.ifNoneMatch))) {
      throw Error('ifNoneMatch 仅接受 compact 返回的 etag')
    }
    if (name === 'project_overview' && args.view === 'tasks') return recentTaskList(root,session)
    if (name.startsWith('task_')) {
      const result = callTask(root, session, name, {...args,view:args.view ?? defaultView})
      return compact && name !== 'task_assets' && name !== 'task_get' && name !== 'task_probe' ? compactTask(name,result) : result
    }
    if (name === 'runs_list') {
      if (args.sessionOnly !== undefined && typeof args.sessionOnly !== 'boolean') throw Error('sessionOnly 必须是布尔值')
      if (args.decision !== undefined && !['pass', 'block', 'unevaluated'].includes(args.decision)) throw Error('未知判定')
      if (args.sessionOnly && !session) throw Error('当前宿主未提供会话标识')
      return listRuns(root, { ...args, session: args.sessionOnly ? session : undefined })
    }
    if (name === 'run_detail') return runDetail(root, args.id)
    if (name === 'run_review') {
      const review = reviewRun(root, args.id, args.verdict, args.note)
      if (args.verdict === 'missed' || args.verdict === 'false-green') {
        const run = runDetail(root, args.id)
        const { defect } = reportDefect(root, {
          runId: args.id, verdict: args.verdict, source: 'run_review',
          summary: args.note || ('run:' + args.id), module: run.module || '.', bugCommit: run.commit || null,
        })
        return { ...review, defectId: defect.id }
      }
      return review
    }
    if (name === 'l5_assets') {
      if (args.action === 'summary') return l5Summary(root, args.candidateId)
      if (args.action === 'report_defect') return reportDefect(root, args)
      if (args.action === 'dismiss_defect') return dismissDefect(root, args.defectId, { reason: args.note })
      if (args.action === 'propose') return proposeCandidate(root, args)
      if (args.action === 'verify' || args.action === 'propose_and_verify') {
        const cfg = settingsFor(root, session)
        if (cfg.values.level < 2 || cfg.values.mode === 'assisted') {
          throw Error('当前为辅助或关闭模式，禁止自动重放执行候选代码')
        }
        return args.action === 'verify'
          ? verifyCandidate(root, args.candidateId)
          : proposeAndVerifyCandidate(root, args)
      }
      if (args.action === 'apply') {
        const cfg = settingsFor(root, session)
        const detectedPlan = detect(root)
    const runner = detectedPlan?.runner || null
        const baseline = protectionFor(root)
        const cap = capabilities(cfg.values, !!runner, !!baseline && baseline.runner === runner, cfg.layers)
        return applyCandidate(root, session, args.candidateId, { capLevel: cap.level })
      }
      if (args.action === 'revert') return revertAsset(root, args.auditId || args.candidateId)
      throw Error('未知 l5_assets action：' + args.action)
    }
    if (name === 'modules_manage') {
      if (hostOptions.surface === 'mcp-http') {
        if (['check_update', 'apply_update', 'channel_info'].includes(args.action)) {
          throw Error('远程 HTTP 连接器不允许修改本机插件或全局配置')
        }
        if ((args.scope === 'global' || args.tier === 'global') &&
            ['set_packs', 'set_goals', 'skill_enable', 'skill_disable', 'skill_uninstall', 'skill_preset', 'skill_import'].includes(args.action)) {
          throw Error('远程 HTTP 连接器不允许修改本机插件或全局配置')
        }
      }
      if (args.action === 'get') return modulesConfig(root)
      if (args.action === 'set_packs') return updateModulesConfig(root, { scope: args.scope, toolPacks: args.toolPacks })
      if (args.action === 'set_goals') return updateModulesConfig(root, { scope: args.scope, designGoals: args.designGoals, driftSensitivity: args.driftSensitivity })
      if (args.action === 'skill_enable') return enableSkill(root, { name: args.name, tier: args.tier, scope: args.scope || 'project' })
      if (args.action === 'skill_disable') return disableSkill(root, { name: args.name, tier: args.tier, scope: args.scope || 'project' })
      if (args.action === 'skill_uninstall') return uninstallSkill(root, { name: args.name, tier: args.tier })
      if (args.action === 'skill_preset') return { members: applySkillPreset(root, args.preset, args.scope || 'project'), modules: modulesConfig(root) }
      if (args.action === 'skill_review') return reviewSkillImport(root, { name: args.name, content: args.content, scope: args.scope || 'project' })
      if (args.action === 'skill_import') return importSkill(root, { name: args.name, content: args.content, scope: args.scope || 'project', contract: args.contract || {}, sourceLabel: args.sourceLabel || 'panel' })
      if (args.action === 'check_update') return preparePluginUpdate({ channel: args.channel })
      if (args.action === 'apply_update') return applyPreparedUpdate({ token: args.planToken, hostInfo: hostInfo() })
      if (args.action === 'channel_info') return getChannelInfoAuto(root)
      if (args.action === 'baseline_history') return { history: listProtectionHistory(root).map(h => ({ historyId: h.historyId, id: h.id, commit: h.commit, runner: h.runner, total: h.total, failing: h.failing?.length || 0, skipped: h.skipped || 0, at: h.at, archivedAt: h.archivedAt, reason: h.reason, requirement: h.requirement || '' })) }
      if (args.action === 'baseline_detail') return { detail: protectionDetail(root, args.id || null) }
      if (args.action === 'test_cases') return { items: listTestCases(root) }
      if (args.action === 'test_case_detail') return testCaseDetail(root, args.file, args.name)
      if (args.action === 'run_progress') return { progress: readRunningProgress(root), background: background.get(root) || null }
      if (args.action === 'cancel_run') return { ok: true, cancelled: false, message: '当前没有正在运行的测试' }
      throw Error('未知 modules_manage action：' + args.action)
    }
    if (name === 'qa_assist') {
      if (args.action === 'status') return getQaStatus(root)
      if (args.action === 'diagnose') return diagnoseFailure(root, args.runId)
      if (args.action === 'refresh_blind_spots') return updateBlindSpots(root, { changedFiles: status(root).dirty || [] }, { preferModel: true })
      if (args.action === 'consume_brief') return consumeBlindSpotBrief(root, { dismiss: false })
      if (args.action === 'dismiss_brief') return consumeBlindSpotBrief(root, { dismiss: true })
      if (args.action === 'auto_draft_l5') return autoDraftL5(root, { runId: args.runId, defectId: args.defectId })
      if (args.action === 'evaluate_drift') {
        const last = listRuns(root, { limit: 1 }).items[0]
        const detail = last ? runDetail(root, last.id) : { changedFiles: status(root).dirty || [] }
        return evaluateGoalDrift(root, detail, { preferModel: true })
      }
      if (args.action === 'resolve_drift') return resolveGoalDrift(root, args.alertId, { action: args.resolution, newGoalText: args.newGoalText })
      if (args.action === 'list_drift') return listGoalDriftAlerts(root)
      if (args.action === 'reconcile_drift') return reconcileGoalDrift(root, {})
      if (args.action === 'suggest_review') return suggestRunReview(root, args.runId)
      if (args.action === 'bulk_review') return bulkReviewUnreviewed(root)
      if (args.action === 'summarize_runs') return summarizeRunReasons(root)
      throw Error('未知 qa_assist action：' + args.action)
    }
    if (name === 'gate_model') {
      if (args.action === 'get') return gateModelConfig(root)
      if (args.action === 'reset_health') { resetGateModelHealth(root); return gateModelConfig(root) }
      if (args.copySecretFrom && args.baseUrl !== undefined) {
        const srcUrl = String(gateModelConfig(root).layers?.[args.copySecretFrom]?.baseUrl || '').replace(/\/+$/, '')
        const dstUrl = String(args.baseUrl || '').trim().replace(/\/+$/, '')
        if (srcUrl && dstUrl && srcUrl !== dstUrl) {
          throw Error('跨地址复制密钥已被拒绝：目标 baseUrl 与来源作用域不一致，请显式输入新密钥')
        }
      }
      if (args.action === 'configure') {
        const { binding: _b, action: _a, ...patch } = args
        return configureGateModel(root, patch)
      }
      if (args.action === 'test_connection') {
        const draft = {}
        for (const key of ['scope', 'inherit', 'provider', 'authMode', 'baseUrl', 'model', 'apiKey', 'apiKeyEnv', 'timeoutMs', 'maxOutputTokens', 'maxInputChars', 'reasoningEffort', 'copySecretFrom']) {
          if (args[key] !== undefined) draft[key] = args[key]
        }
        const secOpts = hostOptions.surface === 'mcp-http' ? { forbidCrossUrlCopy: true, forbidDraftEnv: true } : {}
        return testGateModelConnection(root, { ...(Object.keys(draft).length ? { draft } : {}), ...secOpts })
      }
      if (args.action === 'analyze') return analyzeWithGateModel(root, { runId: args.runId, defectId: args.defectId, prompt: args.prompt })
      throw Error('未知 gate_model action：' + args.action)
    }
    if (name === 'project_resume') return resume(root, session, args.id)
    if (name === 'project_reset') {
      clearBackgroundError(root)
      const removed = reset(root).removed
      let page
      try { page = invoke('project_overview', { binding: project.binding, view: 'full' }) }
      catch { /* keep reset result even if refresh fails */ }
      return { project, removed, ...(page ? { page } : {}) }
    }
    if (name === 'baseline_prepare') {
      if (Array.isArray(args.files) && args.files.length > 0) {
        return approveBaselineFiles(root, {
          session,
          files: args.files,
          reason: args.reason,
          budgetMs: settingsFor(root, session).values.foregroundBudgetMs,
        })
      }
      if (args.advance === true) {
        return advanceBaseline(root, {
          session,
          requirement: args.requirement,
          reason: args.reason,
          budgetMs: settingsFor(root, session).values.foregroundBudgetMs,
        })
      }
      if (args.background === true) {
        const res = ensureAutoBaseline(root, { session, requirement: args.requirement, force: true })
        const ab = readAutoBaselineState(root)
        return {
          decision: 'pass',
          reason: res.status === 'ready' ? 'already-prepared' : res.triggered || res.status === 'running' ? 'auto-baseline-started' : res.reason || res.status,
          autoBaseline: ab,
          messages: [
            res.status === 'ready' ? '已有保护基线，未覆盖。'
              : res.triggered || res.status === 'running' ? '已启动后台基于干净 HEAD 建立保护基线。'
              : '未能启动自动基线：' + (res.reason || res.status),
          ],
        }
      }
      if (args.fromHead === true) {
        return prepareBaselineFromHead(root, {
          session,
          requirement: args.requirement,
          trigger: 'prepare',
          budgetMs: settingsFor(root, session).values.foregroundBudgetMs,
        })
      }
      return runGate(root, { prepare: true, session, requirement: args.requirement })
    }
    if (name === 'project_run') {
      if (args.feedbackOnly !== undefined && typeof args.feedbackOnly !== 'boolean') throw Error('feedbackOnly 必须是布尔值')
      if (args.delivery !== undefined && typeof args.delivery !== 'boolean') throw Error('delivery 必须是布尔值')
      if (args.delivery && args.feedbackOnly) throw Error('交付与局部反馈不能同时请求')
      const result = runGate(root, { force:true, full:!args.feedbackOnly, feedbackOnly:args.feedbackOnly, delivery:args.delivery, session, once:args.once })
      if (result.runId) clearBackgroundError(root)
      // 非阻塞确定性盲区与目标偏离评估，绝不改判 result.decision。
      let blindSpotBrief = null
      try {
        if (result.runId && !args.feedbackOnly) blindSpotBrief = shouldAutoDeliverBrief(root, { ...runDetail(root,result.runId), explicitDelivery: args.delivery === true })
      } catch { /* 辅助模块异常不阻断主流程 */ }
      if (args.view === 'panel') {
        // A failed refresh must never cause the UI to repeat a completed run.
        try { return { ...result, ...(blindSpotBrief ? { blindSpotBrief } : {}), page:invoke('project_overview',{binding:project.binding,view:'full'}) } }
        catch { return { ...result, ...(blindSpotBrief ? { blindSpotBrief } : {}) } }
      }
      const out = compact ? compactRun(result) : result
      return blindSpotBrief ? { ...out, blindSpotBrief: { digest: blindSpotBrief.digest, oneShotPrompt: blindSpotBrief.oneShotPrompt, count: blindSpotBrief.items.length } } : out
    }

    let change
    if (name === 'settings_update' || name === 'settings_revert') change = changeSettings(root, session, args)
    if (name === 'project_settings') {
      const config = settingsFor(root, session)
      const old = legacy(root, 'preview.json')
      const oldVersion = !config.changes.project.length && args.revision === (old?.revision ?? 0)
      change = changeSettings(root, session, { revision: oldVersion ? config.revision : args.revision,
        operationId: randomUUID(), patch: { autoRepair: args.autoRepair } })
    }
    const brief = compact && name === 'project_overview'
    const warnings = []
    const config = settingsFor(root, session, {}, !brief)
    const detectedPlan = detect(root)
    const runner = detectedPlan?.runner || null
    let baseline = null
    try { baseline = protectionFor(root) }
    catch (e) { warnings.push('保护基线读取失败：' + e.message) }
    config.capabilities = capabilities(config.values, !!runner, !!baseline && baseline.runner === runner, config.layers)
    config.runner = runner
    if (name === 'settings_get') return { project, ...config, sessionAvailable: !!session }
    const observed=[]
    const window = listRuns(root, { limit: brief ? 1 : 50 }, brief ? undefined : run=>observed.push(run))
    const runs = window.items.length > 10
      ? { items: window.items.slice(0, 10), next: 10, unreadable: window.unreadable }
      : window
    const protection = baseline && { id: baseline.id, at: baseline.at, commit: baseline.commit, requirement: baseline.requirement,
      total: baseline.total, failing: baseline.failing.length, skipped: baseline.skipped }
    let task = null
    try { task = recentTask(root, session) }
    catch (e) { warnings.push('任务记录读取失败：' + e.message) }
    if (!baseline && config.values.level > 0 && config.values.autoBaseline !== false &&
        PROTECTED_RUNNERS.has(runner)) {
      try { ensureAutoBaseline(root, { session }) } catch {}
    }
    let autoBaseline = null
    try { autoBaseline = readAutoBaselineState(root) } catch {}
    const activeBackground = background.get(root) || (autoBaseline?.state === 'running'
      ? { active: true, kind: 'auto-baseline', commit: autoBaseline.commit, isolated: autoBaseline.isolated, startedAt: autoBaseline.startedAt, budgetMs: autoBaseline.budgetMs || null }
      : null)
    if (brief) {
      const value = compactOverview({project,...config,protection,task,
        lastRun:runs.items[0] || legacy(root,'last-run.json'),background:activeBackground,
        message:runs.unreadable ? '部分历史记录无法读取。' : warnings.join('；')})
      return conditional({...value,deliveryMode:config.values.deliveryMode},args,project.binding)
    }
    const old = !config.changes.project.length && legacy(root, 'preview.json')
    let gateStatus = null
    try {
      const st = status(root, { plan: detectedPlan })
      gateStatus = {
        dirty: st.dirty || [],
        hasBaseline: !!st.baseline,
        everGreen: st.everGreen || null,
        quarantine: st.quarantine || null,
        logTail: st.logTail || [],
        changeSurface: st.changeSurface || null,
      }
    } catch { /* non-blocking diagnostics */ }
    let family = null
    try {
      const allMembers = discoverFamily(root, { includeDisabled: true })
      const activeMembers = allMembers.filter(m => m.enabled !== false)
      const { plan, conflicts } = buildPlan(activeMembers)
      family = {
        plan,
        conflicts,
        members: allMembers.map(({ name, phase, tier, managed, catalog, hasContract, enabled, description, inputs, outputs, after, before }) => ({
          name, phase, tier, managed, catalog, hasContract, enabled, description, inputs, outputs, after, before,
        })),
      }
    } catch { /* non-blocking family discovery */ }
    let modules = null
    try { modules = modulesConfig(root) } catch { /* non-blocking */ }
    let qa = null
    try { qa = getQaStatus(root) } catch { /* non-blocking */ }
    let l5 = null
    try { l5 = l5Summary(root) }
    catch (e) { warnings.push('L5 资产读取失败：' + e.message) }
    let gateModel = null
    try { gateModel = gateModelConfig(root) }
    catch (e) { warnings.push('分析模型配置读取失败：' + e.message) }
    if (runs.unreadable) warnings.push('部分历史记录无法读取。')
    const reasonCounts = new Map()
    for (const r of window.items) {
      if (!r.reason || r.reason === 'green' || r.reason === 'subset-green') continue
      reasonCounts.set(r.reason, (reasonCounts.get(r.reason) || 0) + 1)
    }
    const reasonBreakdown = [...reasonCounts.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count)
    return { project, ...config, change, runs, sessionAvailable: !!session, quality: qualitySummary(window),
      reasonBreakdown,
      timeline: window.items.map(({id,at,decision,testResult,pending,durationMs}) => ({id,at,decision,testResult,pending,durationMs})), taskFlow: taskFlow(root),
      l5, gateModel, gateStatus, family, modules, qa,
      channelInfo: (() => { const m = readChannelMarker(); return { channel: m.channel || 'stable', devSourceDir: m.devSourceDir || null } })(),
      host: hostInfo(), buildId:runtimeBuild(), serverVersion: '1.4.9', recentFailures:recentFailures(observed,baseline?.id),
      protection, background: activeBackground, liveProgress: readRunningProgress(root), autoBaseline, task,
      autoRepair: old?.autoRepair ?? config.values.autoRepair,
      lastRun: runs.items[0] || legacy(root, 'last-run.json'),
      message: change ? '设置已保存，下次调度生效。' : warnings.join('；') }
  }
  function call(name, args = {}) {
    const project = byBinding.get(args.binding)
    return trackTask(project, session, name, args, () => invoke(name, args))
  }
  return { bind, bindExact, resolveProject, call, clearBackgroundError, terminateBackground, getBackground: root => background.get(root) || null }
}
