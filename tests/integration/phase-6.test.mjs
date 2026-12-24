import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'

const CLI_PATH = path.resolve('e2e-suite/lib/gate-cli.mjs')
const SERVER_PATH = path.resolve('e2e-suite/mcp/server.mjs')

function gitHead(root) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
}

function vitestShimFiles() {
  return {
    'package.json': JSON.stringify({
      name: 'vitest-fixture',
      type: 'module',
      scripts: { test: 'node ./shim-vitest.mjs' },
    }),
    'vitest.config.ts': 'export default {}\n',
    'math.mjs': 'export function add(a, b) { return a + b }\n',
    'tests/math.test.ts': [
      "import { test, expect } from 'vitest'",
      "import { add } from '../math.mjs'",
      "test('add two numbers', () => {",
      '  expect(add(2, 3)).toBe(5)',
      '})',
      '',
    ].join('\n'),
    'shim-vitest.mjs': [
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      "import { pathToFileURL } from 'node:url'",
      "const files = fs.readdirSync('tests').filter(f => /\\.(test|spec)\\.[cm]?[jt]sx?$/.test(f)).sort()",
      "if (!files.length) { console.log('No test files found, exiting with code 1'); process.exit(1) }",
      "let passed = 0, failed = 0",
      "const cases = []",
      "const runAll = async () => {",
      "  for (const f of files) {",
      "    const rel = 'tests/' + f",
      "    if (f.includes('unregistered')) continue",
      "    const src = fs.readFileSync(rel, 'utf8')",
      "    const tests = [...src.matchAll(/test\\(\\s*['\"]([^'\"]+)['\"]/g)].map(m => m[1])",
      "    if (!tests.length) continue",
      "    const mod = await import(pathToFileURL(path.resolve('math.mjs')).href + '?t=' + Date.now() + Math.random())",
      "    let fileFailed = false",
      "    const fileOut = []",
      "    for (const name of tests) {",
      "      let ok = true",
      "      if (src.includes('add(2, 3)') && src.includes('.toBe(5)')) ok = mod.add(2, 3) === 5",
      "      else if (src.includes('add(10, 5)') && src.includes('.toBe(15)')) ok = mod.add(10, 5) === 15",
      "      if (ok) { passed++; fileOut.push('   ✓ ' + name + ' 1ms') }",
      "      else { failed++; fileFailed = true; fileOut.push('FAIL  ' + rel + ' > ' + name) }",
      "    }",
      "    console.log((fileFailed ? ' ❯ ' : ' ✓ ') + rel + ' (' + tests.length + ' tests) 2ms')",
      "    for (const l of fileOut) console.log(l)",
      "  }",
      "  const total = passed + failed",
      "  console.log(' Test Files  ' + (failed ? '1 failed' : '1 passed') + ' (1)')",
      "  console.log('      Tests  ' + (failed ? failed + ' failed | ' : '') + passed + ' passed (' + total + ')')",
      "  process.exit(failed ? 1 : 0)",
      "}",
      "runAll()",
      '',
    ].join('\n'),
  }
}

test('vitest 端到端：基线保护、回归拦截、TS expect 弱化复核、漏发现诊断与 L5 重放回退', t => {
  const root = tmpProject(vitestShimFiles())
  t.after(() => cleanup(root))
  commitFixture(root)

  const svc = createProjectService('p6-vitest', { defaultView: 'full' })
  svc.bind([root])
  const binding = svc.call('project_overview').project.binding
  const call = (name, args = {}) => svc.call(name, { binding, ...args })

  // 1) 基线建立成功（含 .test.ts 断言链摘要）
  const prep = call('baseline_prepare', { requirement: 'vitest add' })
  assert.equal(prep.decision, 'pass', JSON.stringify(prep))
  assert.equal(prep.runner, 'vitest')

  // 2) 回归拦截
  fs.writeFileSync(path.join(root, 'math.mjs'), 'export function add(a, b) { return a - b }\n')
  const reg = runGate(root, { force: true, full: true })
  assert.equal(reg.decision, 'block')
  assert.ok(reg.failing.some(n => n.includes('add two numbers')))

  // 3) 断言弱化触发 assertion-review
  fs.writeFileSync(path.join(root, 'math.mjs'), 'export function add(a, b) { return a + b }\n')
  const testPath = path.join(root, 'tests/math.test.ts')
  const origTest = fs.readFileSync(testPath, 'utf8')
  fs.writeFileSync(testPath, origTest.replace('.toBe(5)', '.toBeTruthy()'))
  const weak = runGate(root, { force: true, full: true })
  assert.equal(weak.decision, 'unevaluated')
  assert.equal(weak.reason, 'assertion-review')
  fs.writeFileSync(testPath, origTest)

  // 4) 未被运行器发现的新增测试文件触发 tests-not-discovered
  const unreg = path.join(root, 'tests/unregistered.test.ts')
  fs.writeFileSync(unreg, "import { test, expect } from 'vitest'\ntest('hidden', () => expect(1).toBe(1))\n")
  const undisc = runGate(root, { force: true, full: true })
  assert.equal(undisc.decision, 'unevaluated')
  assert.equal(undisc.reason, 'tests-not-discovered')
  fs.rmSync(unreg)

  // 5) L5 回归测试隔离重放（bugCommit 失败、fixedCommit 通过且常规发现）-> 应用 -> 撤销
  call('settings_update', {
    operationId: randomUUID(),
    revision: call('settings_get').revision,
    patch: { level: 5, mode: 'autonomous', taskRepair: true, repairLimit: 3 },
  })
  fs.writeFileSync(path.join(root, 'math.mjs'), 'export function add(a, b) { return a === 10 ? 0 : a + b }\n')
  commitFixture(root)
  const bugCommit = gitHead(root)

  fs.writeFileSync(path.join(root, 'math.mjs'), 'export function add(a, b) { return a + b }\n')
  commitFixture(root)
  const fixedCommit = gitHead(root)

  const cand = call('l5_assets', {
    action: 'propose',
    kind: 'regression-test',
    file: 'tests/math-edge.test.ts',
    testName: 'add ten and five',
    content: "import { test, expect } from 'vitest'\nimport { add } from '../math.mjs'\ntest('add ten and five', () => expect(add(10, 5)).toBe(15))\n",
    bugCommit,
    fixedCommit,
  })
  const verified = call('l5_assets', { action: 'verify', candidateId: cand.candidate.id })
  assert.equal(verified.verification.ok, true, JSON.stringify(verified.verification))
  assert.equal(verified.verification.bugFailed, true)
  assert.equal(verified.verification.fixedPassed, true)
  assert.equal(verified.verification.regularDiscovered, true)
  call('l5_assets', { action: 'apply', candidateId: cand.candidate.id })
  assert.equal(fs.existsSync(path.join(root, 'tests/math-edge.test.ts')), true)
  const reverted = call('l5_assets', { action: 'revert', candidateId: cand.candidate.id })
  assert.equal(reverted.candidate.status, 'reverted')
  assert.equal(fs.existsSync(path.join(root, 'tests/math-edge.test.ts')), false)
})

test('jest 端到端：基线保护、回归拦截、断言弱化复核与漏发现诊断', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({
      name: 'jest-fixture',
      type: 'module',
      scripts: { test: 'node ./shim-jest.mjs' },
    }),
    'jest.config.js': 'export default {}\n',
    'calc.mjs': 'export function mul(a, b) { return a * b }\n',
    'tests/calc.test.ts': [
      "import { test, expect } from '@jest/globals'",
      "import { mul } from '../calc.mjs'",
      "test('mul numbers', () => {",
      '  expect(mul(3, 4)).toBe(12)',
      '})',
      '',
    ].join('\n'),
    'shim-jest.mjs': [
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      "import { pathToFileURL } from 'node:url'",
      "const files = fs.readdirSync('tests').filter(f => /\\.(test|spec)\\.[cm]?[jt]sx?$/.test(f)).sort()",
      "let passed = 0, failed = 0",
      "const runAll = async () => {",
      "  for (const f of files) {",
      "    if (f.includes('skipme')) continue",
      "    const rel = 'tests/' + f",
      "    const mod = await import(pathToFileURL(path.resolve('calc.mjs')).href + '?t=' + Date.now())",
      "    const ok = mod.mul(3, 4) === 12",
      "    console.log((ok ? 'PASS ' : 'FAIL ') + rel)",
      "    if (ok) { passed++; console.log('  ✓ mul numbers (2 ms)') }",
      "    else { failed++; console.log('  ✕ mul numbers (2 ms)') }",
      "  }",
      "  console.log('Tests:       ' + (failed ? failed + ' failed, ' : '') + passed + ' passed, ' + (passed + failed) + ' total')",
      "  process.exit(failed ? 1 : 0)",
      "}",
      "runAll()",
      '',
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  const prep = runGate(root, { prepare: true })
  assert.equal(prep.decision, 'pass', JSON.stringify(prep))
  assert.equal(prep.runner, 'jest')

  fs.writeFileSync(path.join(root, 'calc.mjs'), 'export function mul(a, b) { return a + b }\n')
  const reg = runGate(root, { force: true, full: true })
  assert.equal(reg.decision, 'block')

  fs.writeFileSync(path.join(root, 'calc.mjs'), 'export function mul(a, b) { return a * b }\n')
  const testPath = path.join(root, 'tests/calc.test.ts')
  const orig = fs.readFileSync(testPath, 'utf8')
  fs.writeFileSync(testPath, orig.replace('.toBe(12)', '.toBeDefined()'))
  const weak = runGate(root, { force: true, full: true })
  assert.equal(weak.decision, 'unevaluated')
  assert.equal(weak.reason, 'assertion-review')
  fs.writeFileSync(testPath, orig)

  const skipFile = path.join(root, 'tests/skipme.test.ts')
  fs.writeFileSync(skipFile, "test('ignored', () => expect(1).toBe(1))\n")
  const undisc = runGate(root, { force: true, full: true })
  assert.equal(undisc.decision, 'unevaluated')
  assert.equal(undisc.reason, 'tests-not-discovered')
})

test('多宿主实测：CLI doctor/run 退出码契约与 MCP stdio 异步 gate_model 全链路', async t => {
  const root = tmpProject({
    'package.json': '{"scripts":{"test":"node --test"}}',
    'tests/ok.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('ok', () => assert.equal(1, 1))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)

  // 1) CLI 宿主实测：doctor + run --ci
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  // 这两条入口模拟无桌面宿主的 CLI 和 stdio，不能继承启动测试的编辑器标识。
  for (const key of ['E2E_SUITE_HOST','ZCODE_PROJECT_DIR','CLAUDE_PROJECT_DIR','CODEX_CI','CODEX_SANDBOX','VSCODE_PID']) {
    delete env[key]
  }
  const doctor = spawnSync(process.execPath, [CLI_PATH, 'doctor', root], { encoding: 'utf8', env })
  assert.equal(doctor.status, 0, doctor.stderr)
  const docJson = JSON.parse(doctor.stdout)
  assert.equal(docJson.host.host, 'cli')
  assert.equal(docJson.runner, 'node-test')
  assert.equal(docJson.gateModel.enabled, false)
  assert.ok(Array.isArray(docJson.matrix))
  assert.ok(docJson.matrix.some(r => r.id === 'rhino-desktop-host' && r.status === 'unverified-external'))

  const runPass = spawnSync(process.execPath, [CLI_PATH, 'run', root, '--ci'], { encoding: 'utf8', env })
  assert.equal(runPass.status, 0, runPass.stderr)
  assert.equal(JSON.parse(runPass.stdout).decision, 'pass')

  // 2) MCP stdio 宿主实测：initialize + project_overview(host) + 异步 gate_model(test_connection/analyze)
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'MCP stdio async OK' } }] }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  t.after(() => server.close())

  const child = spawn(process.execPath, [SERVER_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, E2E_SUITE_SESSION_ID: 'stdio-p6' },
  })
  t.after(() => { if (!child.killed) child.kill() })

  const pending = new Map()
  let buf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buf += chunk
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (msg.method === 'roots/list') {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { roots: [{ uri: pathToFileURL(root).href }] } }) + '\n')
        continue
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
      }
    }
  })

  let seq = 0
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq
    const timer = setTimeout(() => { pending.delete(id); reject(Error('RPC timeout: ' + method)) }, 10000)
    pending.set(id, msg => { clearTimeout(timer); resolve(msg) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })

  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: { roots: { listChanged: true } }, clientInfo: { name: 'test', version: '1.0' } })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  await new Promise(resolve => setTimeout(resolve, 250))

  const ovMsg = await rpc('tools/call', { name: 'project_overview', arguments: { view: 'full' } })
  assert.equal(ovMsg.result.isError, false, JSON.stringify(ovMsg))
  const ov = ovMsg.result.structuredContent
  assert.equal(ov.host.host, 'mcp-stdio')
  assert.equal(ov.host.surfaces.sessionIsolation, true)
  assert.ok(ov.l5)
  assert.ok(ov.gateModel)
  const binding = ov.project.binding

  const cfgMsg = await rpc('tools/call', {
    name: 'gate_model',
    arguments: {
      binding,
      action: 'configure',
      enabled: true,
      provider: 'openai-compatible',
      authMode: 'api-key',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'stdio-mock',
      apiKey: 'sk-stdio-123456',
      maxCallsPerDay: 5,
    },
  })
  assert.equal(cfgMsg.result.isError, false, JSON.stringify(cfgMsg))
  assert.equal(cfgMsg.result.structuredContent.apiKeyPreview, 'sk-***3456')

  const connMsg = await rpc('tools/call', { name: 'gate_model', arguments: { binding, action: 'test_connection' } })
  assert.equal(connMsg.result.isError, false, JSON.stringify(connMsg))
  assert.equal(connMsg.result.structuredContent.ok, true)

  const draftConnMsg = await rpc('tools/call', {
    name: 'gate_model',
    arguments: {
      binding,
      action: 'test_connection',
      scope: 'global',
      provider: 'openai-compatible',
      authMode: 'api-key',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'stdio-draft',
      apiKey: 'sk-draft-654321',
    },
  })
  assert.equal(draftConnMsg.result.isError, false, JSON.stringify(draftConnMsg))
  assert.equal(draftConnMsg.result.structuredContent.ok, true)
  assert.equal(draftConnMsg.result.structuredContent.model, 'stdio-draft')

  const copyGlobalMsg = await rpc('tools/call', {
    name: 'gate_model',
    arguments: {
      binding,
      action: 'configure',
      scope: 'global',
      enabled: true,
      provider: 'openai-compatible',
      authMode: 'api-key',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'stdio-global',
      copySecretFrom: 'project',
    },
  })
  assert.equal(copyGlobalMsg.result.isError, false, JSON.stringify(copyGlobalMsg))
  assert.equal(copyGlobalMsg.result.structuredContent.secrets.global.hasApiKey, true)

  const anaMsg = await rpc('tools/call', { name: 'gate_model', arguments: { binding, action: 'analyze', prompt: 'stdio test' } })
  assert.equal(anaMsg.result.isError, false, JSON.stringify(anaMsg))
  assert.equal(anaMsg.result.structuredContent.ok, true)
  assert.equal(anaMsg.result.structuredContent.analysis, 'MCP stdio async OK')
  assert.equal(anaMsg.result.structuredContent.gateVerdictUnchanged, true)
})
