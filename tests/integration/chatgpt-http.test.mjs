import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startHttpServer } from '../../e2e-suite/mcp/http-server.mjs'
import { projectTools } from '../../e2e-suite/mcp/project.mjs'
import { detectHost, hostCompatibilityMatrix } from '../../e2e-suite/lib/host-compat.mjs'

function makeFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chatgpt-'))
  const allowed = path.join(base, 'allowed-app')
  const outside = path.join(base, 'outside-app')
  const dataHome = path.join(base, 'data')
  for (const dir of [allowed, outside]) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: path.basename(dir), scripts: { test: 'node --test' } }))
    fs.writeFileSync(path.join(dir, 'sum.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('sum', () => assert.equal(1 + 2, 3))\n")
  }
  return { base, allowed, outside, dataHome }
}

async function postMcp(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { res, data: text ? JSON.parse(text) : null }
}

test('ChatGPT Streamable HTTP MCP: auth, Origin, Skybridge metadata, allowlist, tools & session lifecycle', async t => {
  const fx = makeFixture()
  const token = 'test-secret-token-123'
  const srv = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    roots: [fx.allowed],
    token,
    env: { ...process.env, E2E_SUITE_HOME: fx.dataHome },
  })
  t.after(async () => {
    await srv.close()
    fs.rmSync(fx.base, { recursive: true, force: true })
  })

  const healthUrl = `http://127.0.0.1:${srv.port}/healthz`
  const healthRes = await fetch(healthUrl)
  assert.equal(healthRes.status, 200)
  const health = await healthRes.json()
  assert.equal(health.ok, true)
  assert.equal(health.chatgptApps, true)
  assert.equal(health.rootsCount, 1)
  const healthRaw = JSON.stringify(health)
  assert.ok(!healthRaw.includes(fx.allowed), 'healthz must not leak workspace paths')
  assert.ok(!healthRaw.includes(token), 'healthz must not leak token')

  // Auth rejection: missing and wrong Bearer token
  const noAuth = await fetch(srv.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  assert.equal(noAuth.status, 401)
  assert.match(noAuth.headers.get('www-authenticate') || '', /Bearer/i)

  const badAuth = await fetch(srv.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  assert.equal(badAuth.status, 401)

  // Origin rejection
  const badOrigin = await fetch(srv.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      Origin: 'https://evil.example',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  assert.equal(badOrigin.status, 403)

  const authHeaders = {
    Authorization: `Bearer ${token}`,
    Origin: 'https://chatgpt.com',
  }

  // Initialize session
  const init = await postMcp(srv.url, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'ChatGPT' }, capabilities: {} },
  }, authHeaders)
  assert.equal(init.res.status, 200)
  assert.equal(init.res.headers.get('access-control-allow-origin'), 'https://chatgpt.com')
  const sessionId = init.res.headers.get('mcp-session-id')
  assert.ok(sessionId, 'expected Mcp-Session-Id header')
  assert.equal(init.data.result.serverInfo.name, 'e2e-suite')

  const sessionHeaders = { ...authHeaders, 'Mcp-Session-Id': sessionId }

  // tools/list with OpenAI Skybridge metadata
  const list = await postMcp(srv.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sessionHeaders)
  assert.equal(list.res.status, 200)
  const tools = list.data.result.tools
  const overviewTool = tools.find(item => item.name === 'project_overview')
  assert.ok(overviewTool)
  assert.equal(overviewTool._meta['openai/outputTemplate'], 'ui://e2e-suite/project.html')
  assert.equal(overviewTool._meta['openai/widgetAccessible'], true)

  const modulesTool = tools.find(item => item.name === 'modules_manage')
  assert.ok(modulesTool)
  assert.equal(modulesTool._meta['openai/visibility'], 'private')
  assert.equal(modulesTool._meta['openai/widgetAccessible'], true)

  assert.equal(tools.some(item => item.name === 'project_pick_folder'), false)
  assert.equal(tools.some(item => item.name === 'project_recent'), false)

  // Ensure projectTools export itself was NOT mutated and stays within byte budget
  assert.equal(projectTools.length, 22)
  assert.ok(Buffer.byteLength(JSON.stringify(projectTools), 'utf8') < 13500)
  const rawOverview = projectTools.find(item => item.name === 'project_overview')
  assert.equal(rawOverview._meta?.['openai/outputTemplate'], undefined)

  // resources/list & resources/read return text/html+skybridge
  const resList = await postMcp(srv.url, { jsonrpc: '2.0', id: 3, method: 'resources/list' }, sessionHeaders)
  assert.equal(resList.data.result.resources[0].mimeType, 'text/html+skybridge')
  assert.ok(resList.data.result.resources[0]._meta['openai/widgetCSP'])

  const resRead = await postMcp(srv.url, {
    jsonrpc: '2.0', id: 4, method: 'resources/read',
    params: { uri: 'ui://e2e-suite/project.html' },
  }, sessionHeaders)
  assert.equal(resRead.data.result.contents[0].mimeType, 'text/html+skybridge')
  assert.ok(resRead.data.result.contents[0]._meta['openai/widgetCSP'])
  assert.ok(resRead.data.result.contents[0].text.includes('window.openai'))

  // project_overview(view: projects) returns allowed root binding
  const projRes = await postMcp(srv.url, {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'project_overview', arguments: { view: 'projects' } },
  }, sessionHeaders)
  assert.equal(projRes.data.result.isError, false)
  const binding = projRes.data.result.structuredContent.projects[0].binding
  assert.ok(binding)

  // project_run passes on allowed root
  const runRes = await postMcp(srv.url, {
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'project_run', arguments: { binding, once: {} } },
  }, sessionHeaders)
  assert.equal(runRes.data.result.isError, false)
  assert.equal(runRes.data.result.structuredContent.decision, 'pass')

  // test_gate_status outside --root allowlist is blocked
  const outsideRes = await postMcp(srv.url, {
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'test_gate_status', arguments: { project_root: fx.outside } },
  }, sessionHeaders)
  assert.equal(outsideRes.data.result.isError, true)
  assert.match(outsideRes.data.result.content[0].text, /白名单/)

  // family_skills works on allowed root
  const famRes = await postMcp(srv.url, {
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'family_skills', arguments: {} },
  }, sessionHeaders)
  assert.equal(famRes.data.result.isError, false)
  assert.ok(Array.isArray(famRes.data.result.structuredContent.members))

  // Stateless POST /mcp without Mcp-Session-Id works
  const stateless = await postMcp(srv.url, { jsonrpc: '2.0', id: 9, method: 'tools/list' }, authHeaders)
  assert.equal(stateless.res.status, 200)
  assert.ok(stateless.data.result.tools.length > 0)

  // DELETE /mcp closes session; reusing fails with 404
  const del = await fetch(srv.url, { method: 'DELETE', headers: sessionHeaders })
  assert.equal(del.status, 204)

  const afterDel = await postMcp(srv.url, { jsonrpc: '2.0', id: 10, method: 'ping' }, sessionHeaders)
  assert.equal(afterDel.res.status, 404)
})

test('host-compat detects chatgpt-apps and codex honestly as unverified-external', () => {
  const gpt = detectHost({}, { surface: 'mcp-http', chatgptMode: true, clientName: 'ChatGPT' })
  assert.equal(gpt.host, 'chatgpt-apps')
  assert.equal(gpt.environment, 'remote-bridge')
  assert.equal(gpt.surfaces.mcpTools, true)
  assert.equal(gpt.surfaces.mcpAppsUi, true)

  const codex = detectHost({}, { clientName: 'OpenAI Codex' })
  assert.equal(codex.host, 'codex')

  const matrix = hostCompatibilityMatrix()
  const gptRow = matrix.find(row => row.id === 'chatgpt-apps')
  assert.ok(gptRow)
  assert.equal(gptRow.status, 'unverified-external')
  const codexRow = matrix.find(row => row.id === 'codex-app')
  assert.ok(codexRow)
  assert.equal(codexRow.status, 'unverified-external')
  assert.match(codexRow.entry, /\.codex-plugin\/plugin\.json/)
})
