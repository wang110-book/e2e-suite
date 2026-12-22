import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { protectionFor, projectDir } from '../../e2e-suite/lib/project-store.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'

const hookPath = path.resolve('e2e-suite/hooks/gate-hook.mjs')

function setup(t, extraFiles = {}) {
  const root = tmpProject({
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
    'a.mjs': 'export function oldFn(x) { return x + 1 }\nexport function otherFn(x) { return x * 2 }\nexport function extraFn(x) { return x }\n',
    'tests/old.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { oldFn } from '../a.mjs'\ntest('old', () => { assert.equal(oldFn(2), 3) })\n",
    'tests/other.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { otherFn } from '../a.mjs'\ntest('other', () => { assert.equal(otherFn(3), 6) })\n",
    ...extraFiles,
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const service = createProjectService('test72', { defaultView: 'compact' })
  service.bind([root])
  const overview = service.call('project_overview')
  const call = (name, args = {}) => service.call(name, { binding: overview.project.binding, ...args })
  call('settings_update', {
    revision: overview.revision,
    operationId: randomUUID(),
    patch: { level: 5, mode: 'autonomous', deliveryMode: 'adaptive', taskRepair: true, repairLimit: 3 },
  })
  const write = (file, text) => fs.writeFileSync(path.join(root, file), text)
  const read = file => fs.readFileSync(path.join(root, file), 'utf8')
  const runStopHook = () => spawnSync(process.execPath, [hookPath], {
    cwd: root,
    env: {
      ...process.env,
      ZCODE_PROJECT_DIR: root,
      CLAUDE_PROJECT_DIR: root,
      E2E_SUITE_SESSION_ID: 'test72',
    },
    input: JSON.stringify({ hook_event_name: 'Stop', cwd: root, session_id: 'test72' }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  })
  return { root, call, write, read, runStopHook }
}

test('committed red-HEAD isolates historical failure, protects remaining green tests, and preserves strict rejections', t => {
  const { root, call, write, read, runStopHook } = setup(t)
  assert.equal(runGate(root, { prepare: true, session: 'test72' }).decision, 'pass')
  assert.deepEqual(protectionFor(root).failing, [])

  // Commit a historical failure on oldFn while otherFn stays green
  write('a.mjs', read('a.mjs').replace('return x + 1', 'return x + 9'))
  commitFixture(root)

  const spec = {
    title: 'implement targetFn',
    files: ['a.mjs'],
    checks: [{ test: 'target', behavior: 'targetFn returns x * 10', examples: [[[4], 40], [[0], 0]] }],
    methods: [{ id: 'a.mjs#targetFn', purpose: 'multiply by 10', output: 'number', sideEffects: false, planned: true }],
  }
  const started = call('task_start', spec)
  assert.deepEqual(started.committedRegressions, ['old'])
  assert.ok(started.hint && started.hint.includes('隔离'))
  assert.deepEqual(protectionFor(root).failing, [])

  // Implement new feature cleanly -> completed-with-history (never masked as verified)
  write('a.mjs', read('a.mjs') + 'export function targetFn(x) { return x * 10 }\n')
  const doneHist = call('task_verify', { id: started.id, revision: started.revision, view: 'repair' })
  assert.equal(doneHist.state, 'completed-with-history')
  assert.equal(doneHist.assessment.requirements, 'passed')
  assert.equal(doneHist.assessment.protection, 'passed')
  assert.equal(doneHist.assessment.health, 'failed')
  assert.deepEqual(doneHist.committedRegressions, ['old'])
  assert.equal(doneHist.next, 'report-history')
  assert.ok(doneHist.hint && doneHist.hint.includes('health=failed'))

  const compactHist = call('task_get', { id: started.id, view: 'compact' })
  assert.deepEqual(compactHist.assessment.committedRegressions, ['old'])

  // Breaking another green protected test ("other") triggers repairable + Stop hook exit 2
  write('a.mjs', read('a.mjs').replace('return x * 2', 'return x * 3'))
  const regressed = call('task_verify', { id: started.id, revision: doneHist.revision, view: 'repair' })
  assert.equal(regressed.state, 'repairable')
  assert.deepEqual(regressed.regressions, ['other'])
  assert.ok(Array.isArray(regressed.failureExcerpt) && regressed.failureExcerpt.length > 0)
  const excerptText = regressed.failureExcerpt.join('\n')
  assert.ok(excerptText.includes('9') && excerptText.includes('6'), excerptText)
  assert.ok(!excerptText.includes('11'), excerptText)
  const blocked = runStopHook()
  assert.equal(blocked.status, 2, blocked.stderr)

  // Fixing both otherFn and oldFn transitions cleanly to verified (health=passed)
  write('a.mjs', read('a.mjs').replace('return x * 3', 'return x * 2').replace('return x + 9', 'return x + 1'))
  const latest = call('task_get', { id: started.id, view: 'repair' })
  const verified = call('task_verify', { id: started.id, revision: latest.revision, view: 'repair' })
  assert.equal(verified.state, 'verified')
  assert.equal(verified.assessment.health, 'passed')

  // Security boundaries still refuse task_start with /保护证据不足/:
  // 1) coverage-reduced (renamed/deleted test case)
  write('tests/old.test.mjs', read('tests/old.test.mjs').replace("'old'", "'renamed'"))
  commitFixture(root)
  assert.throws(() => call('task_start', {
    title: 'another',
    files: ['a.mjs'],
    checks: [{ test: 'c1', behavior: 'b' }],
  }), e => /保护证据不足/.test(e.message) && e.details?.code === 'baseline-verification-failed')

  // 2) Same-commit regression (before.head === baseline.commit) must NOT be isolated as historical
  const sameCommit = tmpProject({
    'package.json': JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }),
    'a.mjs': 'export function s(x) { return x }\n',
    'tests/s.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { s } from '../a.mjs'\ntest('s', () => { assert.equal(process.env.P72_FAIL_SAME ? 0 : s(1), 1) })\n",
  })
  t.after(() => { delete process.env.P72_FAIL_SAME; cleanup(sameCommit) })
  commitFixture(sameCommit)
  const svc2 = createProjectService('s2', { defaultView: 'compact' })
  svc2.bind([sameCommit])
  const ov2 = svc2.call('project_overview')
  const call2 = (n, a = {}) => svc2.call(n, { binding: ov2.project.binding, ...a })
  call2('settings_update', { revision: ov2.revision, operationId: randomUUID(), patch: { level: 5, mode: 'autonomous' } })
  assert.equal(runGate(sameCommit, { prepare: true, session: 's2' }).decision, 'pass')
  process.env.P72_FAIL_SAME = '1'
  assert.throws(() => call2('task_start', {
    title: 'same head check',
    files: ['a.mjs'],
    checks: [{ test: 'c2', behavior: 'b' }],
  }), e => /保护证据不足/.test(e.message) && e.details?.code === 'baseline-verification-failed')
})

test('repairBrief includes failureExcerpt and touchedImpl symmetrically without altering focus item fields', t => {
  const { root, call, write, read } = setup(t)
  const started = call('task_start', {
    title: 'double',
    files: ['a.mjs'],
    checks: [{ test: 'dbl', behavior: 'dbl(5) === 10', examples: [[[5], 10]] }],
    methods: [{ id: 'a.mjs#dbl', purpose: 'double', output: 'int', sideEffects: false, planned: true }],
  })
  write('a.mjs', read('a.mjs') + 'export function dbl(x) { return x * 3 }\n')
  const fail = call('task_verify', { id: started.id, revision: started.revision, view: 'repair' })
  assert.equal(fail.state, 'repairable')
  assert.ok(Array.isArray(fail.failureExcerpt) && fail.failureExcerpt.length >= 1 && fail.failureExcerpt.length <= 4)
  assert.ok(fail.failureExcerpt.every(l => !l.includes(root) && l.length <= 160))
  assert.deepEqual(fail.touchedImpl, ['a.mjs'])
  assert.deepEqual(Object.keys(fail.focus[0]).sort(), ['behavior', 'generated', 'test', 'testFiles'].filter(k => fail.focus[0][k] !== undefined).sort())

  const handoff = call('task_get', { id: started.id, view: 'repair' })
  assert.deepEqual(handoff, fail)
})

test('autoBackfill retries automatically after missing-evidence when planned method is implemented later', t => {
  const { call, write, read } = setup(t)
  const started = call('task_start', {
    title: 'triple',
    files: ['a.mjs'],
    checks: [{ test: 'triple', behavior: 'triple(4) === 12', examples: [[[4], 12], [[0], 0]] }],
    methods: [{ id: 'a.mjs#triple', purpose: 'triple', output: 'int', sideEffects: false, planned: true }],
  })
  assert.equal(started.autoBackfill, true)

  // First task_verify before implementing triple -> missing-evidence, added stays empty
  const first = call('task_verify', { id: started.id, revision: started.revision, view: 'repair' })
  assert.equal(first.reason, 'missing-evidence')

  // Now implement triple and call task_verify again -> applyPlans triggers and verifies
  write('a.mjs', read('a.mjs') + 'export function triple(x) { return x * 3 }\n')
  const second = call('task_verify', { id: started.id, revision: first.revision, view: 'repair' })
  assert.equal(second.state, 'verified')
  assert.equal(second.reason, 'all-verified')
})

test('a committed failure cannot hide another weakened assertion at start or stop', t => {
  const {root,call,read,write,runStopHook}=setup(t)
  assert.equal(runGate(root,{prepare:true,session:'test72'}).decision,'pass')
  const file='tests/other.test.mjs', original=read(file)
  write(file,original.replace('assert.equal(otherFn(3), 6)','assert.ok(true)'))
  write('a.mjs',read('a.mjs').replace('x + 1','x + 9'))
  commitFixture(root)
  const spec={title:'check',files:['a.mjs'],checks:[{test:'target',behavior:'new'}]}
  assert.throws(()=>call('task_start',spec),e=>e.details?.recovery?.reason==='assertion-review')
  const gate=runGate(root,{force:true,full:true,session:'test72'})
  assert.equal(gate.decision,'block')
  assert.deepEqual(gate.failing,['old'])
  assert.ok(gate.changedAssertions?.length)
  write('a.mjs',read('a.mjs').replace('x * 2','x * 8'))
  assert.equal(runStopHook().status,2)
  write(file,original)
  write('a.mjs',read('a.mjs').replace('x * 8','x * 2'))
  commitFixture(root)
  assert.deepEqual(call('task_start',spec).committedRegressions,['old'])
})

test('repair response and full task history never expose credentials from an exception', t => {
  const {root,call,read,write}=setup(t)
  const {id,revision}=call('task_start',{title:'target',files:['a.mjs'],checks:[{test:'target',behavior:'target'}]})
  write('tests/target.test.mjs',"import test from 'node:test'\ntest('target',()=>{ throw Error('Authorization: Bearer FAKE_PROBE_TOKEN_1234567890') })\n")
  const done=call('task_verify',{id,revision,view:'repair'})
  assert.ok(done.failureExcerpt?.length)
  assert.doesNotMatch(JSON.stringify(done),/FAKE_PROBE_TOKEN/)
  const full=call('task_get',{id,view:'full'})
  assert.doesNotMatch(JSON.stringify(full.history),/FAKE_PROBE_TOKEN/)
  const folder=path.join(projectDir(root),'tasks',id)
  const latest=path.join(folder,fs.readdirSync(folder).filter(n=>n.endsWith('.json')).sort().pop())
  const raw=fs.readFileSync(latest,'utf8')
  assert.doesNotMatch(raw,/FAKE_PROBE_TOKEN/)
  const old=JSON.parse(raw)
  old.history.at(-1).failureExcerpt=['Error: Cookie: legacy_test_secret']
  fs.writeFileSync(latest,JSON.stringify(old))
  for (const view of ['repair','full']) assert.doesNotMatch(JSON.stringify(call('task_get',{id,view})),/legacy_test_secret/)
})

test('related historical failure blocks completion until dependency recovers',t=>{
  const {root,call,read,write,runStopHook}=setup(t)
  assert.equal(runGate(root,{prepare:true,session:'test72'}).decision,'pass')
  write('a.mjs',read('a.mjs').replace('x + 1','x === 2 ? 99 : x + 1'))
  commitFixture(root)
  const {id,revision}=call('task_start',{title:'report',files:['a.mjs'],checks:[{test:'target',behavior:'report',examples:[[[4],5]]}],
    methods:[{id:'a.mjs#report',purpose:'report',output:'number',sideEffects:false,planned:true}]})
  write('a.mjs',read('a.mjs')+'export function report(x) { return oldFn(x) }\n')
  const risk=call('task_verify',{id,revision,view:'repair'})
  assert.equal(risk.state,'pending')
  assert.equal(risk.reason,'historical-dependency')
  assert.equal(risk.assessment.requirements,'pending')
  assert.deepEqual(risk.dependencies,['old'])
  assert.equal(runStopHook().status,2)
  write('a.mjs',read('a.mjs').replace('x === 2 ? 99 : x + 1','x + 1'))
  const last=call('task_get',{id,view:'full'})
  const ok=call('task_verify',{id,revision:last.revision,view:'full'})
  assert.equal(ok.state,'verified')
  assert.deepEqual(ok.assessment.recovered,['old'])
})
