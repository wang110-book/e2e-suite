import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { stateFor } from '../lib/gate-core.mjs'

export const resourceUri = 'ui://e2e-suite/project.html'
export const mimeType = 'text/html;profile=mcp-app'
const binding = { type: 'string', description: '从 project_overview 取得的当前工作区绑定' }
export const projectTools = [
  {
    name: 'project_overview',
    description: '打开当前项目的测试控制台，查看最近运行和自动修复偏好（预览）。多根时按返回的 binding 选择项目。只读。',
    inputSchema: { type: 'object', properties: { binding }, additionalProperties: false },
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri, surface: 'project', visibility: ['model', 'app'] } },
  },
  {
    name: 'project_settings',
    description: '仅在用户要求时修改当前项目的自动修复预览偏好。仅保存在本机临时目录，不会启动或执行修复。',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['binding', 'revision', 'autoRepair'],
      properties: { binding, revision: { type: 'integer', minimum: 0 }, autoRepair: { type: 'boolean' } },
    },
  },
]

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e }
}

function readPreference(st) {
  const value = readJson(path.join(st.stateDir, 'preview.json'), { revision: 0, autoRepair: false })
  if (!Number.isSafeInteger(value.revision) || typeof value.autoRepair !== 'boolean') throw Error('预览配置损坏')
  return value
}

// 各宿主进程共享同一项目的预览值，锁内重新校验版本，旧面板不能覆盖新值。
function save(st, { revision, autoRepair }) {
  if (!Number.isSafeInteger(revision) || typeof autoRepair !== 'boolean') throw Error('缺少配置版本或布尔值')
  fs.mkdirSync(st.stateDir, { recursive: true })
  const file = path.join(st.stateDir, 'preview.json')
  const lock = file + '.lock'
  const fd = fs.openSync(lock, 'wx')
  try {
    if (readPreference(st).revision !== revision) throw Error('设置已变化，请刷新后重试')
    const updated = { autoRepair, revision: revision + 1 }
    fs.writeFileSync(file + '.tmp', JSON.stringify(updated))
    fs.renameSync(file + '.tmp', file)
    return updated
  } finally {
    fs.closeSync(fd)
    fs.unlinkSync(lock)
  }
}

export function fromRoots(roots) {
  return roots.flatMap(root => {
    try { return [fileURLToPath(root?.uri)] } catch { return [] }
  })
}

export function createProjectService() {
  let projects = []
  function bind(paths) {
    const roots = new Set()
    for (const p of paths) {
      if (!p || !path.isAbsolute(p)) continue
      try {
        if (fs.statSync(p).isDirectory()) roots.add(fs.realpathSync.native(p))
      } catch { /* 缺失的根不允许作为写入目标 */ }
    }
    projects = [...roots].map(root => ({ root, name: path.basename(root) || root, binding: randomUUID() }))
  }
  function call(name, args = {}) {
    const write = name === 'project_settings'
    const keys = write ? ['binding', 'revision', 'autoRepair'] : ['binding']
    if (Object.keys(args).some(key => !keys.includes(key))) throw Error('只能使用宿主提供的工作区绑定')
    const project = projects.find(p => p.binding === args.binding)
      || (!write && args.binding === undefined && projects.length === 1 ? projects[0] : null)
    if (!project) {
      if (write || args.binding !== undefined) throw Error('工作区绑定已失效，请重新打开控制台')
      return { projects, message: projects.length ? '请选择当前项目' : '尚未绑定本地项目，已禁用写入' }
    }
    if (fs.realpathSync.native(project.root) !== project.root) throw Error('项目路径已变化')
    const st = stateFor(project.root)
    let lastRun = null
    try { lastRun = readJson(st.lastRunPath, null) } catch { /* 并发更新或旧记录损坏时，仍可访问配置 */ }
    const preferences = write ? save(st, args) : readPreference(st)
    return { project, ...preferences, lastRun, preview: true,
      message: (write ? '已保存到本项目的临时预览配置。' : '') + '自动修复尚未接入，不会修改代码。' }
  }
  return { bind, call }
}
