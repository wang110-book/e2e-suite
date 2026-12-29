#!/usr/bin/env node
/**
 * e2e-suite Streamable HTTP MCP server — 适配 ChatGPT Web / Desktop Apps（Developer Mode 连接器 + Skybridge Widget）。
 * 零外部依赖（node:http / node:crypto），默认仅监听 127.0.0.1 并强制 --root 白名单与 Origin 校验。
 *
 * 用法：
 *   node e2e-suite/mcp/http-server.mjs --root <项目目录> [--port 8787] [--host 127.0.0.1] [--token <强口令>] [--plain-mcp]
 */
import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMcpRuntime, SERVER } from './runtime.mjs'

const MAX_BODY_BYTES = 4 * 1024 * 1024
const DEFAULT_ALLOWED_ORIGINS = [
  'https://chatgpt.com',
  'https://chat.openai.com',
  'https://*.oaiusercontent.com',
  'https://*.oaistatic.com',
  'http://localhost:*',
  'http://127.0.0.1:*',
]

function digestToken(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest()
}

function isLoopbackHost(host) {
  const normalized = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1'
}

function isLoopbackHostHeader(hostHeader) {
  const raw = String(hostHeader || '').trim()
  if (!raw) return false
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    if (end < 0) return false
    return isLoopbackHost(raw.slice(1, end))
  }
  const hostname = raw.replace(/:\d+$/, '')
  return isLoopbackHost(hostname)
}

function matchOriginPattern(origin, pattern) {
  if (pattern === origin) return true
  if (!pattern.includes('*')) return false
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]+')
  return new RegExp(`^${escaped}$`, 'i').test(origin)
}

function validateRoots(rawRoots) {
  const out = []
  const seen = new Set()
  for (const r of rawRoots) {
    if (!r || !String(r).trim()) continue
    const resolved = path.resolve(String(r).trim())
    const stat = fs.statSync(resolved)
    if (!stat.isDirectory()) throw Error(`--root 必须是有效目录：${resolved}`)
    let real = resolved
    try { real = fs.realpathSync.native(resolved) } catch {}
    const key = process.platform === 'win32' ? real.toLowerCase() : real
    if (!seen.has(key)) {
      seen.add(key)
      out.push(real)
    }
  }
  return out
}

function readJsonBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let aborted = false
    req.on('data', chunk => {
      if (aborted) return
      total += chunk.length
      if (total > limitBytes) {
        aborted = true
        reject(Object.assign(Error('Request body too large'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', err => {
      if (!aborted) reject(err)
    })
  })
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

export function startHttpServer(options = {}) {
  const host = options.host || '127.0.0.1'
  const port = options.port !== undefined ? Number(options.port) : 8787
  const rawRoots = Array.isArray(options.roots) ? options.roots : []
  const resolvedRoots = validateRoots(rawRoots)
  const token = typeof options.token === 'string' ? options.token : ''
  const expectedDigest = token ? digestToken(token) : null
  if (!isLoopbackHost(host) && !expectedDigest && !options.allowInsecureNoToken) {
    return Promise.reject(Error('非本机地址监听必须配置 --token（或 E2E_SUITE_HTTP_TOKEN）以防未授权远程访问'))
  }
  const allowedOrigins = Array.isArray(options.allowedOrigins) && options.allowedOrigins.length
    ? options.allowedOrigins
    : DEFAULT_ALLOWED_ORIGINS
  const plainMcp = Boolean(options.plainMcp)
  const env = options.env || process.env
  const sessionTtlMs = options.sessionTtlMs ?? 2 * 60 * 60 * 1000
  const maxSessions = options.maxSessions ?? 64
  const rateLimitWindowMs = options.rateLimitWindowMs ?? 60_000
  const rateLimitMax = options.rateLimitMax !== undefined ? Number(options.rateLimitMax) : 120
  const rateBuckets = new Map()

  function checkRateLimit(req) {
    if (!(rateLimitMax > 0) || !(rateLimitWindowMs > 0)) return { ok: true }
    const ip = req.socket?.remoteAddress || 'unknown'
    const now = Date.now()
    const cutoff = now - rateLimitWindowMs
    if (rateBuckets.size > 512) {
      for (const [key, list] of rateBuckets) {
        const kept = list.filter(ts => ts > cutoff)
        if (!kept.length) rateBuckets.delete(key)
        else rateBuckets.set(key, kept)
      }
    }
    const list = (rateBuckets.get(ip) || []).filter(ts => ts > cutoff)
    if (list.length >= rateLimitMax) {
      const retryAfter = Math.max(1, Math.ceil((list[0] + rateLimitWindowMs - now) / 1000))
      rateBuckets.set(ip, list)
      return { ok: false, retryAfter }
    }
    list.push(now)
    rateBuckets.set(ip, list)
    return { ok: true }
  }

  const sessions = new Map()
  let statelessRuntime = null
  let closed = false

  function isOriginAllowed(origin) {
    if (!origin) return true
    // Without a bearer token, do not grant CORS access to local web pages (http://localhost:...) to prevent local CSRF.
    if (!expectedDigest && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin) &&
        !(Array.isArray(options.allowedOrigins) && options.allowedOrigins.length)) {
      return false
    }
    return allowedOrigins.some(pattern => matchOriginPattern(origin, pattern))
  }

  function setCorsHeaders(res, origin) {
    if (!origin || !isOriginAllowed(origin)) return
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Accept')
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id')
  }

  function isAuthorized(req) {
    if (!expectedDigest) return true
    const auth = req.headers.authorization || ''
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
    if (!match) return false
    const providedDigest = digestToken(match[1])
    return crypto.timingSafeEqual(expectedDigest, providedDigest)
  }

  function destroySession(id) {
    const entry = sessions.get(id)
    if (!entry) return false
    sessions.delete(id)
    for (const client of entry.sseClients) {
      try { client.end() } catch {}
    }
    entry.sseClients.clear()
    entry.runtime.cleanup()
    return true
  }

  function evictSessions() {
    const now = Date.now()
    for (const [id, entry] of sessions) {
      if (now - entry.lastUsed > sessionTtlMs) destroySession(id)
    }
    while (sessions.size >= maxSessions) {
      let oldestId = null
      let oldestAt = Infinity
      for (const [id, entry] of sessions) {
        if (entry.lastUsed < oldestAt) {
          oldestAt = entry.lastUsed
          oldestId = id
        }
      }
      if (!oldestId) break
      destroySession(oldestId)
    }
  }

  function createSessionRuntime(notify) {
    return createMcpRuntime({
      serverInfo: SERVER,
      env,
      surface: 'mcp-http',
      initialRoots: resolvedRoots,
      strictRoots: true,
      chatgptMode: !plainMcp,
      notify,
    })
  }

  function createSession() {
    evictSessions()
    const id = crypto.randomUUID()
    const sseClients = new Set()
    const runtime = createSessionRuntime(msg => {
      const payload = `event: message\ndata: ${JSON.stringify(msg)}\n\n`
      for (const client of sseClients) {
        try { client.write(payload) } catch {}
      }
    })
    const entry = { id, runtime, lastUsed: Date.now(), sseClients }
    sessions.set(id, entry)
    return entry
  }

  function getStatelessRuntime() {
    if (!statelessRuntime) statelessRuntime = createSessionRuntime(() => {})
    return statelessRuntime
  }

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
      const pathname = reqUrl.pathname

      if (pathname === '/healthz' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          server: SERVER.name,
          version: SERVER.version,
          transport: 'streamable-http',
          chatgptApps: !plainMcp,
          rootsCount: resolvedRoots.length,
          sessions: sessions.size,
        })
      }

      if (pathname !== '/mcp') {
        return sendJson(res, 404, { error: 'Not found' })
      }

      if (isLoopbackHost(host) && !expectedDigest && req.headers.host && !isLoopbackHostHeader(req.headers.host)) {
        return sendJson(res, 403, { error: 'Host not allowed' })
      }

      const origin = req.headers.origin
      if (origin && !isOriginAllowed(origin)) {
        return sendJson(res, 403, { error: 'Origin not allowed' })
      }
      setCorsHeaders(res, origin)

      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        res.end()
        return
      }

      const rl = checkRateLimit(req)
      if (!rl.ok) {
        return sendJson(res, 429, { error: 'Too many requests' }, { 'Retry-After': String(rl.retryAfter) })
      }

      if (!isAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer realm="e2e-suite"' })
      }

      const sessionHeader = req.headers['mcp-session-id']
      const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader

      if (req.method === 'DELETE') {
        if (!sessionId || !destroySession(sessionId)) {
          return sendJson(res, 404, {
            jsonrpc: '2.0',
            error: { code: -32001, message: 'Session not found or expired' },
          })
        }
        res.writeHead(204)
        res.end()
        return
      }

      if (req.method === 'GET') {
        const accept = String(req.headers.accept || '')
        if (!accept.includes('text/event-stream')) {
          return sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST, DELETE, OPTIONS' })
        }
        if (!sessionId) {
          return sendJson(res, 400, { error: 'Missing Mcp-Session-Id header' })
        }
        const entry = sessions.get(sessionId)
        if (!entry) {
          return sendJson(res, 404, {
            jsonrpc: '2.0',
            error: { code: -32001, message: 'Session not found or expired' },
          })
        }
        entry.lastUsed = Date.now()
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
        })
        res.write(': connected\n\n')
        entry.sseClients.add(res)
        const keepalive = setInterval(() => {
          try { res.write(': ping\n\n') } catch {}
        }, 25000)
        keepalive.unref()
        req.on('close', () => {
          clearInterval(keepalive)
          entry.sseClients.delete(res)
        })
        return
      }

      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, POST, DELETE, OPTIONS' })
      }

      const contentType = String(req.headers['content-type'] || '')
      if (!contentType.toLowerCase().includes('application/json')) {
        return sendJson(res, 415, { error: 'Content-Type must be application/json' })
      }

      let rawBody
      try {
        rawBody = await readJsonBody(req, MAX_BODY_BYTES)
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message || 'Invalid request body' })
      }

      let parsed
      try {
        parsed = JSON.parse(rawBody)
      } catch {
        return sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        })
      }

      const isBatch = Array.isArray(parsed)
      const messages = isBatch ? parsed : [parsed]
      if (!messages.length || messages.some(m => !m || typeof m !== 'object' || Array.isArray(m))) {
        return sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        })
      }

      const hasInitialize = messages.some(m => m.method === 'initialize')
      let session = null
      let runtime = null
      let responseHeaders = {}

      if (hasInitialize && !sessionId) {
        session = createSession()
        runtime = session.runtime
        responseHeaders = { 'Mcp-Session-Id': session.id }
      } else if (sessionId) {
        session = sessions.get(sessionId)
        if (!session) {
          return sendJson(res, 404, {
            jsonrpc: '2.0',
            error: { code: -32001, message: 'Session not found or expired' },
          })
        }
        session.lastUsed = Date.now()
        runtime = session.runtime
      } else {
        runtime = getStatelessRuntime()
      }

      const responses = []
      for (const message of messages) {
        const out = await runtime.handleMessage(message)
        if (out) responses.push(out)
      }

      if (!responses.length) {
        res.writeHead(202, responseHeaders)
        res.end()
        return
      }

      return sendJson(res, 200, isBatch ? responses : responses[0], responseHeaders)
    } catch (err) {
      if (!res.headersSent) {
        return sendJson(res, 500, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: String(err?.message || err) },
        })
      }
      try { res.end() } catch {}
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      const addr = server.address()
      const boundPort = typeof addr === 'object' && addr ? addr.port : port
      const displayHost = host.includes(':') ? `[${host}]` : host
      const url = `http://${displayHost}:${boundPort}/mcp`

      const close = () => new Promise(done => {
        if (closed) return done()
        closed = true
        for (const id of [...sessions.keys()]) destroySession(id)
        if (statelessRuntime) {
          statelessRuntime.cleanup()
          statelessRuntime = null
        }
        server.close(() => done())
      })

      resolve({ server, url, port: boundPort, host, roots: resolvedRoots, close })
    })
  })
}

function parseCliArgs(argv) {
  const args = {
    host: process.env.E2E_SUITE_HTTP_HOST || '127.0.0.1',
    port: process.env.E2E_SUITE_HTTP_PORT ? Number(process.env.E2E_SUITE_HTTP_PORT) : 8787,
    roots: [],
    token: process.env.E2E_SUITE_HTTP_TOKEN || '',
    rateLimitMax: process.env.E2E_SUITE_HTTP_RATE_LIMIT !== undefined ? Number(process.env.E2E_SUITE_HTTP_RATE_LIMIT) : 120,
    allowedOrigins: process.env.E2E_SUITE_ALLOWED_ORIGINS
      ? process.env.E2E_SUITE_ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
      : null,
    plainMcp: false,
    help: false,
  }
  if (process.env.E2E_SUITE_PROJECT_DIRS) {
    args.roots.push(...process.env.E2E_SUITE_PROJECT_DIRS.split(path.delimiter).filter(Boolean))
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') args.help = true
    else if (a === '--plain-mcp') args.plainMcp = true
    else if (a === '--host' && argv[i + 1]) args.host = argv[++i]
    else if (a === '--port' && argv[i + 1]) args.port = Number(argv[++i])
    else if (a === '--root' && argv[i + 1]) args.roots.push(argv[++i])
    else if (a === '--token' && argv[i + 1] !== undefined) args.token = argv[++i]
    else if (a === '--rate-limit' && argv[i + 1] !== undefined) args.rateLimitMax = Number(argv[++i])
    else if (a === '--allowed-origins' && argv[i + 1]) {
      args.allowedOrigins = argv[++i].split(',').map(s => s.trim()).filter(Boolean)
    } else if (a.startsWith('--host=')) args.host = a.slice(7)
    else if (a.startsWith('--port=')) args.port = Number(a.slice(7))
    else if (a.startsWith('--root=')) args.roots.push(a.slice(7))
    else if (a.startsWith('--token=')) args.token = a.slice(8)
    else if (a.startsWith('--rate-limit=')) args.rateLimitMax = Number(a.slice(13))
    else if (a.startsWith('--allowed-origins=')) {
      args.allowedOrigins = a.slice(18).split(',').map(s => s.trim()).filter(Boolean)
    }
  }
  if (!args.roots.length) args.roots.push(process.cwd())
  return args
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
  const cli = parseCliArgs(process.argv.slice(2))
  if (cli.help) {
    process.stderr.write([
      'e2e-suite Streamable HTTP MCP Server (ChatGPT Apps / Skybridge)',
      '',
      '用法: node e2e-suite/mcp/http-server.mjs [选项]',
      '  --root <dir>             授权的工作区目录（可重复；默认当前目录；环境变量 E2E_SUITE_PROJECT_DIRS）',
      '  --host <host>            监听地址（默认 127.0.0.1；环境变量 E2E_SUITE_HTTP_HOST）',
      '  --port <port>            监听端口（默认 8787；环境变量 E2E_SUITE_HTTP_PORT）',
      '  --token <secret>         Bearer 鉴权口令（非本机监听时强制要求；环境变量 E2E_SUITE_HTTP_TOKEN）',
      '  --rate-limit <n>         每 IP 每分钟 /mcp 请求上限（默认 120，0 关闭；环境变量 E2E_SUITE_HTTP_RATE_LIMIT）',
      '  --allowed-origins <list> 逗号分隔的允许 Origin 列表（环境变量 E2E_SUITE_ALLOWED_ORIGINS）',
      '  --plain-mcp              关闭 ChatGPT Skybridge 扩展元数据，仅返回标准 MCP Apps MIME',
      '',
    ].join('\n'))
    process.exit(0)
  }

  startHttpServer(cli).then(handle => {
    const baseUrl = `http://${handle.host.includes(':') ? `[${handle.host}]` : handle.host}:${handle.port}`
    process.stderr.write([
      `e2e-suite MCP HTTP server 已启动：${handle.url}`,
      `已授权工作区 (${handle.roots.length})：${handle.roots.join(', ')}`,
      `模式：${cli.plainMcp ? 'standard MCP Apps' : 'ChatGPT Apps / Skybridge (text/html+skybridge)'}`,
      `鉴权：${cli.token ? '已启用 Bearer Token' : '未启用（警告：通过隧道暴露到公网前请务必设置 --token）'}`,
      `健康检查：${baseUrl}/healthz`,
      `本地 HTTPS 隧道示例：cloudflared tunnel --url ${baseUrl}`,
      '',
    ].join('\n'))
    const shutdown = () => { handle.close().finally(() => process.exit(0)) }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  }).catch(err => {
    process.stderr.write(`启动失败：${err?.message || err}\n`)
    process.exit(1)
  })
}
