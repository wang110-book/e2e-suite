/**
 * e2e-suite MCP runtime — 共享协议分发核心，供 stdio (server.mjs) 与 Streamable HTTP (http-server.mjs) 复用。
 * 保持零外部依赖；ChatGPT Skybridge 所需的 _meta 字段仅在 wire 序列化时浅克隆追加，不修改 projectTools 导出。
 */
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fork, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createProjectService, projectTools, projectAppTools, resourceUri, mimeType, fromRoots } from './project.mjs'
import { clearDeliveryCache } from '../lib/delivery.mjs'
import { clearAssetCache } from '../lib/task-assets.mjs'
import { hostSession, clearRunningProgress, readRunningProgress } from '../lib/project-store.mjs'
import { batchFeedback } from '../lib/feedback.mjs'
import { findRoot, status, reset, stateFor } from '../lib/gate-core.mjs'
import { getGitStatusAsync, invalidateGitStatusCache } from '../lib/git-status-cache.mjs'
import { discoverFamily, buildPlan, readSkillContent } from '../lib/family.mjs'
import { resolveGoalDrift } from '../lib/qa-assistant.mjs'
import { isToolEnabled, packForTool, TOOL_PACK_LABELS } from '../lib/modules-store.mjs'
import { detectHost } from '../lib/host-compat.mjs'
import { pickFolder } from './folder-picker.mjs'
import { recentChoices } from './antigravity-projects.mjs'

export const SERVER = { name: 'e2e-suite', version: '1.4.9' }
export const CHATGPT_MIME_TYPE = 'text/html+skybridge'

const EXTRA_TOOLS = [
  {
    name: 'test_gate_status',
    description: '只读查询测试门禁状态（测试栈、脏文件、基线、绿史、日志尾部）。',
    inputSchema: { type: 'object', properties: { project_root: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'test_gate_run',
    description: '运行门禁判定（更新绿史，不改保护基线；查询用 test_gate_status）。',
    inputSchema: { type: 'object', properties: { project_root: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'test_gate_reset',
    description: '重置基线/绿史（旧基线自动归档，仅用户明确要求时用）。',
    inputSchema: { type: 'object', properties: { project_root: { type: 'string' }, reason: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'family_skills',
    description: '发现测试技能家族成员并返回拓扑编排计划；传入 skill 可按需读取单个已开启技能的正文。',
    inputSchema: {
      type: 'object',
      properties: {
        project_root: { type: 'string' },
        phase: { type: 'string', enum: ['env', 'design', 'exec', 'assert', 'report', 'custom'] },
        skill: { type: 'string' },
        include_disabled: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
]

const TOOLS = [...projectTools, ...EXTRA_TOOLS]
const DAILY_TOOLS = new Set(['project_overview', 'baseline_prepare', 'project_run', 'task_start', 'task_get', 'task_verify', 'run_detail'])
const WORKER_TOOLS = new Set([
  'project_run', 'baseline_prepare', 'test_gate_run',
  'task_start', 'task_verify', 'task_characterize', 'task_repair',
  'task_backfill', 'task_correct_test', 'task_probe',
])
const PICKER_TOOL = {
  name: 'project_pick_folder', description: '打开本机文件夹选择器，需用户亲自选择。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  _meta: { ui: { visibility: ['app'] } },
}
const RECENT_TOOL = {
  name: 'project_recent', description: '在项目面板中列出 Antigravity 已保存的本地项目。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true }, _meta: { ui: { visibility: ['app'] } },
}
const CHATGPT_UI_META = {
  ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } },
  'openai/widgetPrefersBorder': true,
  'openai/widgetCSP': { connect_domains: [], resource_domains: [] },
}

function safeRealpath(dir) {
  const resolved = path.resolve(dir)
  try { return fs.realpathSync.native(resolved) } catch { return resolved }
}

function isInsideRoot(allowed, target) {
  const a = process.platform === 'win32' ? allowed.toLowerCase() : allowed
  const t = process.platform === 'win32' ? target.toLowerCase() : target
  const rel = path.relative(a, t)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function shouldUseWorker(name, args) {
  return WORKER_TOOLS.has(name) ||
    (name === 'l5_assets' && ['verify', 'propose_and_verify'].includes(args?.action)) ||
    (name === 'qa_assist' && ['diagnose', 'auto_draft_l5'].includes(args?.action)) ||
    (name === 'modules_manage' && args?.action === 'skill_review')
}

function decorateToolForChatGpt(tool, isAppOnly) {
  const meta = { ...(tool._meta || {}), 'openai/widgetAccessible': true }
  if (tool.name === 'project_overview') {
    meta['openai/outputTemplate'] = resourceUri
    meta['openai/toolInvocation/invoking'] = '正在读取测试门禁状态…'
    meta['openai/toolInvocation/invoked'] = '已加载测试门禁控制台'
  }
  if (isAppOnly) meta['openai/visibility'] = 'private'
  return { ...tool, _meta: meta }
}

export function createMcpRuntime(options = {}) {
  const env = options.env || process.env
  const surface = options.surface || 'mcp-stdio'
  const strictRoots = Boolean(options.strictRoots)
  const chatgptMode = Boolean(options.chatgptMode)
  const notify = typeof options.notify === 'function' ? options.notify : () => {}
  const serverInfo = options.serverInfo || SERVER

  const catalog = env.E2E_SUITE_TOOLSET === 'daily' ? TOOLS.filter(t => DAILY_TOOLS.has(t.name)) : TOOLS
  const hostOptions = { surface, chatgptMode }
  const projects = createProjectService(undefined, { defaultView: 'compact', hostOptions })
  const envRoot = env.ZCODE_PROJECT_DIR || env.CLAUDE_PROJECT_DIR

  const hasInitialRoots = Array.isArray(options.initialRoots)
  const allowedRoots = hasInitialRoots ? options.initialRoots.map(r => safeRealpath(r)) : []
  let roots = hasInitialRoots ? [...allowedRoots] : []
  if (hasInitialRoots) projects.bind(roots)
  else projects.bind([envRoot])

  let useRoots = false
  let pendingRoots = 0
  let awaitingRoots = false
  let picking = false
  let generation = 0
  const waiting = new Set()
  const activeWorkers = new Set()
  const recent = recentChoices()

  function isChatGptClient() {
    return Boolean(
      chatgptMode ||
      env.E2E_SUITE_HOST === 'chatgpt' ||
      env.E2E_SUITE_HOST === 'chatgpt-apps' ||
      /chatgpt|openai/i.test(hostOptions.clientName || '')
    )
  }

  function finishRoots(error) {
    awaitingRoots = false
    for (const done of waiting) done(error)
    waiting.clear()
  }

  function requestRoots(changed = true) {
    awaitingRoots = true
    if (changed) {
      roots = []
      projects.bind([])
    }
    notify({ jsonrpc: '2.0', id: 'roots-' + (++pendingRoots), method: 'roots/list' })
  }

  function canUseAppUi() {
    return detectHost(env, hostOptions).surfaces.mcpAppsUi
  }

  function canPick() {
    if (surface === 'mcp-http' || strictRoots) return false
    const host = detectHost(env, hostOptions)
    return !useRoots && !envRoot && env.E2E_SUITE_FOLDER_PICKER === '1' &&
      host.environment === 'local-desktop' && host.surfaces.mcpAppsUi
  }

  function canListRecent() {
    if (surface === 'mcp-http' || strictRoots) return false
    return canPick() && !!hostOptions.extensions?.['com.google.antigravity/ui'] &&
      env.E2E_SUITE_HOST === 'antigravity' && env.E2E_SUITE_RECENT_PROJECTS === '1'
  }

  function assertAllowedRoot(candidate) {
    if (!strictRoots) return
    const target = safeRealpath(candidate)
    if (!allowedRoots.some(allowed => isInsideRoot(allowed, target))) {
      throw Error('该目录不在允许的工作区白名单内，请通过 --root 显式授权。')
    }
  }

  function directoryList() {
    return { ...projects.call('project_overview', { view: 'projects' }), canPick: canPick(), canListRecent: canListRecent() }
  }

  async function chooseProject(args = {}) {
    if (!canPick() || !args || Object.keys(args).some(key => key !== 'choice' || !canListRecent())) {
      throw Error('请使用客户端提供的工作区')
    }
    if (picking) throw Error('请先完成已打开的文件夹选择')
    const before = generation
    picking = true
    try {
      const root = args.choice === undefined ? await pickFolder() : recent.select(args.choice)
      if (before !== generation || !canPick()) throw Error('工作区已变化，请刷新')
      if (root && !roots.includes(root)) {
        roots.push(root)
        projects.bind(roots, { workspaceBound: false })
      }
      const page = directoryList()
      return { ...page, cancelled: !root, selected: page.projects.find(p => p.root === root)?.binding }
    } finally { picking = false }
  }

  // Serialize worker tool runs per project root so two concurrent runs never race on baseline/state files.
  const rootLocks = new Map()
  const activeChildByRoot = new Map()
  function killProcessTree(child) {
    if (!child || !child.pid) return
    if (process.platform === 'win32') {
      try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 4000 }) } catch {}
    }
    if (process.platform !== 'win32') {
      try { process.kill(-child.pid,'SIGKILL'); return } catch {}
    }
    try { child.kill('SIGKILL') } catch {}
  }
  function runInToolWorker(payload, root, name) {
    const key = String(root || '')
    const runOne = () => new Promise((resolve, reject) => {
      const owner = randomUUID()
      const child = fork(fileURLToPath(new URL('./tool-worker.mjs', import.meta.url)), [], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: { ...process.env, E2E_RUN_CANCELLABLE: '1', E2E_RUN_OWNER:owner },
      })
      const entry = { child, owner, requestId:payload.args?.requestId, name, startedAt:new Date().toISOString(), cancelled: false, root: key }
      activeWorkers.add(child)
      activeChildByRoot.set(key, entry)
      let settled = false
      const finish = (fn, arg) => {
        if (settled) return
        settled = true
        activeWorkers.delete(child)
        if (activeChildByRoot.get(key) === entry) activeChildByRoot.delete(key)
        clearRunningProgress(root,owner)
        killProcessTree(child)
        fn(arg)
      }
      child.once('message', msg => {
        if (entry.cancelled) {
          finish(resolve, { cancelled: true, message: '已手动停止本次测试运行' })
          return
        }
        if (msg?.ok) {
          clearDeliveryCache()
          clearAssetCache()
          if (name === 'project_run' && root && msg.value?.runId) {
            projects.clearBackgroundError(root)
          }
          if (name === 'project_run' && root && msg.value?.page) {
            msg.value.page.background = projects.getBackground(root)
          }
          finish(resolve, msg.value)
        } else {
          const err = Error(msg?.error?.message || '工具执行失败')
          if (msg?.error?.details) err.details = msg.error.details
          finish(reject, err)
        }
      })
      child.once('error', err => {
        if (entry.cancelled) finish(resolve, { cancelled: true, message: '已手动停止本次测试运行' })
        else finish(reject, err)
      })
      child.once('exit', code => {
        if (settled) return
        if (entry.cancelled) finish(resolve, { cancelled: true, message: '已手动停止本次测试运行' })
        else finish(reject, Error(`后台工具执行进程异常退出（code ${code}）`))
      })
      child.send(payload)
    })
    const prev = rootLocks.get(key) || Promise.resolve()
    const next = prev.catch(() => {}).then(runOne)
    rootLocks.set(key, next)
    const release = () => { if (rootLocks.get(key) === next) rootLocks.delete(key) }
    next.then(release, release)
    return next
  }

  function cleanup() {
    for (const entry of activeChildByRoot.values()) {
      entry.cancelled = true
      clearRunningProgress(entry.root,entry.owner)
    }
    for (const w of activeWorkers) killProcessTree(w)
    activeWorkers.clear()
    activeChildByRoot.clear()
    projects.terminateBackground()
  }

  function listProjects(refresh) {
    if (refresh && useRoots && !waiting.size) requestRoots(false)
    if (!awaitingRoots) return directoryList()
    return new Promise((resolve, reject) => {
      const done = error => {
        clearTimeout(timer)
        waiting.delete(done)
        if (!waiting.size) awaitingRoots = false
        if (error) reject(error)
        else resolve(directoryList())
      }
      const timer = setTimeout(() => done(Error('客户端未返回项目目录，请刷新重试。')), 5000)
      waiting.add(done)
    })
  }

  function resolveRoot(args) {
    if (strictRoots) {
      if (args?.project_root) {
        assertAllowedRoot(args.project_root)
        const resolved = findRoot(args.project_root)
        assertAllowedRoot(resolved)
        return resolved
      }
      if (allowedRoots.length === 1) return allowedRoots[0]
      if (allowedRoots.length > 1) throw Error('已挂载多个工作区，请指定 project_root')
      throw Error('服务端未配置工作区根目录，请通过 --root 指定项目目录')
    }
    if (args?.project_root) return findRoot(args.project_root)
    if (useRoots) {
      const { project } = projects.call('project_overview')
      if (!project) throw Error('请先选择工作区，并指定 project_root')
      return project.root
    }
    return envRoot || findRoot(process.cwd())
  }

  function activeRootForPacks() {
    if (roots.length === 1) return roots[0]
    if (envRoot && !strictRoots) return envRoot
    return null
  }

  function hostExtraTools() {
    if (canListRecent()) {
      return [
        RECENT_TOOL,
        {
          ...PICKER_TOOL,
          description: '选择已列出的 Antigravity 项目，或打开系统文件夹选择器。',
          inputSchema: { ...PICKER_TOOL.inputSchema, properties: { choice: { type: 'string' } } },
        },
      ]
    }
    if (canPick()) return [PICKER_TOOL]
    return []
  }

  function isToolVisibleInCatalog(toolName, checkRoot) {
    if (hostExtraTools().some(t => t.name === toolName)) return true
    if (env.E2E_SUITE_TOOLSET === 'daily') return catalog.some(t => t.name === toolName)
    // projectAppTools (project_reset / modules_manage / qa_assist) are exposed only when the host supports MCP Apps UI.
    if (projectAppTools.some(t => t.name === toolName)) return canUseAppUi()
    // Pack-disabled tools are rejected below with their specific error message; here only enforce catalog visibility.
    return catalog.some(t => t.name === toolName)
  }

  async function callTool(name, args) {
    const checkRoot = projects.resolveProject(args)?.root || activeRootForPacks()
    if (!isToolVisibleInCatalog(name, checkRoot)) {
      throw Error(`工具 ${name} 未在当前目录或宿主中启用`)
    }
    if (name === 'project_reset' && !canUseAppUi()) {
      throw Error('仅在支持控制面板的本地桌面端可用；命令行请使用 test_gate_reset')
    }
    const pack = packForTool(name)
    if (pack) {
      const checkRoot = projects.resolveProject(args)?.root || activeRootForPacks()
      if (!isToolEnabled(checkRoot, name)) {
        throw Error(`「${TOOL_PACK_LABELS[pack] || pack}」能力包已在当前项目关闭，请在测试门禁面板的「设置 → 功能模块」开启。`)
      }
    }
    if (name === 'project_recent' && canListRecent() && !Object.keys(args || {}).length) {
      return { recent: recent.list(roots) }
    }
    if (name === 'project_pick_folder') return chooseProject(args)
    if (name === 'project_overview' && args?.view === 'projects' &&
      Object.keys(args).every(k => k === 'view' || k === 'refresh')) return listProjects(args.refresh === true)
    if (name === 'modules_manage' && ['run_progress','cancel_run'].includes(args?.action)) {
      const project = projects.resolveProject(args)
      if (!project || !args.binding) throw Error('工作区绑定已失效，请重新选择项目')
      const root = project.root
      const entry = activeChildByRoot.get(root)
      const stoppable = entry && !entry.cancelled && ['project_run','baseline_prepare','test_gate_run'].includes(entry.name)
      if (args.action === 'run_progress') {
        const progress = readRunningProgress(root,entry?.owner)
        if (!stoppable) return { progress:progress && {...progress,cancellable:false}, background:projects.getBackground(root) }
        return { progress:{active:true, startedAt:entry.startedAt, ...progress, progressId:entry.owner,
          requestId:entry.requestId, cancellable:true}, background:projects.getBackground(root) }
      }
      if (!stoppable || args.id !== entry.owner) {
        return {ok:true,cancelled:false,message:'原运行已结束或已切换，未停止其他运行'}
      }
      entry.cancelled = true
      killProcessTree(entry.child)
      clearRunningProgress(root,entry.owner)
      return {ok:true,cancelled:true,message:'已发送停止指令，正在终止测试进程'}
    }
    const isReadOverview = name === 'project_overview' && !['projects', 'folders', 'tasks'].includes(args?.view)
    const isMutatingTool = ['project_run', 'test_gate_run', 'test_gate_reset', 'project_reset', 'baseline_prepare', 'task_backfill', 'task_repair', 'task_correct_test'].includes(name)
      || (name === 'l5_assets' && ['apply', 'revert'].includes(args?.action))
    if ([...projectTools, ...projectAppTools].some(tool => tool.name === name)) {
      const project = projects.resolveProject(args)
      if (isReadOverview && project?.root && fs.existsSync(stateFor(project.root).markerPath)) {
        try { await getGitStatusAsync(project.root) } catch {}
      }
      if (isMutatingTool && project?.root) invalidateGitStatusCache(project.root)
      try {
        if (shouldUseWorker(name, args)) {
          if (!project) return projects.call(name, args)
          return await runInToolWorker({
            name, args, project, root: project.root,
            session: hostSession(), hostOptions, defaultView: 'compact', isGateRun: false,
          }, project.root, name)
        }
        return projects.call(name, args)
      } finally {
        if (isMutatingTool && project?.root) invalidateGitStatusCache(project.root)
      }
    }
    const root = resolveRoot(args)
    if (name === 'test_gate_status') {
      if (fs.existsSync(stateFor(root).markerPath)) {
        try { await getGitStatusAsync(root) } catch {}
      }
      return status(root)
    }
    if (name === 'test_gate_run') {
      invalidateGitStatusCache(root)
      try {
        return await runInToolWorker({
          name, args, root, session: hostSession(), hostOptions, defaultView: 'compact', isGateRun: true,
        }, root, name)
      } finally {
        invalidateGitStatusCache(root)
      }
    }
    if (name === 'test_gate_reset') {
      invalidateGitStatusCache(root)
    const out = { projectRoot: root, ...reset(root), resolvedDriftCount: 0 }
    if (args.reason && typeof args.reason === 'string' && args.reason.trim()) {
      try {
        const dr = resolveGoalDrift(root, 'baseline-related', { action: 'resolve', note: '基线已按核实结论重置归档。原因：' + args.reason.trim() })
        out.resolvedDriftCount = dr.resolvedCount || 0
      } catch {}
    }
    return out
  }
    if (name === 'family_skills') {
      if (args?.skill !== undefined) return readSkillContent(root, args.skill)
      const all = discoverFamily(root, { includeDisabled: args?.include_disabled === true })
      const members = args?.phase ? all.filter(m => m.phase === args.phase) : all
      const activeForPlan = members.filter(m => m.enabled !== false)
      const { plan, conflicts } = buildPlan(activeForPlan)
      return {
        members,
        plan,
        conflicts,
        howToUse: '按 plan 顺序执行；需要某个技能详细指令时，再次调用 family_skills 并传 skill=<成员名> 按需读取。',
      }
    }
    throw new Error(`unknown tool: ${name}`)
  }

  const feedback = batchFeedback(args => callTool('project_run', args))

  function success(id, out) {
    return {
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: false },
    }
  }

  function failTool(id, e) {
    const message = String(e?.message || e)
    const text = e?.details?.recovery ? message + '\n' + JSON.stringify(e.details) : message
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text }],
        isError: true,
        ...(e?.details ? { structuredContent: { ...e.details, message } } : {}),
      },
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null
    const { id, method, params } = msg
    if (!method) {
      if (useRoots && awaitingRoots && id === 'roots-' + pendingRoots) {
        const valid = Array.isArray(msg.result?.roots)
        const next = valid ? fromRoots(msg.result.roots) : []
        if (JSON.stringify(roots) !== JSON.stringify(next)) projects.bind(next)
        roots = next
        finishRoots(valid ? null : Error('无法读取工作区，请在客户端打开项目后刷新。'))
      }
      return null
    }
    if (id === undefined) {
      if (useRoots && ['notifications/initialized', 'notifications/roots/list_changed'].includes(method)) requestRoots()
      return null
    }
    try {
      if (method === 'initialize') {
        recent.clear()
        generation++
        finishRoots(Error('已重新连接，请刷新'))
        if (strictRoots) {
          useRoots = false
          Object.assign(hostOptions, {
            useRoots: false,
            extensions: params?.capabilities?.extensions,
            clientName: params?.clientInfo?.name,
          })
          projects.bind(roots)
        } else {
          roots = []
          useRoots = !!params?.capabilities?.roots
          Object.assign(hostOptions, {
            useRoots,
            extensions: params?.capabilities?.extensions,
            clientName: params?.clientInfo?.name,
          })
          projects.bind(useRoots ? [] : [envRoot])
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: { listChanged: true }, resources: {} },
            serverInfo,
          },
        }
      }
      if (method === 'resources/list') {
        const chatgpt = isChatGptClient()
        const uiMime = chatgpt ? CHATGPT_MIME_TYPE : mimeType
        const entry = { uri: resourceUri, name: '测试门禁控制台', mimeType: uiMime }
        if (chatgpt) entry._meta = CHATGPT_UI_META
        return { jsonrpc: '2.0', id, result: { resources: [entry] } }
      }
      if (method === 'resources/templates/list') {
        return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } }
      }
      if (method === 'resources/read') {
        if (params?.uri !== resourceUri) {
          return { jsonrpc: '2.0', id, error: { code: -32002, message: 'unknown resource' } }
        }
        const text = fs.readFileSync(new URL('./project.html', import.meta.url), 'utf8')
        const chatgpt = isChatGptClient()
        const uiMime = chatgpt ? CHATGPT_MIME_TYPE : mimeType
        const content = { uri: resourceUri, mimeType: uiMime, text }
        if (chatgpt) content._meta = CHATGPT_UI_META
        return { jsonrpc: '2.0', id, result: { contents: [content] } }
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} }
      }
      if (method === 'tools/list') {
        const checkRoot = activeRootForPacks()
        const chatgpt = isChatGptClient()
        const visibleCatalog = catalog
          .filter(t => isToolVisibleInCatalog(t.name, checkRoot) && isToolEnabled(checkRoot, t.name))
          .map(t => chatgpt ? decorateToolForChatGpt(t, false) : t)
        const appTools = canUseAppUi() && env.E2E_SUITE_TOOLSET !== 'daily'
          ? projectAppTools.map(t => chatgpt ? decorateToolForChatGpt(t, true) : t)
          : []
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: [...visibleCatalog, ...appTools, ...hostExtraTools()] },
        }
      }
      if (method === 'tools/call') {
        const notifyPacksChanged = params?.name === 'modules_manage' && params.arguments?.action === 'set_packs'
        const doneSuccess = out => {
          if (notifyPacksChanged) notify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
          return success(id, out)
        }
        try {
          const out = (params?.name === 'project_run' && params.arguments?.feedbackOnly === true && !params.arguments.once)
            ? await feedback(params.arguments)
            : await callTool(params?.name, params?.arguments)
          return doneSuccess(out)
        } catch (e) {
          return failTool(id, e)
        }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } }
    } catch (e) {
      if (method === 'tools/call') return failTool(id, e)
      return { jsonrpc: '2.0', id, error: { code: -32603, message: String(e?.message || e) } }
    }
  }

  return { handleMessage, cleanup, isChatGptClient }
}
