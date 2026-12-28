// 记录 node --test 启动的测试文件；测试自己 spawn 的孙进程仍保留 .git 写守卫，但不继承外层证据采集 reporter。
if (process.env.NODE_TEST_CONTEXT === 'child-v8' && process.env.E2E_GATE_TRACE && process.argv[1]) {
  const fs = require('node:fs')
  const path = require('node:path')
  const { fileURLToPath } = require('node:url')
  const startAt = Date.now()
  const trace = process.env.E2E_GATE_TRACE
  const testFile = fs.realpathSync(process.argv[1])
  const covDir = process.env.E2E_GATE_COV_DIR || ''
  const depsDir = process.env.E2E_GATE_DEPS_DIR || ''
  const projectRoot = process.env.E2E_GATE_PROJECT_ROOT || ''

  fs.appendFileSync(trace, JSON.stringify({ file: testFile, pid: process.pid, at: startAt }) + '\n')

  // Immediately strip gate-injected tracing/coverage env vars so nested processes
  // (including tests that clone process.env) never pollute this worker's trace or covDir.
  const orig = process.env.NODE_OPTIONS || ''
  const cleaned = orig.replace(/\s*--test-reporter(?:-destination)?=(?:"[^"]*"|\S+)/g, '')
    .replace(/\s*--require\s+(?:"[^"]*node-evidence\.cjs"|[^\s]*node-evidence\.cjs)/g, '').trim()
  if (cleaned) process.env.NODE_OPTIONS = cleaned
  else delete process.env.NODE_OPTIONS
  delete process.env.E2E_GATE_TRACE
  delete process.env.E2E_GATE_NODE_OPTIONS
  delete process.env.E2E_GATE_COV_DIR
  delete process.env.E2E_GATE_DEPS_DIR
  delete process.env.E2E_GATE_PROJECT_ROOT
  if (process.env.E2E_GATE_METHOD_SPEC) require('./node-method-probe.cjs')
  // Only strip NODE_V8_COVERAGE when it was injected by e2e-suite's own file-cache tracer
  // (never erase user-configured NODE_V8_COVERAGE, and always let node-method-probe see it first).
  if (covDir) delete process.env.NODE_V8_COVERAGE

  const origWriteFileSync = fs.writeFileSync
  const origMkdirSync = fs.mkdirSync
  const origRealpathNative = fs.realpathSync.native || fs.realpathSync
  const MAX_READ_FILES = 500
  const readFiles = new Set()
  let truncated = false
  const normCache = new Map()
  let rootReal = ''
  let rootCmp = ''
  const isWin = process.platform === 'win32'

  if (depsDir && projectRoot) {
    try { rootReal = origRealpathNative(projectRoot) } catch { rootReal = path.resolve(projectRoot) }
    rootCmp = (isWin ? rootReal.toLowerCase() : rootReal).replace(/[\\/]+$/, '')
    const sep = path.sep
    const toRel = input => {
      if (!input || typeof input === 'number') return null
      let raw
      try {
        if (typeof input === 'string') raw = input
        else if (Buffer.isBuffer(input)) raw = input.toString('utf8')
        else if (input instanceof URL) {
          if (input.protocol !== 'file:') return null
          raw = fileURLToPath(input)
        } else return null
      } catch { return null }
      if (!raw || raw.includes('\0')) return null
      if (normCache.has(raw)) return normCache.get(raw)
      let res = null
      try {
        let resolved = path.resolve(raw)
        try { resolved = origRealpathNative(resolved) } catch {}
        const cmp = isWin ? resolved.toLowerCase() : resolved
        if (cmp.startsWith(rootCmp + sep)) {
          const rel = resolved.slice(rootCmp.length + 1).replace(/\\/g, '/')
          const base = path.posix.basename(rel)
          if (rel && !/^\[.+\]$/.test(base) && rel !== '.git' && !rel.startsWith('.git/') && !rel.startsWith('node_modules/') && !rel.includes('/node_modules/')) {
            res = rel
          }
        }
      } catch { res = null }
      if (normCache.size < 1000) normCache.set(raw, res)
      return res
    }
    const recordRead = input => {
      if (truncated) return
      const rel = toRel(input)
      if (!rel || readFiles.has(rel)) return
      if (readFiles.size >= MAX_READ_FILES) {
        truncated = true
        return
      }
      readFiles.add(rel)
    }

    const origReadFileSync = fs.readFileSync
    fs.readFileSync = function(p, ...rest) {
      recordRead(p)
      return origReadFileSync.call(this, p, ...rest)
    }
    const origReadFile = fs.readFile
    fs.readFile = function(p, ...rest) {
      recordRead(p)
      return origReadFile.call(this, p, ...rest)
    }
    if (fs.promises && typeof fs.promises.readFile === 'function') {
      const origPromisesReadFile = fs.promises.readFile
      fs.promises.readFile = function(p, ...rest) {
        recordRead(p)
        return origPromisesReadFile.call(this, p, ...rest)
      }
    }
  }

  process.once('exit', () => {
    const endAt = Date.now()
    try { fs.appendFileSync(trace + '.end', endAt + '\n') } catch {}
    if (depsDir && projectRoot) {
      try {
        origMkdirSync.call(fs, depsDir, { recursive: true })
        origWriteFileSync.call(fs, path.join(depsDir, `${process.pid}.json`), JSON.stringify({
          pid: process.pid,
          file: testFile,
          durationMs: Math.max(0, endAt - startAt),
          readFiles: [...readFiles],
          truncated,
        }))
      } catch {}
    }
  })

  // 对孙进程派生：仅当调用方未显式指定 env 时，兜底删除继承来的 NODE_TEST_CONTEXT（防止内层 node --test 被判递归而跳过）。
  // 若开启了 V8 覆盖率采集，仅为未显式传入 env 的直接子进程分配独立 children/<pid>/ 目录，避免污染外层目录或嵌套门禁。
  // 若调用方显式传了 opts.env（例如内层门禁 runGate/observeNode 自己构造的 env），完全尊重其配置，绝不改写。
  const childCovDir = covDir ? path.join(covDir, 'children', String(process.pid)) : ''
  const inheritedEnv = extra => {
    const out = { ...process.env, ...(extra || {}) }
    if ('NODE_TEST_CONTEXT' in out) delete out.NODE_TEST_CONTEXT
    if (childCovDir && !(extra && 'NODE_V8_COVERAGE' in extra)) {
      try { origMkdirSync.call(fs, childCovDir, { recursive: true }) } catch {}
      out.NODE_V8_COVERAGE = childCovDir
    }
    return out
  }
  const wrapWithEnv = (fn, buildArgs) => {
    const origFn = require('node:child_process')[fn]
    if (typeof origFn !== 'function') return
    require('node:child_process')[fn] = function(...args) {
      const res = buildArgs(args)
      return origFn.apply(this, res)
    }
  }
  const isOptsObj = v => v && typeof v === 'object' && !Array.isArray(v) && typeof v !== 'function'
  const injectOptions = (args, hasTrailingCallback) => {
    const end = hasTrailingCallback && typeof args[args.length - 1] === 'function' ? args.length - 1 : args.length
    if (end > 0 && isOptsObj(args[end - 1])) {
      const o = args[end - 1]
      args[end - 1] = { ...o, env: o.env === undefined ? inheritedEnv() : o.env }
    } else if (end < args.length) {
      args.splice(end, 0, { env: inheritedEnv() })
    } else {
      args.push({ env: inheritedEnv() })
    }
    return args
  }
  for (const fn of ['spawn', 'spawnSync', 'execFileSync', 'fork']) {
    wrapWithEnv(fn, args => injectOptions(args, false))
  }
  wrapWithEnv('execFile', args => injectOptions(args, true))
  for (const fn of ['exec', 'execSync']) {
    wrapWithEnv(fn, args => {
      if (typeof args[1] === 'function') return [args[0], { env: inheritedEnv() }, args[1], ...args.slice(2)]
      if (args[1] === undefined) return [args[0], { env: inheritedEnv() }, ...args.slice(2)]
      const o = args[1]
      args[1] = { ...o, env: o.env === undefined ? inheritedEnv() : o.env }
      return args
    })
  }
  require('node:module').syncBuiltinESMExports()
}
