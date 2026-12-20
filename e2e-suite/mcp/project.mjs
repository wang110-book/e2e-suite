import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { callTask, recentTask, implicitTask } from '../lib/tasks.mjs'
import { runGate, stateFor, detect } from '../lib/gate-core.mjs'
import { refuse } from '../lib/task-guidance.mjs'
import { trackTask, taskFlow } from '../lib/task-flow.mjs'
import { clearDeliveryCache } from '../lib/delivery.mjs'
import { clearAssetCache } from '../lib/task-assets.mjs'
import { compactOverview, compactRun, compactTask, conditional } from '../lib/compact.mjs'
import { reportDefect, proposeCandidate, verifyCandidate, applyCandidate, revertAsset, l5Summary } from '../lib/l5-assets.mjs'
import { gateModelConfig, configureGateModel, testGateModelConnection, analyzeWithGateModel } from '../lib/gate-model.mjs'
import { detectHost } from '../lib/host-compat.mjs'
import { capabilities, settingsFor, changeSettings, fields, hostSession, listRuns, runDetail,
  protectionFor, qualitySummary, reviewRun } from '../lib/project-store.mjs'

export const resourceUri = 'ui://e2e-suite/project.html'
export const mimeType = 'text/html;profile=mcp-app'
const binding = { type: 'string' }
const scope = { enum: ['project', 'global', 'session'], default: 'project' }
const write = { binding, scope, revision: { type: 'string' }, operationId: { type: 'string' } }
const patchFields = Object.fromEntries(Object.entries(fields).map(([k, spec]) => [k, { anyOf: [spec, { type: 'null' }] }]))
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
function tool(name, description, properties, required, readOnly = false) {
  if (readOnly && properties.binding) required = required.filter(k=>k!=='binding')
  if (name.startsWith('task_') || name === 'project_overview' || name === 'project_run') {
    properties = {...properties,view:['task_get','task_verify','task_repair'].includes(name)?repairView:view}
  }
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
const check = object({ behavior: text, test: text, pure:{const:true} }, ['behavior', 'test'])
const method = object({ id: text, purpose: text, output: text, sideEffects: { anyOf: [text, { const: false }] },
  planned: { type:'boolean' }, cleanup: { type: 'string' }, cleanupNote: text },
  ['id', 'purpose', 'output', 'sideEffects'])
export const projectTools = [
  tool('task_assets', '查找方法与用例（分页 page.next）。',
    { binding, query: text, id: text, offset:{type:'integer',minimum:0}, limit:{type:'integer',minimum:1,maximum:100} }, ['binding'], true),
  tool('task_start', '建任务并返回资产提示；files 仅列授权实现。',
    { binding, title: text, autoBackfill:{type:'boolean'}, files: strings, checks: { type: 'array', items: check }, methods: { type: 'array', items: method } },
    ['binding', 'title', 'files', 'checks']),
  tool('task_get', '读取任务（唯一任务可省 id）；repair 返回续接计划。', { binding, id: text, ifNoneMatch }, ['binding'], true),
  tool('task_characterize', '零测试任务特征保护。',
    taskRef, ['binding','id','revision']),
  tool('task_probe','复核已通过补测的变异效果。',
    {...taskRef,test:text,limit:{type:'integer',minimum:1,maximum:8},budgetMs:{type:'integer',minimum:100,maximum:30000}},
    ['binding','id','revision','test']),
  tool('task_backfill','L3 补测：args+expected 或 matrix。',
    { ...taskRef, test: text, file: text, method: text, args: { type: 'array', items: {} }, expected: {}, via: text,
      matrix:object({auto:{type:'boolean'},exhaustive:{type:'boolean'},examples:{type:'array',maxItems:64,items:{type:'array',minItems:2,maxItems:2}},
        ranges:{type:'array',maxItems:8,items:object({args:{type:'array'},index:{type:'integer'},max:{type:'integer'},
          bands:{type:'array'},points:{type:'array'}},['args','index','max','bands'])}}),
      previewOnly: { type: 'boolean' }, ...exampleTypes },
    ['binding', 'id', 'revision', 'test', 'file', 'method']),
  tool('task_correct_test', 'L3 纠错未通过生成用例并复验。',
    { ...taskRef, file: text, decode: strings, fromPlan:{type:'boolean'}, reason: text, ...exampleTypes },
    ['binding', 'id', 'revision', 'file', 'reason']),
  tool('task_verify', '完整验收（唯一任务可省 id）。',
    { ...taskRef, matrix:{type:'object'}, reuseRunId:text, requestId:{type:'string',minLength:1,maxLength:100} }, ['binding']),
  tool('task_repair', 'repairable 下修补丁（单处或 edits 1..8）并复验。',
    { ...taskRef, failure: text, file: text, before: text, after: text, reason: text,
      edits:{type:'array',minItems:1,maxItems:8,items:object({file:text,before:text,after:text},['file','before','after'])},
      requestId:{type:'string',minLength:1,maxLength:100} },
    ['binding', 'id', 'revision', 'reason']),
  { ...tool('project_overview', '获取 binding、能力与最近结论。', { binding, ifNoneMatch }, [], true),
    _meta: {
      ui: { resourceUri, surface: 'project', visibility: ['model', 'app'] },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '项目测试' },
          { type: 'global', title: '项目测试' },
        ],
      },
    } },
  tool('settings_get', '读取配置、版本与变更。', { binding }, ['binding'], true),
  tool('settings_update', '更新配置（null 恢复继承）。',
    { ...write, patch: object(patchFields) }, ['binding', 'revision', 'operationId', 'patch']),
  tool('settings_revert', '撤销指定作用域最近一次变更。', { ...write, changeId: { type: 'string' } },
    ['binding', 'revision', 'operationId', 'changeId']),
  tool('runs_list', '分页读取运行记录。', { binding, offset: { type: 'integer' }, limit: { type: 'integer' },
    module: { type: 'string' }, from: { type: 'integer' }, until: { type: 'integer' },
    decision: { enum: ['pass', 'block', 'unevaluated'] }, sessionOnly: { type: 'boolean' } }, ['binding'], true),
  tool('run_detail', '读取运行策略、失败与证据。', { binding, id: { type: 'string' } }, ['binding', 'id'], true),
  tool('project_run', '完整运行；delivery 轻量交付检查，feedbackOnly 局部反馈。',
    { binding, once: object(fields), feedbackOnly:{type:'boolean'}, delivery:{type:'boolean'} }, ['binding']),
  tool('baseline_prepare', '在干净提交上建立修改前保护基线。',
    { binding, requirement: { type: 'string', maxLength: 500 } }, ['binding']),
  tool('run_review', '按用户反馈复核运行结果。',
    { binding, id: { type: 'string' }, verdict: { enum: ['confirmed', 'false-block', 'missed', 'false-green'] },
      note: { type: 'string', maxLength: 500 } }, ['binding', 'id', 'verdict']),
  tool('project_resume', '后台完整复验最近超时/待复验运行。',
    { binding, id: { type: 'string' } }, ['binding', 'id']),
  tool('project_settings', '兼容旧面板，保存自动修复偏好。', {
    binding, revision: { type: ['integer', 'string'] }, autoRepair: { type: 'boolean' },
  }, ['binding', 'revision', 'autoRepair']),
  tool('l5_assets', 'L5 缺陷与候选资产闭环。', {
    binding, action: { enum: ['summary', 'report_defect', 'propose', 'verify', 'apply', 'revert'] },
    runId: text, defectId: text, candidateId: text, auditId: text,
    kind: { enum: ['regression-test', 'selection-rule', 'shared-method'] },
    summary: text, behavior: text, module: text, failureSignature: text, source: text,
    bugCommit: text, fixedCommit: text, file: text, testName: text, content: text,
    symbol: text, targets: strings, historyCases: { type: 'array', items: { type: 'object' } }, note: text,
  }, ['binding', 'action']),
  tool('gate_model', '独立门禁分析模型配置与调用。', {
    binding, action: { enum: ['get', 'configure', 'test_connection', 'analyze'] },
    scope: { enum: ['project', 'global'] }, enabled: { type: 'boolean' },
    provider: { enum: ['openai-compatible', 'anthropic', 'gemini', 'custom-bearer'] },
    authMode: { enum: ['api-key', 'env', 'authorized-host'] },
    baseUrl: text, model: text, apiKey: text, apiKeyEnv: text, clearApiKey: { type: 'boolean' },
    dataScope: { enum: ['summary-only', 'diff-and-errors'] },
    maxCallsPerDay: { type: 'integer' }, timeoutMs: { type: 'integer' }, maxOutputTokens: { type: 'integer' },
    runId: text, defectId: text, prompt: text,
  }, ['binding', 'action']),
]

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
function resume(root, session, id) {
  const last = listRuns(root, { limit: 1 }).items[0]
  if (!last || last.id !== id || last.module !== '.' || !last.pending || last.trigger === 'background' ||
      !/(?:-timeout|^retry-pending)$/.test(last.reason)) throw Error('只能复验最近超时或待复验的项目根目录运行')
  if (background.get(root)?.active) return background.get(root)
  const job = { active: true, parentRunId: id }
  const worker = new Worker(new URL('../lib/background.mjs', import.meta.url), {
    workerData: { root, session, id }, execArgv: [] })
  background.set(root, job)
  worker.once('message', result => {
    if (!result.runId) job.error = '后台验证未能生成记录：' + result.reason
  })
  worker.once('error', error => { job.error = error.message })
  worker.once('exit', code => {
    job.active = false
    if (code && !job.error) job.error = '后台验证中断'
    if (!job.error) background.delete(root)
  })
  return job
}

export function createProjectService(session = hostSession(), {defaultView = 'full'} = {}) {
  let projects = []
  function bind(paths) {
    clearDeliveryCache()
    clearAssetCache()
    const roots = new Set()
    for (const p of paths) {
      if (!p || !path.isAbsolute(p)) continue
      try {
        if (fs.statSync(p).isDirectory()) roots.add(fs.realpathSync.native(p))
      } catch { /* 仅绑定可用的本地根 */ }
    }
    projects = [...roots].map(root => ({ root, name: path.basename(root) || root, binding: randomUUID() }))
  }

  function invoke(name, args) {
    const tool = projectTools.find(t => t.name === name)
    const schema = tool?.inputSchema
    if (!schema) throw Error('只能使用宿主提供的工作区绑定与声明的字段')
    if (Object.keys(args).some(k => !Object.hasOwn(schema.properties, k))) {
      if (name.startsWith('task_')) refuse('unexpected-fields', '只能使用宿主提供的工作区绑定与声明的字段。请对照工具参数表重新提交。',
        'review-fields', name, { allowed: Object.keys(schema.properties) })
      throw Error('只能使用宿主提供的工作区绑定与声明的字段')
    }
    const autoVerify=name==='task_verify' && implicitTask(name,args)
    const required = name==='task_get' && projects.length===1 ? []
      : name==='task_verify' && !autoVerify ? ['binding','id','revision']
      : name==='task_correct_test' && args.fromPlan!==true ? [...schema.required,'decode']
      : name==='task_backfill' && args.matrix===undefined ? [...schema.required,'args','expected']
      : name==='task_repair' && args.edits===undefined ? [...schema.required,'before','after'] : schema.required
    const missing = required.find(k => args[k] === undefined)
    if (missing === 'binding') refuse('missing-field', '缺少参数 binding。请传入 task_get 或 project_overview 返回的 binding。',
      'get-binding', 'project_overview', { required })
    if (missing && name.startsWith('task_')) refuse('missing-field', '缺少参数 ' + missing,
      'review-fields', name, { required })
    if (missing) throw Error('缺少参数 ' + missing)
    const implicit = args.binding === undefined && projects.length === 1 && tool.annotations.readOnlyHint
    const project = implicit ? projects[0] : projects.find(p => p.binding === args.binding)
    if (!project) {
      if (name !== 'project_overview' || args.binding !== undefined) throw Error('工作区绑定已失效，请重新打开控制台')
      return { projects, message: projects.length ? '请选择当前项目' : '尚未绑定本地项目，已禁用写入' }
    }
    const { root } = project
    if (implicit) args = {...args,binding:project.binding}
    if (fs.realpathSync.native(root) !== root) throw Error('项目路径已变化')
    const compact = (args.view ?? defaultView) === 'compact'
    if (args.view !== undefined && !schema.properties.view.enum.includes(args.view)) throw Error('不支持的 view 参数')
    if (args.ifNoneMatch !== undefined && (!compact || typeof args.ifNoneMatch !== 'string' || !/^[a-f0-9]{32}$/.test(args.ifNoneMatch))) {
      throw Error('ifNoneMatch 仅接受 compact 返回的 etag')
    }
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
      if (args.action === 'summary') return l5Summary(root)
      if (args.action === 'report_defect') return reportDefect(root, args)
      if (args.action === 'propose') return proposeCandidate(root, args)
      if (args.action === 'verify') return verifyCandidate(root, args.candidateId)
      if (args.action === 'apply') {
        const cfg = settingsFor(root, session)
        const runner = detect(root)?.runner || null
        const baseline = protectionFor(root)
        const cap = capabilities(cfg.values, !!runner, !!baseline && baseline.runner === runner, cfg.layers)
        return applyCandidate(root, session, args.candidateId, { capLevel: cap.level })
      }
      if (args.action === 'revert') return revertAsset(root, args.auditId || args.candidateId)
      throw Error('未知 l5_assets action：' + args.action)
    }
    if (name === 'gate_model') {
      if (args.action === 'get') return gateModelConfig(root)
      if (args.action === 'configure') {
        const { binding: _b, action: _a, ...patch } = args
        return configureGateModel(root, patch)
      }
      if (args.action === 'test_connection') return testGateModelConnection(root)
      if (args.action === 'analyze') return analyzeWithGateModel(root, { runId: args.runId, defectId: args.defectId, prompt: args.prompt })
      throw Error('未知 gate_model action：' + args.action)
    }
    if (name === 'project_resume') return resume(root, session, args.id)
    if (name === 'baseline_prepare') return runGate(root, { prepare: true, session, requirement: args.requirement })
    if (name === 'project_run') {
      if (args.feedbackOnly !== undefined && typeof args.feedbackOnly !== 'boolean') throw Error('feedbackOnly 必须是布尔值')
      if (args.delivery !== undefined && typeof args.delivery !== 'boolean') throw Error('delivery 必须是布尔值')
      if (args.delivery && args.feedbackOnly) throw Error('交付与局部反馈不能同时请求')
      const result = runGate(root, { force:true, full:!args.feedbackOnly, feedbackOnly:args.feedbackOnly, delivery:args.delivery, session, once:args.once })
      return compact ? compactRun(result) : result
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
    const config = settingsFor(root, session, {}, !brief)
    const runner = detect(root)?.runner || null
    const baseline = protectionFor(root)
    config.capabilities = capabilities(config.values, !!runner, !!baseline && baseline.runner === runner, config.layers)
    config.runner = runner
    if (name === 'settings_get') return { project, ...config, sessionAvailable: !!session }
    const window = listRuns(root, { limit: brief ? 1 : 50 })
    const runs = window.items.length > 10 ? listRuns(root) : window
    const protection = baseline && { id: baseline.id, at: baseline.at, commit: baseline.commit, requirement: baseline.requirement,
      total: baseline.total, failing: baseline.failing.length, skipped: baseline.skipped }
    if (brief) {
      const value = compactOverview({project,...config,protection,task:recentTask(root,session),
        lastRun:runs.items[0] || legacy(root,'last-run.json'),background:background.get(root) || null,
        message:runs.unreadable ? '部分历史记录无法读取。' : ''})
      return conditional({...value,deliveryMode:config.values.deliveryMode},args,project.binding)
    }
    const old = !config.changes.project.length && legacy(root, 'preview.json')
    return { project, ...config, change, runs, sessionAvailable: !!session, quality: qualitySummary(window), taskFlow: taskFlow(root),
      l5: l5Summary(root), gateModel: gateModelConfig(root),
      host: detectHost(process.env, { surface: 'mcp-stdio', session }),
      protection, background: background.get(root) || null, task: recentTask(root, session),
      autoRepair: old?.autoRepair ?? config.values.autoRepair,
      lastRun: runs.items[0] || legacy(root, 'last-run.json'),
      message: change ? '设置已保存，下次调度生效。' : runs.unreadable ? '部分历史记录无法读取。' : '' }
  }
  function call(name, args = {}) {
    const project = projects.find(p => p.binding === args.binding)
    return trackTask(project, session, name, args, () => invoke(name, args))
  }
  return { bind, call }
}
