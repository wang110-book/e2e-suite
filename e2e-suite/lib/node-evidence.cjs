// 记录 node --test 启动的测试文件；测试自己 spawn 的孙进程仍保留 .git 写守卫，但剥离外层证据 reporter 与 NODE_TEST_CONTEXT。
const cleanGrandchildEnv = env => {
  if (!env || typeof env !== 'object') return env
  const out = { ...env }
  if (out.NODE_OPTIONS) {
    out.NODE_OPTIONS = String(out.NODE_OPTIONS)
      .replace(/\s*--test-reporter(?:-destination)?=(?:"[^"]*"|\S+)/g, '')
      .replace(/\s*--require\s+(?:"[^"]*node-evidence\.cjs"|[^\s]*node-evidence\.cjs)/g, '').trim()
    if (!out.NODE_OPTIONS) delete out.NODE_OPTIONS
  }
  // 测试内部再 spawn `node --test`（跑临时子项目）时，若携带外层 worker 的 NODE_TEST_CONTEXT，
  // Node 会误判为「测试文件内递归调用 node:test」而跳过全部测试并输出 0 字节。
  // 注意：只剥离孙进程 env，绝不删当前 worker 自身的 process.env.NODE_TEST_CONTEXT（Node runner 自身需要它）。
  if ('NODE_TEST_CONTEXT' in out) delete out.NODE_TEST_CONTEXT
  if (out.E2E_GATE_TRACE) delete out.E2E_GATE_TRACE
  return out
}

if (process.env.NODE_TEST_CONTEXT === 'child-v8' && process.env.E2E_GATE_TRACE && process.argv[1]) {
  const fs = require('node:fs')
  const trace = process.env.E2E_GATE_TRACE
  fs.appendFileSync(trace, JSON.stringify({ file: fs.realpathSync(process.argv[1]), at: Date.now() }) + '\n')
  process.once('exit', () => {
    try { fs.appendFileSync(trace + '.end', Date.now() + '\n') } catch {}
  })
  const orig = process.env.NODE_OPTIONS || ''
  const cleaned = orig.replace(/\s*--test-reporter(?:-destination)?=(?:"[^"]*"|\S+)/g, '')
    .replace(/\s*--require\s+(?:"[^"]*node-evidence\.cjs"|[^\s]*node-evidence\.cjs)/g, '').trim()
  // 只改本进程的 NODE_OPTIONS 供孙进程继承（当前 runner 已加载完 reporter，不受影响）
  if (cleaned) process.env.NODE_OPTIONS = cleaned
  else delete process.env.NODE_OPTIONS
  delete process.env.E2E_GATE_TRACE
  delete process.env.E2E_GATE_NODE_OPTIONS
  if (process.env.E2E_GATE_METHOD_SPEC) require('./node-method-probe.cjs')

  const cp = require('node:child_process')
  for (const fn of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']) {
    const origFn = cp[fn]
    if (typeof origFn !== 'function') continue
    cp[fn] = function(...args) {
      if (args.length && typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null) {
        args[args.length - 1] = { ...args[args.length - 1], env: cleanGrandchildEnv(args[args.length - 1].env || process.env) }
      } else {
        args.push({ env: cleanGrandchildEnv(process.env) })
      }
      return origFn.apply(this, args)
    }
  }
  for (const fn of ['exec', 'execSync']) {
    const origFn = cp[fn]
    if (typeof origFn !== 'function') continue
    cp[fn] = function(cmd, opts, cb) {
      if (typeof opts === 'function' || opts === undefined) { cb = opts || cb; opts = {} }
      opts = { ...(opts || {}), env: cleanGrandchildEnv(opts.env || process.env) }
      if (typeof cb === 'function') return origFn.call(this, cmd, opts, cb)
      return origFn.call(this, cmd, opts)
    }
  }
  require('node:module').syncBuiltinESMExports()
}
