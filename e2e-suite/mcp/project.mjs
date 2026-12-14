import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { callTask, recentTask } from '../lib/tasks.mjs'
import { runGate, stateFor, detect } from '../lib/gate-core.mjs'
import { refuse } from '../lib/task-guidance.mjs'
import { trackTask, taskFlow } from '../lib/task-flow.mjs'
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
  return { name, description, inputSchema: object(properties, required), annotations: { readOnlyHint: readOnly } }
}

const text = { type: 'string' }
const strings = { type: 'array', items: text }
const taskRef = { binding, id: text, revision: { type: 'integer' } }
const jsonType = { enum: ['array', 'object', 'null', 'number', 'string', 'boolean'] }
const exampleTypes = { argTypes: { type: 'array', items: jsonType }, expectedType: jsonType,
  literalStrings: { ...strings, description: '有意保留为字符串的 JSON Pointer 列表，例如 /args/0 或 /expected' } }
const check = object({ behavior: text, test: text }, ['behavior', 'test'])
const method = object({ id: text, purpose: text, output: text, sideEffects: { anyOf: [text, { const: false }] },
  planned: { type:'boolean', description:'仅新增方法填 true。用已授权且存在的实现文件#新符号，实际实现并通过完整验证后才登记为已验证。' },
  cleanup: { type: 'string', description: '清理用例的准确 ID，必须已存在或在 checks 中声明' }, cleanupNote: text },
  ['id', 'purpose', 'output', 'sideEffects'])
export const projectTools = [
  tool('task_assets', '查找完整方法 ID、测试文件和推荐新文件路径。query 可填符号或文件名。带任务 id 可查 guidance 及冻结文件。调用方为静态候选。', { binding, query: text, id: text }, ['binding'], true),
  tool('task_start', '改动前建立任务。先查 task_assets。checks 填行为和用例名，files 仅列获准修复的实现。会完整验证。空项目先加特征测试并调用 task_characterize。',
    { binding, title: text, files: strings, checks: { type: 'array', items: check }, methods: { type: 'array', items: method } },
    ['binding', 'title', 'files', 'checks']),
  tool('task_get', '读取最新版本、需求、保护、预算和历史。guidance 给出冻结文件、纯函数 ID、可补条件和新测试文件建议。', { binding, id: text }, ['binding', 'id'], true),
  tool('task_characterize', '仅用于零测试受限任务。在未改动的旧实现上执行新写的特征测试。全部通过后保护这些用例，不得把新需求当作历史行为。',
    taskRef, ['binding','id','revision']),
  tool('task_backfill', 'L3 补测。args 中直接传入原生数组、对象等，禁止逐项 JSON.stringify。previewOnly 可预览。遇到 ambiguous-json 按路径重发，确认字面字符串用 literalStrings。',
    { ...taskRef, test: { ...text, description: 'guidance.eligibleChecks 中的用例 ID' },
      file: { ...text, description: '对应 recommendation 的新测试文件路径，禁止追加到旧文件或填实现文件' },
      method: { ...text, description: 'guidance.methodIds 中的完整 文件#符号' }, args: { type: 'array', items: {} }, expected: {},
      previewOnly: { type: 'boolean' }, ...exampleTypes },
    ['binding', 'id', 'revision', 'test', 'file', 'method', 'args', 'expected']),
  tool('task_correct_test', 'L3 仅纠正本任务尚未通过的生成用例。decode 指定重复编码的参数位置，例如 ["/args/0"]。保持断言和预期不变，自动严格复验。',
    { ...taskRef, file: text, decode: strings, reason: text, ...exampleTypes },
    ['binding', 'id', 'revision', 'file', 'decode', 'reason']),
  tool('task_verify', '严格运行完整测试，对照任务需求与原有保护。以任务状态和运行证据共同判断验收。',
    taskRef, ['binding', 'id', 'revision']),
  tool('task_repair', '仅在任务 repairable 时，应用当前会话针对关联失败的单处实现补丁并立即全量复验。不可改测试、放宽验收或修复无关问题。',
    { ...taskRef, failure: text, file: text, before: text, after: text, reason: text },
    ['binding', 'id', 'revision', 'failure', 'file', 'before', 'after', 'reason']),
  { ...tool('project_overview', '打开项目控制台。读取配置、生效来源、可用能力和最近运行，多根时按 binding 选择。', { binding }, [], true),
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
  tool('project_run', '用户要求立即验证时运行完整测试入口。once 只覆盖本次运行。', { binding, once: object(fields) }, ['binding']),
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

export function createProjectService(session = hostSession()) {
  let projects = []
  function bind(paths) {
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
    const schema = projectTools.find(t => t.name === name)?.inputSchema
    if (!schema) throw Error('只能使用宿主提供的工作区绑定与声明的字段')
    if (Object.keys(args).some(k => !Object.hasOwn(schema.properties, k))) {
      if (name.startsWith('task_')) refuse('unexpected-fields', '只能使用宿主提供的工作区绑定与声明的字段。请对照工具参数表重新提交。',
        'review-fields', name, { allowed: Object.keys(schema.properties) })
      throw Error('只能使用宿主提供的工作区绑定与声明的字段')
    }
    const missing = schema.required.find(k => args[k] === undefined)
    if (missing && name.startsWith('task_')) refuse('missing-field', '缺少参数 ' + missing,
      'review-fields', name, { required: schema.required })
    if (missing) throw Error('缺少参数 ' + missing)
    const project = projects.find(p => p.binding === args.binding)
      || (name === 'project_overview' && args.binding === undefined && projects.length === 1 ? projects[0] : null)
    if (!project) {
      if (name !== 'project_overview' || args.binding !== undefined) throw Error('工作区绑定已失效，请重新打开控制台')
      return { projects, message: projects.length ? '请选择当前项目' : '尚未绑定本地项目，已禁用写入' }
    }
    const { root } = project
    if (fs.realpathSync.native(root) !== root) throw Error('项目路径已变化')
    if (name.startsWith('task_')) return callTask(root, session, name, args)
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
    if (name === 'project_run') return runGate(root, { force: true, full: true, session, once: args.once })

    let change
    if (name === 'settings_update' || name === 'settings_revert') change = changeSettings(root, session, args)
    if (name === 'project_settings') {
      const config = settingsFor(root, session)
      const old = legacy(root, 'preview.json')
      const oldVersion = !config.changes.project.length && args.revision === (old?.revision ?? 0)
      change = changeSettings(root, session, { revision: oldVersion ? config.revision : args.revision,
        operationId: randomUUID(), patch: { autoRepair: args.autoRepair } })
    }
    const config = settingsFor(root, session, {}, true)
    const runner = detect(root)?.runner || null
    const baseline = protectionFor(root)
    config.capabilities = capabilities(config.values, !!runner, !!baseline && baseline.runner === runner, config.layers)
    config.runner = runner
    if (name === 'settings_get') return { project, ...config, sessionAvailable: !!session }
    const window = listRuns(root, { limit: 50 })
    const runs = window.items.length > 10 ? listRuns(root) : window
    const protection = baseline && { id: baseline.id, at: baseline.at, commit: baseline.commit, requirement: baseline.requirement,
      total: baseline.total, failing: baseline.failing.length, skipped: baseline.skipped }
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
