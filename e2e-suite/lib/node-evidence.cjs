// 记录 node --test 启动的测试文件；测试自己 spawn 的孙进程仍保留 .git 写守卫，但不继承外层证据采集 reporter。
if (process.env.NODE_TEST_CONTEXT === 'child-v8' && process.env.E2E_GATE_TRACE && process.argv[1]) {
  const fs = require('node:fs')
  const trace = process.env.E2E_GATE_TRACE
  fs.appendFileSync(trace, JSON.stringify({ file: fs.realpathSync(process.argv[1]), at: Date.now() }) + '\n')
  process.once('exit', () => {
    try { fs.appendFileSync(trace + '.end', Date.now() + '\n') } catch {}
  })
  // 清理本进程的 NODE_OPTIONS（仅去掉门禁注入的 reporter 与 node-evidence 探针，保留 git-write-guard 等用户参数），
  // 供后续未显式指定 env 的孙进程安全继承，不再污染外层 reporter 输出文件。
  const orig = process.env.NODE_OPTIONS || ''
  const cleaned = orig.replace(/\s*--test-reporter(?:-destination)?=(?:"[^"]*"|\S+)/g, '')
    .replace(/\s*--require\s+(?:"[^"]*node-evidence\.cjs"|[^\s]*node-evidence\.cjs)/g, '').trim()
  if (cleaned) process.env.NODE_OPTIONS = cleaned
  else delete process.env.NODE_OPTIONS
  delete process.env.E2E_GATE_TRACE
  delete process.env.E2E_GATE_NODE_OPTIONS
  if (process.env.E2E_GATE_METHOD_SPEC) require('./node-method-probe.cjs')

  // 对孙进程派生：仅当调用方未显式指定 env 时，兜底删除继承来的 NODE_TEST_CONTEXT（防止内层 node --test 被判递归而跳过）。
  // 若调用方显式传了 opts.env（例如内层门禁 runGate/observeNode 自己构造的 env），完全尊重其配置，绝不改写。
  const inheritedEnv = extra => {
    const out = { ...process.env, ...(extra || {}) }
    if ('NODE_TEST_CONTEXT' in out) delete out.NODE_TEST_CONTEXT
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
  const findOptsIndex = args => {
    const last = args[args.length - 1]
    return (last && typeof last === 'object' && !Array.isArray(last) && typeof last !== 'function') ? args.length - 1 : -1
  }
  for (const fn of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']) {
    wrapWithEnv(fn, args => {
      const idx = findOptsIndex(args)
      if (idx >= 0) {
        const o = args[idx]
        args[idx] = { ...o, env: o.env === undefined ? inheritedEnv() : o.env }
      } else {
        args.push({ env: inheritedEnv() })
      }
      return args
    })
  }
  for (const fn of ['exec', 'execSync']) {
    wrapWithEnv(fn, args => {
      if (typeof args[1] === 'function' || args[1] === undefined) {
        return args[1] === undefined ? [args[0], { env: inheritedEnv() }] : args
      }
      const o = args[1]
      args[1] = { ...o, env: o.env === undefined ? inheritedEnv() : o.env }
      return args
    })
  }
  require('node:module').syncBuiltinESMExports()
}
