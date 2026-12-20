#!/usr/bin/env node
/**
 * e2e-suite MCP server — 把门禁与家族的可查询能力经标准 MCP 协议暴露：
 *   test_gate_status / test_gate_run / test_gate_reset   （门禁）
 *   family_skills                                         （家族成员发现 + 编排计划）
 * 拦截本身留在 hooks（MCP 工具只能被模型主动调用，无强制力）。
 * 实现：newline-delimited JSON-RPC 2.0 over stdio（MCP stdio transport），零依赖。
 */
import fs from 'node:fs'
import { createProjectService, projectTools, resourceUri, mimeType, fromRoots } from './project.mjs'
import { batchFeedback } from '../lib/feedback.mjs'
import { findRoot, runGate, status, reset } from '../lib/gate-core.mjs'
import { discoverFamily, buildPlan } from '../lib/family.mjs'

const SERVER = { name: 'e2e-suite', version: '1.3.0' }

// ---------- 家族契约发现（纯读，宿主无关） ----------
// 扫描根：插件自带 skills/（权威发布源）+ 用户运行时 skills 目录 + 项目级 .zcode/skills。
// 解析 SKILL.md 的「## 家族契约（e2e-suite）」块；detached 与无契约块的不入列。
// 发现与排序逻辑在 lib/family.mjs（供 MCP、CLI 与自测共用）。

const projects = createProjectService(undefined, {defaultView:'compact'})
const envRoot = process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR
projects.bind([envRoot])
let useRoots = false, pendingRoots = 0, awaitingRoots = false

function requestRoots() {
  awaitingRoots = true
  projects.bind([]) // 切换工作区立即失效，不能在等待响应时写回旧项目
  reply({ jsonrpc: '2.0', id: 'roots-' + (++pendingRoots), method: 'roots/list' })
}

const TOOLS = [
  ...projectTools,
  {
    name: 'test_gate_status',
    description: '只读查询测试门禁状态（测试栈、脏文件、基线、绿史、日志尾部）。',
    inputSchema: { type: 'object', properties: { project_root: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'test_gate_run',
    description: '执行完整门禁判定并更新基线/绿史/脏标记（只读查询请用 test_gate_status）。',
    inputSchema: { type: 'object', properties: { project_root: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'test_gate_reset',
    description: '重置该项目基线、绿史与脏标记（仅在用户明确要求时使用）。',
    inputSchema: { type: 'object', properties: { project_root: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'family_skills',
    description: '发现测试技能家族成员并返回拓扑编排计划（加载与确认由宿主/用户执行）。',
    inputSchema: {
      type: 'object',
      properties: {
        project_root: { type: 'string' },
        phase: { type: 'string', enum: ['env', 'design', 'exec', 'assert', 'report', 'custom'] },
      },
      additionalProperties: false,
    },
  },
]

// 由宿主启动配置选择，不能通过仓库内的共享配置改变。完整目录仍是默认入口。
const daily = new Set(['project_overview','baseline_prepare','project_run','task_start','task_get','task_verify','run_detail'])
const catalog = process.env.E2E_SUITE_TOOLSET === 'daily' ? TOOLS.filter(t=>daily.has(t.name)) : TOOLS
const catalogJSON = JSON.stringify({tools:catalog})

function resolveRoot(args) {
  if (args?.project_root) return findRoot(args.project_root)
  if (useRoots) {
    const { project } = projects.call('project_overview')
    if (!project) throw Error('请先选择工作区，并指定 project_root')
    return project.root
  }
  return envRoot || findRoot(process.cwd())
}

function callTool(name, args) {
  if (projectTools.some(tool => tool.name === name)) return projects.call(name, args)
  const root = resolveRoot(args)
  if (name === 'test_gate_status') return status(root)
  if (name === 'test_gate_run') {
    const { changeSurface } = status(root)
    const r = runGate(root, { force: true, full: true })
    return { projectRoot: root, changeSurface, ...r }
  }
  if (name === 'test_gate_reset') return { projectRoot: root, ...reset(root) }
  if (name === 'family_skills') {
    const all = discoverFamily(root)
    const members = args?.phase ? all.filter(m => m.phase === args.phase) : all
    // 过滤后重新排程（否则被过滤掉的成员名会让 before/after 锚点失效）
    const { plan, conflicts } = buildPlan(members)
    return {
      members,
      plan,
      conflicts,
      howToUse: '把 plan 名单与顺序呈现给用户确认后，用宿主 Skill 工具逐个加载成员执行；' +
        'env 成员先跑、产物落盘后 exec 才开跑（下游只认落盘产物）。',
    }
  }
  throw new Error(`unknown tool: ${name}`)
}

function reply(obj) { process.stdout.write(JSON.stringify(obj) + '\n') }
function respond(id, result) { reply({ jsonrpc: '2.0', id, result }) }
function respondErr(id, code, message) { reply({ jsonrpc: '2.0', id, error: { code, message } }) }

let buf = ''
const feedback = batchFeedback(args => callTool('project_run',args))
function success(id,out) {
  respond(id, { content: [{ type:'text', text:JSON.stringify(out) }], structuredContent:out, isError:false })
}
function failTool(id,e) {
  const message = String(e?.message || e)
  const text = e?.details?.recovery ? message + '\n' + JSON.stringify(e.details) : message
  respond(id, { content: [{ type: 'text', text }], isError: true,
    ...(e?.details ? { structuredContent: { ...e.details, message } } : {}) })
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (!msg || typeof msg !== 'object') continue
    const { id, method, params } = msg
    if (!method) {
      if (useRoots && awaitingRoots && id === 'roots-' + pendingRoots && Array.isArray(msg.result?.roots)) {
        projects.bind(fromRoots(msg.result.roots))
        awaitingRoots = false
      }
      continue
    }
    if (id === undefined) {
      if (useRoots && ['notifications/initialized', 'notifications/roots/list_changed'].includes(method)) requestRoots()
      continue
    }
    try {
      if (method === 'initialize') {
        awaitingRoots = false
        useRoots = !!params?.capabilities?.roots
        projects.bind(useRoots ? [] : [envRoot])
        respond(id, { protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {}, resources: {} }, serverInfo: SERVER })
      } else if (method === 'resources/list') {
        respond(id, { resources: [{ uri: resourceUri, name: '项目测试控制台', mimeType }] })
      } else if (method === 'resources/templates/list') {
        respond(id, { resourceTemplates: [] })
      } else if (method === 'resources/read') {
        if (params?.uri !== resourceUri) { respondErr(id, -32002, 'unknown resource'); continue }
        const text = fs.readFileSync(new URL('./project.html', import.meta.url), 'utf8')
        respond(id, { contents: [{ uri: resourceUri, mimeType, text }] })
      } else if (method === 'ping') {
        respond(id, {})
      } else if (method === 'tools/list') {
        process.stdout.write('{"jsonrpc":"2.0","id":'+JSON.stringify(id)+',"result":'+catalogJSON+'}\n')
      } else if (method === 'tools/call') {
        if (params?.name === 'project_run' && params.arguments?.feedbackOnly === true && !params.arguments.once) {
          feedback(params.arguments).then(out=>success(id,out),e=>failTool(id,e))
        } else {
          const out = callTool(params?.name, params?.arguments)
          if (out && typeof out.then === 'function') out.then(r=>success(id,r),e=>failTool(id,e))
          else success(id,out)
        }
      } else {
        respondErr(id, -32601, `method not found: ${method}`)
      }
    } catch (e) {
      if (method === 'tools/call') failTool(id,e)
      else respondErr(id, -32603, String(e?.message || e))
    }
  }
})
