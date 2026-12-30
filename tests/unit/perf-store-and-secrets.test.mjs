import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { writeSecret, readSecret, readSecretMeta, clearSecretCache, maskKeyPreview } from '../../e2e-suite/lib/secret-store.mjs'
import { appendRun, listRuns, reviewRun, writeRunningProgress, readRunningProgress, clearRunningProgress } from '../../e2e-suite/lib/project-store.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'

const tmpDir = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

test('readRunningProgress tails JSONL incrementally across appends, partials, and truncations', t => {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  const dir = tmpDir('e2e-tail-')
  t.after(() => {
    clearRunningProgress(root)
    cleanup(root)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const cf = path.join(dir, 'cases.jsonl')
  fs.writeFileSync(cf,
    JSON.stringify({ file: path.join(root, 'tests/a.test.mjs'), name: 'a', outcome: 'passed' }) + '\n' +
    '{"file":"tests/b.test.mjs","name":"b","out',
  )
  writeRunningProgress(root, {
    active: true, startedAt: new Date().toISOString(), runner: 'node-test',
    scope: 'full', expectedTotal: 4, casesFile: cf, cancellable: false,
  })
  const p1 = readRunningProgress(root)
  assert.equal(p1.completed, 1)
  assert.equal(p1.passed, 1)
  assert.equal(p1.failed, 0)
  assert.equal(p1.percent, 25)
  assert.equal(p1.currentFile, 'a.test.mjs')

  // Complete the partial line and append a second failing case
  fs.appendFileSync(cf,
    'come":"passed"}\n' +
    JSON.stringify({ file: path.join(root, 'tests/c.test.mjs'), name: 'c', outcome: 'failing' }) + '\n',
  )
  const p2 = readRunningProgress(root)
  assert.equal(p2.completed, 3)
  assert.equal(p2.passed, 2)
  assert.equal(p2.failed, 1)
  assert.equal(p2.percent, 75)
  assert.equal(p2.currentFile, 'c.test.mjs')

  // Truncate/reset file: tail cache must reset cleanly instead of keeping stale counts
  fs.writeFileSync(cf, JSON.stringify({ file: path.join(root, 'tests/r.test.mjs'), name: 'r', outcome: 'passed' }) + '\n')
  const p3 = readRunningProgress(root)
  assert.equal(p3.completed, 1)
  assert.equal(p3.passed, 1)
  assert.equal(p3.failed, 0)
  assert.equal(p3.percent, 25)
  assert.equal(p3.currentFile, 'r.test.mjs')
})

test('listRuns caches runs, skips tail redaction, batches review lookups, and preserves pagination', t => {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  t.after(() => cleanup(root))
  commitFixture(root)

  const created = []
  for (let i = 0; i < 12; i++) {
    created.push(appendRun(root, null, {
      decision: i === 0 ? 'block' : 'pass',
      reason: i === 0 ? 'new-failures' : 'green',
      testResult: i === 0 ? 'failed' : 'passed',
      scope: 'full', trigger: 'stop', durationMs: 100 + i, module: '.', runner: 'node-test',
      tail: 'secret sk-should-not-leak',
    }))
  }

  const page1 = listRuns(root, { limit: 10 })
  assert.equal(page1.items.length, 10)
  assert.equal(page1.next, 10)
  assert.equal(page1.items[0].tail, undefined)

  // Write a review on the newest run (index 0 in descending order) and confirm next listRuns immediately reflects it
  const targetRun = created[created.length - 1]
  reviewRun(root, targetRun.id, 'confirmed', '确认结果正常')
  const refreshed = listRuns(root, { limit: 10 })
  const reviewedItem = refreshed.items.find(x => x.id === targetRun.id)
  assert.equal(reviewedItem.review?.verdict, 'confirmed')
  assert.equal(reviewedItem.review?.note, '确认结果正常')

  const svc = createProjectService('perf-ov', { defaultView: 'full' })
  svc.bind([root])
  const ov = svc.call('project_overview', { view: 'full' })
  assert.equal(ov.runs.items.length, 10)
  assert.equal(ov.runs.next, 10)
})
