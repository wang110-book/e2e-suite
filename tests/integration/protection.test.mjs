import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { execFileSync } from 'node:child_process'
import { tmpProject, commitFixture, cleanup } from '../harness/project.mjs'
import { runGate, markEdit, reset, status } from '../../e2e-suite/lib/gate-core.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { appendRun, qualitySummary, runDetail, listRuns } from '../../e2e-suite/lib/project-store.mjs'

const file = 'tests/unit/cart.test.mjs'
const suite = (first = '', second = 'test') => "import test from 'node:test'\n" +
  "test('checkout',()=>{" + first + "})\n" + second + "('cart',()=>{})\n"
const pkg = JSON.stringify({ scripts: { test: 'node --test' } })
const fixture = (content = suite()) => tmpProject({ 'package.json': pkg, [file]: content })
function connect(root) {
  const service = createProjectService('local')
  service.bind([root])
  const { binding } = service.call('project_overview').project
  return (name, args = {}) => service.call(name, { binding, ...args })
}

test('带空格的子模块只采集本模块改动，记录真实提交并拦截旧用例删减', t => {
  const prefix = 'packages/购物 车'
  const root = tmpProject({[prefix+'/package.json']:pkg, [prefix+'/'+file]:suite(), 'other.mjs':'export default 1'})
  t.after(()=>cleanup(root))
  const head = commitFixture(root)
  const module = path.join(root,prefix)
  assert.equal(connect(module)('baseline_prepare').protection.commit,head)
  connect(module)('settings_update',{revision:connect(module)('project_overview').revision,operationId:'std-1',patch:{gateMode:'standard'}})
  fs.writeFileSync(path.join(root,'other.mjs'),'export default 2')
  fs.writeFileSync(path.join(module,file),suite('', 'test.skip'))
  const result = runGate(module, {commit:'untrusted'})
  assert.equal(result.reason,'coverage-reduced')
  assert.deepEqual(result.missingCases,['cart'])
  const evidence = runDetail(module,result.runId)
  assert.equal(evidence.commit,head)
  assert.deepEqual(evidence.changedFiles,[file])
})

test('准备基线只接受干净提交，保护既有用例，拒绝跳过、改名与重新覆盖', () => {
  const root = fixture()
  try {
    const call = connect(root)
    assert.equal(call('baseline_prepare').reason, 'clean-revision-required')
    const commit = commitFixture(root)
    const target = path.join(root, file)
    fs.writeFileSync(target, suite('throw Error()'))
    assert.equal(call('baseline_prepare').reason, 'clean-revision-required')
    fs.writeFileSync(target, suite())
    const ready = call('baseline_prepare', { requirement: '保留购物车结算' })
    call('settings_update',{revision:call('project_overview').revision,operationId:'std-2',patch:{gateMode:'standard'}})
    assert.equal(ready.reason, 'green', JSON.stringify(ready))
    assert.equal(ready.protection.commit, commit)
    assert.equal(call('baseline_prepare').reason, 'already-prepared')
    assert.equal(connect(root)('project_overview').protection.requirement, '保留购物车结算')
    for (const content of [suite('', 'test.skip'), suite().replace("'cart'", "'unrelated'"), suite().split("test('cart'")[0]]) {
      fs.writeFileSync(target, content)
      const result = runGate(root, { ci: true })
      assert.equal(result.reason, 'coverage-reduced', JSON.stringify(result))
      assert.deepEqual(result.missingCases, ['cart'])
      assert.equal(result.decision, 'unevaluated')
    }
    fs.writeFileSync(target, suite('throw Error()'))
    assert.equal(runGate(root).reason, 'regression-after-green')
    assert.ok(reset(root).removed.includes('protection'))
    assert.equal(status(root).protection, null)
    assert.equal(runDetail(root, ready.runId).protection.commit, commit)
  } finally { cleanup(root) }
})

test('修改前失败与新增失败分离，恢复后的旧失败不能重新豁免', () => {
  const root = fixture(suite('throw Error()'))
  try {
    commitFixture(root)
    const initial = runGate(root, { prepare: true })
    connect(root)('settings_update',{revision:connect(root)('project_overview').revision,operationId:'std-3',patch:{gateMode:'standard'}})
    assert.equal(initial.reason, 'prepared-failures', JSON.stringify(initial))
    assert.deepEqual(initial.protection.failing, ['checkout'])
    assert.equal(runGate(root, { force: true }).reason, 'known-failures')
    const target = path.join(root, file)
    fs.writeFileSync(target, suite('throw Error()')+"test('new',()=>{throw Error()})\n")
    const regression = runGate(root)
    assert.equal(regression.reason, 'new-failures', JSON.stringify(regression))
    assert.deepEqual(regression.fresh, ['new'])
    fs.writeFileSync(target, suite())
    assert.equal(runGate(root).reason, 'green')
    assert.deepEqual(status(root).protection.failing, [])
    fs.writeFileSync(target, suite('throw Error()'))
    assert.equal(runGate(root, { force: true }).decision, 'block')
  } finally { cleanup(root) }
})

test('基线只能在原提交或其后代使用，不能把无关分支的失败当作历史失败', () => {
  const root = fixture()
  try {
    commitFixture(root)
    const initial = runGate(root, { prepare: true })
    assert.equal(initial.reason, 'green')
    fs.writeFileSync(path.join(root, 'docs.md'), 'another change')
    commitFixture(root)
    assert.equal(runGate(root, { force: true }).reason, 'green')
    execFileSync('git', ['checkout', '-q', '--orphan', 'unrelated'], { cwd: root, windowsHide: true })
    fs.writeFileSync(path.join(root, 'docs.md'), 'unrelated branch')
    commitFixture(root)
    const other = runGate(root, { ci: true })
    assert.equal(other.reason, 'unrelated-baseline')
    assert.equal(other.decision, 'unevaluated')
    assert.equal(status(root).protection.commit, initial.protection.commit)
  } finally { cleanup(root) }
})

test('同名用例和采集期间的工作树改动都不能建立可信基线', () => {
  for (const [content, reason] of [
    [suite().replace("'cart'", "'checkout'"), 'incomplete-case-evidence'],
    [suite()+"import fs from 'node:fs'; fs.writeFileSync('generated.js','changed')", 'workspace-changed'],
  ]) {
    const root = fixture(content)
    try {
      commitFixture(root)
      const result = runGate(root, { prepare: true })
      assert.equal(result.reason, reason, JSON.stringify(result))
      assert.equal(status(root).protection, null)
    } finally { cleanup(root) }
  }
})

test('收工风险选择、重复问题与复核均不改变硬拦截结论', () => {
  const root = tmpProject()
  try {
    const call = connect(root)
    const plan = { runner: 'fake', test: { cmd: process.execPath, args: ['-e', 'console.log("TAP version 13\\nok 1 - smoke\\n1..1")'] },
      select: () => ({ args: ['-e', 'console.log("TAP version 13\\nok 1 - smoke\\n1..1")'], note: 'selected' }), parse: () => [{ name: 'broken' }] }
    const clean = { ...plan, parse: () => [] }
    markEdit(root, 'src/cart.py')
    assert.equal(runGate(root, { plan: clean }).scope, 'subset')
    markEdit(root, 'src/cart.py')
    assert.equal(runGate(root, { plan: clean, full: true }).reason, 'green')
    markEdit(root, 'src/shared/helper.py')
    plan.test.args = ['-e', 'process.exit(1)']
    const a = runGate(root, { plan }), b = runGate(root, { plan })
    assert.equal(a.schedule.reason, 'shared-code')
    assert.equal(a.decision, 'block')
    assert.equal(b.decision, 'block')
    assert.equal(b.repeatOf, a.runId)
    assert.notEqual(b.runId, a.runId)
    assert.equal(call('project_overview').quality.falseBlockRate, null)
    assert.throws(() => call('run_review', { id: a.runId, verdict: 'false-green' }))
    call('run_review', { id: a.runId, verdict: 'false-block', note: '预期行为变化' })
    assert.throws(() => call('run_review', { id: a.runId, verdict: 'confirmed' }))
    const q = call('project_overview').quality
    assert.deepEqual([q.falseBlocks, q.reviewed, q.falseBlockRate, q.unreviewed], [1, 1, 1, 1])
    assert.equal(q.stopSamples, 4)
    assert.equal(runDetail(root, a.runId).decision, 'block')
  } finally { cleanup(root) }
})

test('P95 使用最近秩，排除手动运行；漏测、假绿报告按项目隔离', () => {
  const root = tmpProject(), other = tmpProject()
  try {
    const call = connect(root)
    assert.equal(call('project_overview').quality.p95Ms, null)
    const runs = Array.from({ length: 21 }, (_, i) => appendRun(root, null, { trigger: i ? 'stop' : 'manual',
      durationMs: i || 30000, decision: 'pass', testResult: 'passed', module: '.' }))
    for (const [i, verdict] of ['missed', 'false-green'].entries()) {
      const id = runs[i].id
      assert.throws(() => connect(other)('run_review', { id, verdict }))
      call('run_review', { id, verdict })
    }
    const q = qualitySummary(listRuns(root, { limit: 50 }))
    assert.deepEqual([q.p95Ms, q.missed, q.falseGreen], [19, 1, 1])
  } finally { cleanup(root); cleanup(other) }
})

test('超时后按需后台全量复验，不重写原始记录或清除脏标记', async () => {
  const root = fixture()
  try {
    const call = connect(root)
    const { revision } = call('project_overview')
    call('settings_update', { revision, operationId: 'bg-short', patch: { foregroundBudgetMs: 20 } })
    markEdit(root, file)
    const first = runGate(root, { plan: {
      runner: 'fake', test: { cmd: process.execPath, args: ['-e', 'setTimeout(()=>{},1000)'] } } })
    assert.equal(first.pending, true)
    assert.equal(first.reason, 'test-timeout')
    const rev2 = call('project_overview').revision
    call('settings_update', { revision: rev2, operationId: 'bg-budget', patch: { foregroundBudgetMs: 900000 } })
    const resumed = call('project_resume', { id: first.runId })
    assert.equal(resumed.active, true)
    assert.equal(resumed.kind, 'background')
    assert.equal(resumed.parentRunId, first.runId)
    assert.ok(resumed.startedAt)
    assert.equal(resumed.budgetMs, 900000)
    assert.equal(call('project_resume', { id: first.runId }).parentRunId, first.runId)
    for (let i = 0; i < 300 && call('project_overview').background?.active; i++) await wait(100)
    const page = call('project_overview')
    assert.equal(page.background, null, JSON.stringify(page.background))
    assert.equal(page.runs.items.length, 2)
    const last = runDetail(root, page.lastRun.id)
    assert.equal(last.trigger, 'background')
    assert.equal(last.parentRunId, first.runId)
    assert.equal(last.reason, 'green', JSON.stringify(last))
    assert.equal(last.policy.strict, true)
    assert.equal(runDetail(root, first.runId).pending, true)
    assert.deepEqual(status(root).dirty, [file])
    assert.throws(() => call('project_resume', { id: first.runId }))
  } finally { cleanup(root) }
})
