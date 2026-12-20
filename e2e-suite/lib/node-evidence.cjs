// 仅记录 node --test 启动的测试文件。不要将探针继续传给测试启动的子进程。
if (process.env.NODE_TEST_CONTEXT === 'child-v8' && process.env.E2E_GATE_TRACE && process.argv[1]) {
  const fs = require('node:fs')
  const trace = process.env.E2E_GATE_TRACE
  fs.appendFileSync(trace, JSON.stringify({file:fs.realpathSync(process.argv[1]),at:Date.now()}) + '\n')
  process.once('exit', () => {
    try { fs.appendFileSync(trace + '.end', Date.now() + '\n') } catch {}
  })
  delete process.env.E2E_GATE_TRACE
  if (process.env.E2E_GATE_NODE_OPTIONS) process.env.NODE_OPTIONS = process.env.E2E_GATE_NODE_OPTIONS
  else delete process.env.NODE_OPTIONS
  delete process.env.E2E_GATE_NODE_OPTIONS
  if (process.env.E2E_GATE_METHOD_SPEC) require('./node-method-probe.cjs')
}
