import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { recentFailures } from '../lib/history-impact.mjs'
import { fileURLToPath } from 'node:url'
import { callTask, recentTask, recentTaskList, implicitTask } from '../lib/tasks.mjs'
import { detect } from '../lib/runner-detect.mjs'
import { isProjectAnchor } from '../lib/gate-namespace.mjs'
import { status } from '../lib/gate-state.mjs'
import { readAutoBaselineState, PROTECTED_RUNNERS, ensureAutoBaseline } from '../lib/auto-baseline.mjs'
import { discoverFamily, buildPlan } from '../lib/family.mjs'
import { modulesConfig } from '../lib/modules-store.mjs'
import { refuse } from '../lib/task-guidance.mjs'
import { trackTask, taskFlow } from '../lib/task-flow.mjs'
import { clearDeliveryCache } from '../lib/delivery.mjs'
import { clearAssetCache } from '../lib/task-assets.mjs'
import { compactOverview, compactTask, conditional } from '../lib/compact.mjs'
import { gateModelConfig } from '../lib/gate-model.mjs'
import { detectHost } from '../lib/host-compat.mjs'
import { capabilities, settingsFor, changeSettings, fields, UNLIMITED_BUDGET_MS, listRuns, runDetail, protectionFor, qualitySummary, reviewRun, readRunningProgress } from '../lib/project-store.mjs'
import { stateFor, hostSession } from '../lib/store-primitives.mjs'
import { resourceUri, mimeType, projectTools, projectAppTools } from './tool-schemas.mjs'
import { handleGlobalModulesManage, handleModulesManage } from './modules-handler.mjs'
import { getCurrentChannel } from '../lib/plugin-channel.mjs'
import { listTestCases, testCaseDetail } from './test-cases-view.mjs'
import { handleQaAssist, handleGateModel } from './qa-model-handler.mjs'
import { getQaStatus } from '../lib/qa-assistant.mjs'
import { background, resume, clearBackgroundError, terminateBackground, handleBaselinePrepare, handleProjectRun, handleProjectReset } from './baseline-run-handler.mjs'

export { resourceUri, mimeType, projectTools, projectAppTools, clearBackgroundError, terminateBackground, listTestCases, testCaseDetail }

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
      : schema.required
    const missing = required.find(k => args[k] === undefined)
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
      return handleGlobalModulesManage(args, hostInfo, hostOptions.surface)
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
      return compact && name !== 'task_assets' && name !== 'task_get' ? compactTask(name,result) : result
    }
    if (name === 'runs_list') {
      if (args.sessionOnly !== undefined && typeof args.sessionOnly !== 'boolean') throw Error('sessionOnly 必须是布尔值')
      if (args.decision !== undefined && !['pass', 'block', 'unevaluated'].includes(args.decision)) throw Error('未知判定')
      if (args.sessionOnly && !session) throw Error('当前宿主未提供会话标识')
      return listRuns(root, { ...args, session: args.sessionOnly ? session : undefined })
    }
    if (name === 'run_detail') return runDetail(root, args.id)
    if (name === 'run_review') {
      return reviewRun(root, args.id, args.verdict, args.note)
    }
    if (name === 'modules_manage') return handleModulesManage(root, args, { hostInfo, surface: hostOptions.surface, background })
    if (name === 'qa_assist') return handleQaAssist(root, args)
    if (name === 'gate_model') return handleGateModel(root, args, { surface: hostOptions.surface })
    if (name === 'project_resume') return resume(root, session, args.id)
    if (name === 'project_reset') return handleProjectReset(root, project, () => invoke('project_overview', { binding: project.binding, view: 'full' }))
    if (name === 'baseline_prepare') return handleBaselinePrepare(root, session, args)
    if (name === 'project_run') return handleProjectRun(root, session, args, { compact, refreshPage: () => invoke('project_overview', { binding: project.binding, view: 'full' }) })

    let change
    if (name === 'settings_update' || name === 'settings_revert') change = changeSettings(root, session, args)
    const brief = compact && name === 'project_overview'
    const warnings = []
    const config = settingsFor(root, session, {}, !brief)
    const detectedPlan = detect(root)
    const runner = detectedPlan?.runner || null
    let baseline = null
    try { baseline = protectionFor(root) }
    catch (e) { warnings.push('保护基线读取失败：' + e.message) }
    config.capabilities = capabilities(config.values, !!runner, !!baseline && baseline.runner === runner)
    config.runner = runner
    if (name === 'settings_get') return { project, ...config }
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
    if (!baseline && config.values.autoBaseline !== false &&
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
      return conditional({...value,gateMode:config.values.gateMode},args,project.binding)
    }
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
    return { project, ...config, change, runs, quality: qualitySummary(window),
      reasonBreakdown,
      timeline: window.items.map(({id,at,decision,testResult,pending,durationMs}) => ({id,at,decision,testResult,pending,durationMs})), taskFlow: taskFlow(root),
      gateModel, gateStatus, family, modules, qa,
      channelInfo: { channel: getCurrentChannel() },
      host: hostInfo(), buildId:runtimeBuild(), serverVersion: '1.6.4', recentFailures:recentFailures(observed,baseline?.id),
      protection, background: activeBackground, liveProgress: readRunningProgress(root), autoBaseline, task,
      lastRun: runs.items[0] || legacy(root, 'last-run.json'),
      message: change ? '设置已保存，下次调度生效。' : warnings.join('；') }
  }
  function call(name, args = {}) {
    const project = byBinding.get(args.binding)
    return trackTask(project, session, name, args, () => invoke(name, args))
  }
  return { bind, bindExact, resolveProject, call, clearBackgroundError, terminateBackground, getBackground: root => background.get(root) || null }
}
