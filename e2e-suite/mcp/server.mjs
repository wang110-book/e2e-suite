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

const SERVER = { name: 'e2e-suite', version: '1.2.5' }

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
    description: '查询当前项目测试门禁状态：检测到的测试栈、脏文件清单、基线（已知失败）、绿史、门禁日志尾部。只读。',
    inputSchema: { type: 'object', properties: { project_root: { type: 'string', description: '项目根绝对路径；省略则用服务器工作目录向上锚定' } }, additionalProperties: false },
  },
  {
    name: 'test_gate_run',
    description: '立即完整跑一次门禁（构建+测试+基线判定），不等 Stop 事件。会真实执行项目测试栈，大项目可达数分钟。返回 decision=pass|block|unevaluated 与失败明细。注意：这是判定而非只读查询——它会按结果更新基线/绿史/脏标记（与 Stop hook 共用同一份状态）。只想看状态请用 test_gate_status。',
    inputSchema: { type: 'object', properties: { project_root: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'test_gate_reset',
    description: '清除该项目的修改前保护基线、观察基线、绿史与脏标记。仅在用户明确要求重置时使用，不能用来消除回归。',
    inputSchema: { type: 'object', properties: { project_root: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'family_skills',
    description: '发现 e2e-suite 测试技能家族的在册成员（解析各 SKILL.md 的家族契约块），返回成员清单（phase/before/after/inputs/outputs）与按槽位拓扑排序的编排计划。这是家族测试的 MCP 入口：拿到计划后，用宿主 Skill 工具按名单逐个加载成员执行（MCP 工具本身不加载技能——加载与计划确认是宿主/用户的职责，编排红线不变）。可选 phase 过滤。',
    inputSchema: {
      type: 'object',
      properties: {
        project_root: { type: 'string', description: '可选：项目根（扫描其 .zcode/skills 项目级成员）' },
        phase: { type: 'string', enum: ['env', 'design', 'exec', 'assert', 'report', 'custom'], description: '可选：只看某槽位的成员' },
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
          feedback(params.arguments).then(out=>success(id,out),e=>respond(id,{
            content:[{type:'text',text:String(e.message || e)}],isError:true
          }))
        } else success(id,callTool(params?.name, params?.arguments))
      } else {
        respondErr(id, -32601, `method not found: ${method}`)
      }
    } catch (e) {
      if (method === 'tools/call') {
        // 部分客户端只转发 content。保留可读原因和同一份恢复字段。
        const message = String(e?.message || e)
        const text = e?.details?.recovery ? message + '\n' + JSON.stringify(e.details) : message
        respond(id, { content: [{ type: 'text', text }], isError: true,
          ...(e?.details ? { structuredContent: { ...e.details, message } } : {}) })
      } else respondErr(id, -32603, String(e?.message || e))
    }
  }
})
