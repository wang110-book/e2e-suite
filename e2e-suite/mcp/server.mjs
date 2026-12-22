#!/usr/bin/env node
/**
 * e2e-suite MCP server — 把门禁与家族的可查询能力经标准 MCP stdio 协议暴露：
 *   test_gate_status / test_gate_run / test_gate_reset   （门禁）
 *   family_skills                                         （家族成员发现 + 编排计划）
 * 拦截本身留在 hooks（MCP 工具只能被模型主动调用，无强制力）。
 * 实现：newline-delimited JSON-RPC 2.0 over stdio（MCP stdio transport），零依赖。
 */
import { createMcpRuntime, SERVER } from './runtime.mjs'

const MAX_STDIN_BYTES = 16 * 1024 * 1024

function reply(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

const runtime = createMcpRuntime({
  serverInfo: SERVER,
  env: process.env,
  surface: 'mcp-stdio',
  notify: reply,
})

let buf = ''
process.stdin.setEncoding('utf8')
process.on('SIGINT', () => { runtime.cleanup(); process.exit(0) })
process.on('SIGTERM', () => { runtime.cleanup(); process.exit(0) })
process.on('exit', () => runtime.cleanup())

process.stdin.on('data', (chunk) => {
  buf += chunk
  if (Buffer.byteLength(buf, 'utf8') > MAX_STDIN_BYTES) {
    buf = ''
    reply({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'request too large' } })
    return
  }
  let nl
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (!msg || typeof msg !== 'object') continue
    runtime.handleMessage(msg).then(response => {
      if (response) reply(response)
    }, err => {
      if (msg.id !== undefined) {
        reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(err?.message || err) } })
      }
    })
  }
})
