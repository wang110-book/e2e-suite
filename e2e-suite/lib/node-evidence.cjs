// 记录 node --test 启动的测试文件；测试自己 spawn 的孙进程仍保留 .git 写守卫，只去掉本探针。
if (process.env.NODE_TEST_CONTEXT === 'child-v8' && process.env.E2E_GATE_TRACE && process.argv[1]) {
  const fs = require('node:fs')
  const trace = process.env.E2E_GATE_TRACE
  fs.appendFileSync(trace, JSON.stringify({ file: fs.realpathSync(process.argv[1]), at: Date.now() }) + '\n')
  process.once('exit', () => {
    try { fs.appendFileSync(trace + '.end', Date.now() + '\n') } catch {}
  })
  // Remove only our evidence probe from NODE_OPTIONS so grandchildren don't trace as direct test files,
  // but preserve --require git-write-guard.cjs and other user-provided flags.
  const orig = process.env.NODE_OPTIONS || ''
  const cleaned = orig.replace(/\s*--test-reporter=[^\s]+/g, '')
    .replace(/\s*--require\s+(?:"[^"]*node-evidence\.cjs"|[^\s]*node-evidence\.cjs)/g, '').trim()
  if (cleaned) process.env.NODE_OPTIONS = cleaned
  else delete process.env.NODE_OPTIONS
  delete process.env.E2E_GATE_TRACE
  delete process.env.E2E_GATE_NODE_OPTIONS
  if (process.env.E2E_GATE_METHOD_SPEC) require('./node-method-probe.cjs')
}
