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
import { capabilities, settingsFor, changeSettings, fields, hostSession, listRuns, runDetail,
  protectionFor, qualitySummary, reviewRun } from '../lib/project-store.mjs'

export const resourceUri = 'ui://e2e-suite/project.html'
export const mimeType = 'text/html;profile=mcp-app'
const binding = { type: 'string', description: '从 project_overview 获取的工作区绑定' }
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
const view = { enum:['compact','full'], description:'MCP 默认 compact，完整详情用 full' }
const repairView = {enum:['compact','full','repair'],description:'repair 返回续接所需的失败范围、预算和下一步'}
const ifNoneMatch = { type:'string',pattern:'^[a-f0-9]{32}$',description:'上次摘要的 etag，仅适用于 compact' }
const strings = { type: 'array', items: text }
const taskRef = { binding, id: text, revision: { type: 'integer' } }
const jsonType = { enum: ['array', 'object', 'null', 'number', 'string', 'boolean'] }
const exampleTypes = { argTypes: { type: 'array', items: jsonType }, expectedType: jsonType,
  literalStrings: { ...strings, description: '有意保留为字符串的 JSON Pointer 列表，例如 /args/0 或 /expected' } }
const check = object({ behavior: text, test: text, pure:{const:true,description:'显式确认唯一授权方法无副作用，省略 methods'} }, ['behavior', 'test'])
const method = object({ id: text, purpose: text, output: text, sideEffects: { anyOf: [text, { const: false }] },
  planned: { type:'boolean', description:'仅新增方法填 true。用已授权且存在的实现文件#新符号，实际实现并通过完整验证后才登记为已验证。' },
  cleanup: { type: 'string', description: '清理用例的准确 ID，必须已存在或在 checks 中声明' }, cleanupNote: text },
  ['id', 'purpose', 'output', 'sideEffects'])
export const projectTools = [
  tool('task_assets', '按需查找方法和用例，默认每类 10 条。用 page.next 作下一页 offset。带任务 id 可查冻结提示。调用方为静态候选。',
    { binding, query: text, id: text, offset:{type:'integer',minimum:0}, limit:{type:'integer',minimum:1,maximum:100} }, ['binding'], true),
  tool('task_start', '已知目标文件可直接建任务，返回 relatedAssets 和 guidance。checks 填行为和用例名，files 仅列获准修复的实现。空项目先加特征测试并调用 task_characterize。',
    { binding, title: text, autoBackfill:{type:'boolean',description:'false 关闭首验按计划补测'}, files: strings, checks: { type: 'array', items: check }, methods: { type: 'array', items: method } },
    ['binding', 'title', 'files', 'checks']),
  tool('task_get', '唯一活动任务可省 id。repair 返回绑定、文件与计划，按 files 一次读取，autoBackfill=true 时直接改实现再 task_verify。完整历史用 full。', { binding, id: text, ifNoneMatch }, ['binding'], true),
  tool('task_characterize', '仅用于零测试受限任务。在未改动的旧实现上执行新写的特征测试。全部通过后保护这些用例，不得把新需求当作历史行为。',
    taskRef, ['binding','id','revision']),
  tool('task_probe','按需复核已通过补测的变异效果，不签发验收。',
    {...taskRef,test:text,limit:{type:'integer',minimum:1,maximum:8},budgetMs:{type:'integer',minimum:100,maximum:30000}},
    ['binding','id','revision','test']),
  tool('task_backfill','L3 补测。args+expected 或 matrix。examples:[[参数数组,预期]]，ranges:[{args,index,max,bands:[[起点,预期]],points?}]。',
    { ...taskRef, test: { ...text, description: 'guidance.eligibleChecks 中的用例 ID' },
      file: { ...text, description: '对应 recommendation 的新测试文件路径，禁止追加到旧文件或填实现文件' },
      method: { ...text, description: 'guidance.methodIds 中的完整 文件#符号' }, args: { type: 'array', items: {} }, expected: {},
      via:{type:'string',description:'Node 同名直接再导出的公开入口，仅用于 matrix'},
      matrix:object({auto:{type:'boolean',description:'true 自动选深度，空规则可取验收条件如 0至9件收5元，10至20件收0元'},exhaustive:{type:'boolean',description:'仅 ranges，最多 12000 项'},examples:{type:'array',maxItems:64,items:{type:'array',minItems:2,maxItems:2}},
        ranges:{type:'array',maxItems:8,items:object({args:{type:'array'},index:{type:'integer'},max:{type:'integer'},
          bands:{type:'array'},points:{type:'array'}},['args','index','max','bands'])}}),
      previewOnly: { type: 'boolean' }, ...exampleTypes },
    ['binding', 'id', 'revision', 'test', 'file', 'method']),
  tool('task_correct_test', 'L3 从未通过的生成用例。decode 还原编码，或 fromPlan=true 按开工提交规则核对矩阵。自动严格复验。',
    { ...taskRef, file: text, decode: strings, fromPlan:{type:'boolean'}, reason: text, ...exampleTypes },
    ['binding', 'id', 'revision', 'file', 'reason']),
  tool('task_verify', '完整验收。唯一任务可省 id（带 requestId 或 reuseRunId 时须显式传 id），若传 revision 仍须匹配。计划自动补测，或带 matrix。reuseRunId 失效时重跑。',
    { ...taskRef, matrix:{type:'object',description:'唯一纯函数首次验收可合并 task_backfill 的 matrix'}, reuseRunId:text, requestId:{type:'string',minLength:1,maxLength:100,description:'可选。仅重发同一请求时复用，新复验用新值。'} }, ['binding']),
  tool('task_repair', '仅 repairable。单个关联失败或唯一授权文件可分别省略 failure 或 file。支持 edits（1 至 8 个文件）替代 file/before/after，每文件一处，统一完整复验。重发复用 requestId。',
    { ...taskRef, failure: text, file: text, before: text, after: text, reason: text,
      edits:{type:'array',minItems:1,maxItems:8,items:object({file:text,before:text,after:text},['file','before','after'])},
      requestId:{type:'string',minLength:1,maxLength:100} },
    ['binding', 'id', 'revision', 'reason']),
  { ...tool('project_overview', '取得工作区 binding、能力和最近结论。同一工作区复用 binding。设置来源和历史用 full。', { binding, ifNoneMatch }, [], true),
    _meta: { ui: { resourceUri, surface: 'project', visibility: ['model', 'app'] } } },
  tool('settings_get', '只读配置、版本号、作用域和近期变更。', { binding }, ['binding'], true),
  tool('settings_update', '按用户要求更新指定作用域。默认当前项目，字段为 null 时恢复继承。操作 ID 在重试时复用。',
    { ...write, patch: object(patchFields) }, ['binding', 'revision', 'operationId', 'patch']),
  tool('settings_revert', '撤销该作用域最近一次设置变更，传入其 id。', { ...write, changeId: { type: 'string' } },
    ['binding', 'revision', 'operationId', 'changeId']),
  tool('runs_list', '按当前项目分页读取运行记录。', { binding, offset: { type: 'integer' }, limit: { type: 'integer' },
    module: { type: 'string' }, from: { type: 'integer' }, until: { type: 'integer' },
    decision: { enum: ['pass', 'block', 'unevaluated'] }, sessionOnly: { type: 'boolean' } }, ['binding'], true),
  tool('run_detail', '查看运行时策略、失败用例和每次尝试的证据。', { binding, id: { type: 'string' } }, ['binding', 'id'], true),
  tool('project_run', '默认完整运行。delivery 检查已有保护与新增测试，不能替代任务。feedbackOnly 仅用于开发反馈。',
    { binding, once: object(fields), feedbackOnly:{type:'boolean'}, delivery:{type:'boolean'} }, ['binding']),
  tool('baseline_prepare', '改动前在干净的 Git 提交上运行完整 Node 或 pytest 测试，保存保护基线。已有基线不会被覆盖。',
    { binding, requirement: { type: 'string', maxLength: 500 } }, ['binding']),
  tool('run_review', '按用户明确反馈复核某次运行。拦截可标记确认或误拦，漏测和假绿按实际报告记录。',
    { binding, id: { type: 'string' }, verdict: { enum: ['confirmed', 'false-block', 'missed', 'false-green'] },
      note: { type: 'string', maxLength: 500 } }, ['binding', 'id', 'verdict']),
  tool('project_resume', '用户要求时对最近超时或待复验的项目根目录在后台重新完整检查当前代码。结果另存，不替代原始证据。',
    { binding, id: { type: 'string' } }, ['binding', 'id']),
  tool('project_settings', '兼容旧面板，仅保存自动修复偏好。', {
    binding, revision: { type: ['integer', 'string'] }, autoRepair: { type: 'boolean' },
  }, ['binding', 'revision', 'autoRepair']),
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
    if (missing === 'binding') refuse('missing-field', '缺少参数 binding。请先调用 project_overview 获取当前工作区的 binding。',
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
    if (name === 'run_review') return reviewRun(root, args.id, args.verdict, args.note)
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
