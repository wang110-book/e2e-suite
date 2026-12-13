import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpProject, cleanup } from '../harness/project.mjs'
import { markEdit, runGate, status } from '../../e2e-suite/lib/gate-core.mjs'

const pkg = command => JSON.stringify({ scripts: { test: command } })
const green = "import test from 'node:test'; test('ok', () => {})"
const red = "import test from 'node:test'; test('broken', () => { throw Error('broken') })"

test('Node 实跑：零用例或全部跳过不能建立绿史', () => {
  const dir = tmpProject({ 'package.json': pkg('node --test') })
  try {
    for (const source of ['', green.replace('test(', 'test.skip(')]) {
      if (source) fs.writeFileSync(path.join(dir, 'a.test.mjs'), source)
      const r = runGate(dir, { force: true })
      assert.equal(r.reason, 'no-tests-executed', JSON.stringify(r))
      assert.equal(status(dir).everGreen, null)
    }
  } finally { cleanup(dir) }
})

test('Node 实跑：合规命名但未被入口发现，保留标记，纠正后可通过', () => {
  const file = 'tests/api/new.test.mjs'
  const dir = tmpProject({ 'package.json': pkg('node --test tests/unit/a.test.mjs'),
    'tests/unit/a.test.mjs': green, [file]: red })
  try {
    markEdit(dir, file)
    const r = runGate(dir)
    assert.equal(r.reason, 'tests-not-discovered', JSON.stringify(r))
    assert.deepEqual(r.evidence.missing, [file])
    assert.equal(status(dir).everGreen, null)
    assert.deepEqual(status(dir).dirty, [file])
    fs.writeFileSync(path.join(dir, 'package.json'), pkg('node --test'))
    fs.writeFileSync(path.join(dir, file), green)
    const g = runGate(dir)
    assert.equal(g.reason, 'green', JSON.stringify(g))
    assert.equal(g.evidence.total, 2)
  } finally { cleanup(dir) }
})

test('Node 实跑：CLI 的 CI 模式不接受首红，开发模式仍明确报告已知失败', () => {
  const dir = tmpProject({ 'package.json': pkg('node --test'), 'a.test.mjs': red })
  try {
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const p = spawnSync(process.execPath, [fileURLToPath(new URL('../../e2e-suite/lib/gate-cli.mjs', import.meta.url)), 'run', '--ci', dir],
      { env, encoding: 'utf8' })
    assert.equal(p.status, 1, p.stderr + p.stdout)
    assert.deepEqual(JSON.parse(p.stdout).failing, ['broken'])
    assert.equal(status(dir).baseline, null)
    const local = runGate(dir, { force: true })
    assert.equal(local.reason, 'baseline-created', JSON.stringify(local))
    assert.equal(local.testResult, 'failed')
    assert.deepEqual(local.failing, ['broken'])
  } finally { cleanup(dir) }
})

test('Node 实跑：只有同一新增失败明确通过才能登记抖动', () => {
  for (const rerun of ['test', 'test.skip']) {
    const dir = tmpProject({ 'package.json': pkg('node --test'), 'old.test.mjs': red })
    try {
      assert.equal(runGate(dir, { force: true }).reason, 'baseline-created')
      const source = `
import { existsSync, writeFileSync } from 'node:fs'
import test from 'node:test'
if (!existsSync('ran-once')) {
  writeFileSync('ran-once', '')
  test('new failure', () => { throw Error('first run') })
} else {
  ${rerun}('new failure', () => {})
}
`
      fs.writeFileSync(path.join(dir, 'fresh.test.mjs'), source)
      markEdit(dir, 'fresh.test.mjs')
      const result = runGate(dir)
      assert.equal(result.reason, rerun === 'test' ? 'flaky-rerun-clear' : 'rerun-inconclusive', JSON.stringify(result))
      assert.equal(status(dir).quarantine?.['new failure']?.flakyHits ?? 0, rerun === 'test' ? 1 : 0)
    } finally { cleanup(dir) }
  }
})
