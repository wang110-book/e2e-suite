import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runGate, stateFor, detect } from '../lib/gate-core.mjs'
import { capabilities, settingsFor, changeSettings, fields, hostSession, listRuns, runDetail } from '../lib/project-store.mjs'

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

export const projectTools = [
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

  function call(name, args = {}) {
    const schema = projectTools.find(t => t.name === name)?.inputSchema
    if (!schema || Object.keys(args).some(k => !Object.hasOwn(schema.properties, k))) throw Error('只能使用宿主提供的工作区绑定与声明的字段')
    const missing = schema.required.find(k => args[k] === undefined)
    if (missing) throw Error('缺少参数 ' + missing)
    const project = projects.find(p => p.binding === args.binding)
      || (name === 'project_overview' && args.binding === undefined && projects.length === 1 ? projects[0] : null)
    if (!project) {
      if (name !== 'project_overview' || args.binding !== undefined) throw Error('工作区绑定已失效，请重新打开控制台')
      return { projects, message: projects.length ? '请选择当前项目' : '尚未绑定本地项目，已禁用写入' }
    }
    const { root } = project
    if (fs.realpathSync.native(root) !== root) throw Error('项目路径已变化')
    if (name === 'runs_list') {
      if (args.sessionOnly !== undefined && typeof args.sessionOnly !== 'boolean') throw Error('sessionOnly 必须是布尔值')
      if (args.decision !== undefined && !['pass', 'block', 'unevaluated'].includes(args.decision)) throw Error('未知判定')
      if (args.sessionOnly && !session) throw Error('当前宿主未提供会话标识')
      return listRuns(root, { ...args, session: args.sessionOnly ? session : undefined })
    }
    if (name === 'run_detail') return runDetail(root, args.id)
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
    config.capabilities = capabilities(config.values, !!runner)
    config.runner = runner
    if (name === 'settings_get') return { project, ...config, sessionAvailable: !!session }
    const runs = listRuns(root)
    const old = !config.changes.project.length && legacy(root, 'preview.json')
    return { project, ...config, change, runs, sessionAvailable: !!session,
      autoRepair: old?.autoRepair ?? config.values.autoRepair,
      lastRun: runs.items[0] || legacy(root, 'last-run.json'),
      message: change ? '设置已保存，下次调度生效。' : runs.unreadable ? '部分历史记录无法读取。' : '' }
  }
  return { bind, call }
}
