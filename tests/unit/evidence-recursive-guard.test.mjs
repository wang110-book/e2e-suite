import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { observeNode } from '../../e2e-suite/lib/evidence.mjs'

function baseEnv() {
  const env = {}
  for (const k of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE']) {
    if (process.env[k] !== undefined) env[k] = process.env[k]
  }
  return env
}

test('门禁证据探针运行下，测试内 spawn node --test 不应继承 NODE_TEST_CONTEXT 导致内层测试被跳过', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-rec-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const innerFile = path.join(tmp, 'inner.test.mjs')
  fs.writeFileSync(innerFile, "import { test } from 'node:test'; test('inner-marker-case', () => {});\n")
  const outerFile = path.join(tmp, 'outer.test.mjs')
  fs.writeFileSync(outerFile, [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { spawnSync } from 'node:child_process'",
    "test('outer runs inner node --test', () => {",
    "  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP };",
    "  const r = spawnSync(process.execPath, ['--test', " + JSON.stringify(innerFile) + "], { encoding: 'utf8', env });",
    "  assert.ok(String(r.stdout).includes('inner-marker-case'), '内层测试应真实执行而不是被递归保护跳过，实际输出：' + r.stdout + ' ERR:' + r.stderr);",
    "})",
  ].join('\n'))

  const r = observeNode(extra => spawnSync(process.execPath, ['--test', '--test-concurrency=1', outerFile], {
    cwd: tmp, encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 8 * 1024 * 1024,
    env: { ...baseEnv(), ...extra },
  }))
  assert.equal(r.status, 0, '外层测试应通过：' + (r.stdout || '') + '\n' + (r.stderr || ''))
  assert.ok(r.caseEvents.some(e => e.name === 'outer runs inner node --test' && e.outcome === 'passed'), 'caseEvents 应捕获到通过用例：' + JSON.stringify(r.caseEvents))
})

test('外层 observeNode 下测试内部再次调用门禁 observeNode 时内层探针 timing 与 caseEvents 完整', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-nest-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const innerFile = path.join(tmp, 'inner.test.mjs')
  fs.writeFileSync(innerFile, "import { test } from 'node:test'; test('deep-case-ok', () => {});\n")
  const evUrl = new URL('../../e2e-suite/lib/evidence.mjs', import.meta.url).href
  const outerFile = path.join(tmp, 'outer-nest.test.mjs')
  const innerPathNorm = innerFile.replaceAll('\\', '/')
  fs.writeFileSync(outerFile, [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { spawnSync } from 'node:child_process'",
    "const { observeNode } = await import(" + JSON.stringify(evUrl) + ")",
    "test('outer calls inner observeNode', () => {",
    "  const inner = observeNode(extra => spawnSync(process.execPath, ['--test', " + JSON.stringify(innerPathNorm) + "], { encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, ...extra } }))",
    "  assert.equal(inner.status, 0, String(inner.stderr))",
    "  assert.ok(inner.caseEvents.some(e => e.name === 'deep-case-ok'), '内层 caseEvents 应包含 deep-case-ok：' + JSON.stringify(inner.caseEvents))",
    "  assert.equal(typeof inner.timing.startupMs, 'number', '内层 timing.startupMs 应为数字而非 undefined')",
    "})",
  ].join('\n'))
  const r = observeNode(extra => spawnSync(process.execPath, ['--test', '--test-concurrency=1', outerFile], {
    cwd: tmp, encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...baseEnv(), ...extra },
  }))
  assert.equal(r.status, 0, '外层 observeNode 应通过：\n' + (r.stdout || '') + '\n' + (r.stderr || ''))
})
