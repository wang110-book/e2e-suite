import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { observeNode } from '../../e2e-suite/lib/evidence.mjs'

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
    "  // 默认不带 NODE_TEST_CONTEXT 测试继承路径，同时测继承路径",
    "  const r = spawnSync(process.execPath, ['--test', " + JSON.stringify(innerFile) + "], { encoding: 'utf8', env });",
    "  assert.ok(String(r.stdout).includes('inner-marker-case'), '内层测试应真实执行而不是被递归保护跳过，实际输出：' + r.stdout + ' ERR:' + r.stderr);",
    "})",
  ].join('\n'))

  const safeEnv = {}
  for (const k of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE']) {
    if (process.env[k] !== undefined) safeEnv[k] = process.env[k]
  }
  const r = observeNode(extraEnv => spawnSync(process.execPath, ['--test', '--test-concurrency=1', outerFile], {
    cwd: tmp, encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 8 * 1024 * 1024,
    env: { ...safeEnv, ...extraEnv },
  }))
  assert.equal(r.status, 0, '外层测试应通过：' + (r.stdout || '') + '\n' + (r.stderr || ''))
  assert.ok(r.caseEvents.some(e => e.name === 'outer runs inner node --test' && e.outcome === 'passed'), 'caseEvents 应捕获到通过用例记录：' + JSON.stringify(r.caseEvents))
})
