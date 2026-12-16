import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { fixture, observe, assertRejected, assertVerified } from '../harness/method-evidence.mjs'

const header = "import test from 'node:test'\nimport assert from 'node:assert/strict'\n" +
  "import { bulk } from '../price.mjs'\n"
function taskFixture(t, body) {
  const f = fixture(t, 'node-test', 'direct')
  f.write(header + body)
  return f
}

test('Node excludes collection interleaved with a running asynchronous test', t => {
  const f = taskFixture(t,
    'let release\n' +
    'const collectionDone = new Promise(r => { release = r })\n' +
    "test('early', async () => { await collectionDone; assert.ok(true) })\n" +
    'await new Promise(r => setImmediate(r))\n' +
    'bulk(3) // Only collection invokes the planned implementation.\n' +
    "test('acceptance', () => assert.ok(true))\n" +
    'release()\n')
  f.step('verify')
  assertRejected(f, observe(f, 'interleaved-collection'))
})

test('Node includes real tests registered after top-level await and an earlier completed test', t => {
  const f = taskFixture(t,
    "test('early', () => assert.ok(true))\n" +
    'await new Promise(r => setImmediate(r))\n' +
    "test('acceptance', () => assert.equal(bulk(3), 75))\n")
  f.step('verify')
  assertVerified(f, observe(f, 'late-test-registration'))
})

test('Node retains test ownership when awaiting a Promise created by module collection', t => {
  const f = taskFixture(t,
    'const outside = Promise.resolve(3)\n' +
    "test('acceptance', async () => { assert.equal(bulk(await outside), 75) })\n")
  f.step('verify')
  assertVerified(f, observe(f, 'await-external-promise'))
})

test('Node does not grant collection ownership when it awaits a Promise created by a test', t => {
  const f = taskFixture(t,
    'let createdInTest, release\n' +
    'const collectionDone = new Promise(r => { release = r })\n' +
    "test('early', async () => { createdInTest = Promise.resolve(3); await collectionDone })\n" +
    'await new Promise(r => setImmediate(r))\n' +
    'bulk(await createdInTest)\n' +
    "test('acceptance', () => assert.ok(true))\n" +
    'release()\n')
  f.step('verify')
  assertRejected(f, observe(f, 'collection-awaits-test-promise'))
})

test('Node excludes detached callbacks belonging to a test that has already finished', t => {
  const f = taskFixture(t,
    "test('early', () => { setTimeout(() => bulk(3), 10) })\n" +
    "test('acceptance', async () => { await new Promise(r => setTimeout(r, 40)); assert.ok(true) })\n")
  f.step('verify')
  assertRejected(f, observe(f, 'detached-after-test'))
})

test('Node collects concurrent subtests and allows an unrelated all-skipped worker', t => {
  const f = taskFixture(t,
    "test('acceptance', { concurrency: 2 }, async t => {\n" +
    '  await Promise.all([\n' +
    "    t.test('parallel-a', async () => { await Promise.resolve(); assert.equal(bulk(3), 75) }),\n" +
    "    t.test('parallel-b', async () => { await new Promise(r => setTimeout(r, 5)); assert.equal(bulk(2), 50) }),\n" +
    '  ])\n' +
    '})\n')
  f.write("import test from 'node:test'\nimport { bulk } from '../price.mjs'\n" +
    "test.skip('optional', () => bulk(3))\n", 'tests/optional.test.mjs')
  f.step('verify')
  assertVerified(f, observe(f, 'concurrent-subtests-with-skipped-worker'))
})

test('Node refuses unknown Test resource shapes without changing the real test outcome', t => {
  const f = taskFixture(t,
    "import { AsyncResource } from 'node:async_hooks'\n" +
    "test('acceptance', () => {\n" +
    "  const resource = new AsyncResource('Test')\n" +
    '  resource.runInAsyncScope(() => assert.equal(bulk(3), 75))\n' +
    '  resource.emitDestroy()\n' +
    '})\n')
  f.step('verify')
  const observed = observe(f, 'unsupported-test-resource')
  assertRejected(f, observed)
  assert.equal(observed.run.methodEvidence.complete, false)
  assert.ok(observed.run.methodEvidence.issues.includes('unsupported-node-test-resource'))
})

test('Node does not treat a describe suite callback as a real test callback', t => {
  // This checks the native collector directly: suite labels have independent
  // identity rules in the gate, while the collector must reject suite collection.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-suite-scope-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = 'export function bulk(n) { return n * 25 }\n'
  const file = path.join(root, 'subject.mjs')
  fs.writeFileSync(file, source)
  const testFile = path.join(root, 'subject.test.mjs')
  fs.writeFileSync(testFile, "import { describe, it } from 'node:test'\n" +
    "import { bulk } from './subject.mjs'\n" +
    "describe('group', () => { bulk(3); it('unrelated', () => {}) })\n")
  const traces = path.join(root, 'traces')
  fs.mkdirSync(traces)
  const nonce = randomUUID()
  const spec = path.join(root, 'spec.json')
  fs.writeFileSync(spec, JSON.stringify({ version: 1, nonce, methods: [{
    id: 'subject.mjs#bulk', name: 'bulk', file: fs.realpathSync(file), line: 1, offset: 7,
    digest: createHash('sha256').update(source).digest('hex'),
  }] }))
  const env = { ...process.env, E2E_GATE_METHOD_SPEC: spec, E2E_GATE_METHOD_DIR: traces }
  delete env.NODE_TEST_CONTEXT
  const probe = fileURLToPath(new URL('../../e2e-suite/lib/node-method-probe.cjs', import.meta.url))
  const result = spawnSync(process.execPath, ['--require', probe, '--test', testFile], {
    env, encoding: 'utf8', timeout: 30000, windowsHide: true,
  })
  assert.equal(result.status, 0, result.stdout + '\n' + result.stderr)
  const records = fs.readdirSync(traces).map(name => JSON.parse(fs.readFileSync(path.join(traces, name), 'utf8')))
  assert.equal(records.length, 1)
  assert.equal(records[0].nonce, nonce)
  assert.equal(records[0].testFile, fs.realpathSync(testFile))
  assert.equal(records[0].complete, true, JSON.stringify(records[0]))
  assert.equal(records[0].methods[0].calls, 0)
})

for (const [label, context] of [
  ['isolated VM context', "vm.runInNewContext(clone + '\\n bulk(3)', {}, { filename: location.href })"],
  ['default VM context', "vm.runInThisContext(clone + '\\n bulk(3)', { filename: location.href })"],
]) {
  test(`Node rejects ${label} spoofing the exact source URL and method offset`, t => {
    const f = fixture(t, 'node-test', 'direct')
    f.write("import test from 'node:test'\n" +
      "import assert from 'node:assert/strict'\n" +
      "import vm from 'node:vm'\n" +
      "import fs from 'node:fs'\n" +
      "test('acceptance', () => {\n" +
      "  const location = new URL('../price.mjs', import.meta.url)\n" +
      "  const clone = fs.readFileSync(location, 'utf8').replaceAll('export ', '       ')\n" +
      `  assert.equal(${context}, 75)\n` +
      "})\n")
    f.step('verify')
    const observed = observe(f, `script-url-spoof-${label}`)
    assertRejected(f, observed)
    assert.equal(observed.run.methodEvidence.complete, false)
    assert.ok(observed.run.methodEvidence.issues.some(issue => issue.startsWith('untrusted-script-')))
  })
}


test('Node still accepts real CommonJS module calls under source identity checks', t => {
  // The Debugger flag isModule=false for CJS; native Module._compile is the
  // trusted origin, whereas a vm.Script with the same filename is not.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-suite-cjs-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = 'function bulk(n) { return n * 25 }\nmodule.exports = { bulk }\n'
  const file = path.join(root, 'subject.cjs')
  fs.writeFileSync(file, source)
  const testFile = path.join(root, 'subject.test.cjs')
  fs.writeFileSync(testFile, "const test = require('node:test')\n" +
    "const assert = require('node:assert/strict')\n" +
    "const { bulk } = require('./subject.cjs')\n" +
    "test('uses the real CJS implementation', () => assert.equal(bulk(3), 75))\n")
  const traces = path.join(root, 'traces')
  fs.mkdirSync(traces)
  const spec = path.join(root, 'spec.json')
  const nonce = randomUUID()
  fs.writeFileSync(spec, JSON.stringify({ version: 1, nonce, methods: [{
    id: 'subject.cjs#bulk', name: 'bulk', file: fs.realpathSync(file), line: 1, offset: 0,
    digest: createHash('sha256').update(source).digest('hex'),
  }] }))
  const probe = fileURLToPath(new URL('../../e2e-suite/lib/node-method-probe.cjs', import.meta.url))
  const env = { ...process.env, E2E_GATE_METHOD_SPEC: spec, E2E_GATE_METHOD_DIR: traces }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ['--require', probe, '--test', testFile], {
    env, encoding: 'utf8', timeout: 30000, windowsHide: true,
  })
  assert.equal(result.status, 0, result.stdout + '\n' + result.stderr)
  const records = fs.readdirSync(traces).map(name => JSON.parse(fs.readFileSync(path.join(traces, name), 'utf8')))
  assert.equal(records.length, 1)
  assert.equal(records[0].nonce, nonce)
  assert.equal(records[0].complete, true, JSON.stringify(records[0]))
  assert.equal(records[0].methods[0].calls, 1)
})
