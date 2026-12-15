import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fixture, observe, assertRejected } from '../harness/method-evidence.mjs'

test('Node preserves user V8 coverage and rejects method verification when the collector would conflict', t => {
  const f = fixture(t, 'node-test', 'direct')
  const coverage = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-user-coverage-'))
  const original = process.env.NODE_V8_COVERAGE
  process.env.NODE_V8_COVERAGE = coverage
  t.after(() => {
    if (original === undefined) delete process.env.NODE_V8_COVERAGE
    else process.env.NODE_V8_COVERAGE = original
    fs.rmSync(coverage, { recursive: true, force: true })
  })

  f.step('verify')
  const observed = observe(f, 'existing-user-coverage')
  assertRejected(f, observed)
  assert.equal(observed.run.methodEvidence.complete, false)
  assert.equal(process.env.NODE_V8_COVERAGE, coverage)

  const target = fs.realpathSync(path.join(f.root, f.language.file))
  const scripts = fs.readdirSync(coverage).filter(file => file.endsWith('.json'))
    .flatMap(file => JSON.parse(fs.readFileSync(path.join(coverage, file), 'utf8')).result)
  const functions = scripts.filter(script => {
    if (!script.url?.startsWith('file:')) return false
    try { return fs.realpathSync(fileURLToPath(script.url)) === target } catch { return false }
  }).flatMap(script => script.functions)
  assert.ok(functions.some(fn => fn.functionName === 'bulk' && fn.ranges[0].count > 0),
    'The existing coverage report must retain the actual bulk invocation')
})
