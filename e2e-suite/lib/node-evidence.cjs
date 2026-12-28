// 记录 node --test 启动的测试文件；测试自己 spawn 的孙进程仍保留 .git 写守卫，但不继承外层证据采集 reporter。
if (process.env.NODE_TEST_CONTEXT === 'child-v8' && process.env.E2E_GATE_TRACE && process.argv[1]) {
  const fs = require('node:fs')
  const path = require('node:path')
  const util = require('node:util')
  const crypto = require('node:crypto')
  const { fileURLToPath } = require('node:url')
  const startAt = Date.now()
  const workerId = `${process.pid}-${crypto.randomUUID()}`
  const trace = process.env.E2E_GATE_TRACE
  const testFile = fs.realpathSync(process.argv[1])
  const covDir = process.env.E2E_GATE_COV_DIR || ''
  const depsDir = process.env.E2E_GATE_DEPS_DIR || ''
  const projectRoot = process.env.E2E_GATE_PROJECT_ROOT || ''

  fs.appendFileSync(trace, JSON.stringify({ file: testFile, pid: process.pid, workerId, at: startAt }) + '\n')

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
  if (covDir) {
    delete process.env.NODE_V8_COVERAGE
    delete process.env.E2E_GATE_OWN_CHILD_COV
  }

  const origWriteFileSync = fs.writeFileSync
  const origMkdirSync = fs.mkdirSync
  const origRealpathNative = fs.realpathSync.native || fs.realpathSync
  const MAX_READ_FILES = 500
  const MAX_NORM_CACHE = 2000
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
      const cacheKey = path.isAbsolute(raw) ? raw : `${process.cwd()}\0${raw}`
      if (normCache.has(cacheKey)) {
        const val = normCache.get(cacheKey)
        normCache.delete(cacheKey)
        normCache.set(cacheKey, val)
        return val
      }
      let res = null
      try {
        let resolved = path.resolve(raw)
        try { resolved = origRealpathNative(resolved) } catch {}
        const cmp = isWin ? resolved.toLowerCase() : resolved
        if (cmp.startsWith(rootCmp + sep)) {
          const rel = path.relative(rootReal, resolved).replace(/\\/g, '/')
          const base = path.posix.basename(rel)
          if (rel && !/^\[.+\]$/.test(base) && rel !== '.git' && !rel.startsWith('.git/') && !rel.startsWith('node_modules/') && !rel.includes('/node_modules/')) {
            res = rel
          }
        }
      } catch { res = null }
      if (normCache.size >= MAX_NORM_CACHE) {
        const oldest = normCache.keys().next().value
        if (oldest !== undefined) normCache.delete(oldest)
      }
      normCache.set(cacheKey, res)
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

    const wrapFirstArg = (obj, method) => {
      const origFn = obj && obj[method]
      if (typeof origFn !== 'function') return
      obj[method] = function(p, ...rest) {
        recordRead(p)
        return origFn.call(this, p, ...rest)
      }
    }
    for (const method of ['readFileSync', 'readFile', 'createReadStream', 'openSync', 'open', 'readdirSync', 'readdir']) {
      wrapFirstArg(fs, method)
    }
    if (fs.promises) {
      for (const method of ['readFile', 'open', 'readdir']) {
        wrapFirstArg(fs.promises, method)
      }
    }
  }

  process.once('exit', () => {
    const endAt = Date.now()
    try { fs.appendFileSync(trace + '.end', endAt + '\n') } catch {}
    if (depsDir && projectRoot) {
      try {
        origMkdirSync.call(fs, depsDir, { recursive: true })
        origWriteFileSync.call(fs, path.join(depsDir, `${workerId}.json`), JSON.stringify({
          pid: process.pid,
          workerId,
          file: testFile,
          durationMs: Math.max(0, endAt - startAt),
          readFiles: [...readFiles],
          truncated,
        }), { flag: 'wx' })
      } catch {}
    }
  })

  // 对孙进程派生：
  // - 未显式指定 env 时，继承 process.env，删除 NODE_TEST_CONTEXT 并注入独立 children/<workerId>/。
  // - 显式指定 env 时，若未设置 NODE_V8_COVERAGE 且非内层门禁(E2E_GATE_TRACE)，浅拷贝注入覆盖率并清除 child-v8。
  const childCovDir = covDir ? path.join(covDir, 'children', workerId) : ''
  const ensureChildCovDir = () => {
    if (!childCovDir) return ''
    try { origMkdirSync.call(fs, childCovDir, { recursive: true }) } catch {}
    return childCovDir
  }
  const inheritedEnv = extra => {
    const out = { ...process.env, ...(extra || {}) }
    if ('NODE_TEST_CONTEXT' in out) delete out.NODE_TEST_CONTEXT
    if (childCovDir && !(extra && ('NODE_V8_COVERAGE' in extra || 'E2E_GATE_NO_CHILD_COV' in extra))) {
      const cDir = ensureChildCovDir()
      out.NODE_V8_COVERAGE = cDir
      out.E2E_GATE_OWN_CHILD_COV = cDir
    }
    return out
  }
  const mergeExplicitEnv = envObj => {
    if (!envObj || typeof envObj !== 'object') return inheritedEnv()
    if ('NODE_V8_COVERAGE' in envObj || 'E2E_GATE_TRACE' in envObj ||
        'E2E_GATE_METHOD_DIR' in envObj || 'E2E_GATE_METHOD_SPEC' in envObj ||
        'E2E_GATE_NO_CHILD_COV' in envObj) return envObj
    const copy = { ...envObj }
    if (copy.NODE_TEST_CONTEXT === 'child-v8') delete copy.NODE_TEST_CONTEXT
    if (childCovDir) {
      const cDir = ensureChildCovDir()
      copy.NODE_V8_COVERAGE = cDir
      copy.E2E_GATE_OWN_CHILD_COV = cDir
    }
    return copy
  }
  const cp = require('node:child_process')
  const wrapWithEnv = (fn, buildArgs) => {
    const origFn = cp[fn]
    if (typeof origFn !== 'function') return
    const wrapped = function(...args) {
      const res = buildArgs(args)
      return origFn.apply(this, res)
    }
    // Preserve [util.promisify.custom] (critical for util.promisify(exec/execFile) returning { stdout, stderr }).
    const custom = origFn[util.promisify.custom]
    if (typeof custom === 'function') {
      wrapped[util.promisify.custom] = function(...args) {
        const res = buildArgs(args)
        return custom.apply(this, res)
      }
    }
    cp[fn] = wrapped
  }
  const isOptsObj = v => v && typeof v === 'object' && !Array.isArray(v) && typeof v !== 'function'
  const injectOptions = (args, optsIdx, hasTrailingCallback) => {
    const end = hasTrailingCallback && typeof args[args.length - 1] === 'function' ? args.length - 1 : args.length
    if (end > optsIdx && isOptsObj(args[optsIdx])) {
      const o = args[optsIdx]
      args[optsIdx] = { ...o, env: o.env === undefined ? inheritedEnv() : mergeExplicitEnv(o.env) }
    } else if (end > optsIdx && args[optsIdx] == null) {
      args[optsIdx] = { env: inheritedEnv() }
    } else if (end > 0 && isOptsObj(args[end - 1])) {
      const o = args[end - 1]
      args[end - 1] = { ...o, env: o.env === undefined ? inheritedEnv() : mergeExplicitEnv(o.env) }
    } else if (end < args.length) {
      args.splice(end, 0, { env: inheritedEnv() })
    } else {
      args.push({ env: inheritedEnv() })
    }
    return args
  }
  for (const fn of ['spawn', 'spawnSync', 'execFileSync', 'fork']) {
    wrapWithEnv(fn, args => injectOptions(args, 2, false))
  }
  wrapWithEnv('execFile', args => injectOptions(args, 2, true))
  for (const fn of ['exec', 'execSync']) {
    wrapWithEnv(fn, args => {
      if (typeof args[1] === 'function') return [args[0], { env: inheritedEnv() }, args[1], ...args.slice(2)]
      if (args[1] == null) return [args[0], { env: inheritedEnv() }, ...args.slice(2)]
      const o = args[1]
      args[1] = { ...o, env: o.env === undefined ? inheritedEnv() : mergeExplicitEnv(o.env) }
      return args
    })
  }
  require('node:module').syncBuiltinESMExports()
}
