// 显式运行 npm run test:pytest，依赖 Python 和 pytest。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as CORE from '../../e2e-suite/lib/gate-core.mjs'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { protectionFor } from '../../e2e-suite/lib/project-store.mjs'

test('pytest 执行时新增失败和跳过同时发生，保留两个清单并拦截', t => {
  const root = tmpProject({ 'pytest.ini': '[pytest]\n', 'test_price.py': 'def test_a(): assert True\ndef test_b(): assert True\n' })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(CORE.runGate(root, { prepare: true }).reason, 'green')
  fs.writeFileSync(path.join(root, 'test_price.py'), 'import pytest\ndef test_a(): assert False\n@pytest.mark.skip\ndef test_b(): assert True\n')
  const result = CORE.runGate(root, { force: true, full: true, once: { profile: 'strict' } })
  assert.equal(result.decision, 'block', JSON.stringify(result))
  assert.deepEqual(result.fresh, ['test_price.py::test_a'])
  assert.deepEqual(result.missingCases, ['test_price.py::test_b'])
})

test('pytest 空项目只读提示需要特征测试且不写入仓库', t => {
  const dir = tmpProject({ 'pytest.ini': '[pytest]\n', 'price.py': 'def amount(n): return n * 2\n' })
  t.after(() => cleanup(dir))
  commitFixture(dir)
  const svc = createProjectService()
  svc.bind([dir])
  const { binding } = svc.call('project_overview').project
  const task = svc.call('task_start', { binding, title: '计价封顶', files: ['price.py'],
    checks: [{ test: 'test_new.py::test_cap', behavior: '最多计三件' }] })
  assert.equal(task.reason, 'characterization-required')
  assert.equal(task.guidance.reason, 'characterization-required')
  assert.equal(task.guidance.canBackfill, false)
  assert.equal(protectionFor(dir), null)
})

test('pytest 任务按完整用例 ID 验证工作区补测，并从真实运行核对新旧功能', t => {
  const dir = tmpProject({ 'pytest.ini': '[pytest]\n', 'price.py': 'def total(qty): return qty * 30\n',
    'tests/test_old.py': 'from price import total\ndef test_old(): assert total(2)==60\n' })
  t.after(() => cleanup(dir))
  commitFixture(dir)
  const service = createProjectService()
  service.bind([dir])
  const { binding } = service.call('project_overview').project
  const file = 'tests/unit/test_empty.py', name = file + '::test_empty'
  const start = service.call('task_start', { binding, title: '空购物车', files: ['price.py'],
    checks: [{ behavior: '金额为零', test: name }],
    methods: [{ id: 'price.py#total', purpose: '计价', output: '元', sideEffects: false }] })
  assert.equal(start.guidance.reason, 'read-only-plugin')
  assert.deepEqual(start.guidance.protectedFiles, ['tests/test_old.py'])
  fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), 'from price import total\ndef test_empty(): assert total(0) == 0\n')
  const result = service.call('task_verify', { binding, id: start.id, revision: start.revision })
  assert.equal(result.state, 'verified', JSON.stringify(result))
  assert.equal(result.checks[0].status, 'passed')
  assert.deepEqual(result.protectedCases, ['tests/test_old.py::test_old'])
})

test('pytest 修改前基线按文件与用例名保护，严格检查拒绝删除旧用例', t => {
  const dir = tmpProject({ 'pytest.ini': '[pytest]\n', 'tests/test_cart.py': 'def test_checkout(): assert True\ndef test_add(): assert True\n' })
  t.after(() => cleanup(dir))
  commitFixture(dir)
  const ready = CORE.runGate(dir, { prepare: true })
  assert.equal(ready.reason, 'green', JSON.stringify(ready))
  fs.writeFileSync(path.join(dir, 'tests/test_cart.py'), 'def test_checkout(): assert True\n')
  CORE.markEdit(dir, 'tests/test_cart.py')
  const checked = CORE.runGate(dir)
  assert.equal(checked.reason, 'coverage-reduced', JSON.stringify(checked))
  assert.deepEqual(checked.missingCases, ['tests/test_cart.py::test_add'])
  const r = CORE.runGate(dir, { ci: true })
  assert.equal(r.reason, 'coverage-reduced', JSON.stringify(r))
  assert.deepEqual(r.missingCases, ['tests/test_cart.py::test_add'])
})

test('TIA 子集跑测全绿不得清基线、不得写绿史', t => {
  const dir = tmpProject({
    'pytest.ini': '[pytest]\ntestpaths = tests\n',
    'tests/test_a.py': 'def test_a():\n    assert False\n',
    'tests/test_b.py': 'def test_b():\n    assert True\n',
    'src/mod.py': 'x = 1\n',
  })
  t.after(() => cleanup(dir))
  const r1 = CORE.runGate(dir, { force: true })
  assert.equal(r1.reason, 'baseline-created')
  assert.equal(r1.failing.length, 1)

  // 只改 test_b.py → TIA 只跑 test_b
  CORE.markEdit(dir, 'tests/test_b.py')
  const r2 = CORE.runGate(dir, {})
  assert.equal(r2.decision, 'pass')
  assert.equal(r2.reason, 'subset-green')

  const st = CORE.status(dir)
  assert.ok(st.baseline, '子集绿不得清掉基线')
  assert.equal(st.baseline.count, 1)
  assert.equal(st.everGreen, null, '子集绿不得写绿史')

  // 再跑全量：仍应是"基线内"，不是"回归"
  const r3 = CORE.runGate(dir, { force: true })
  assert.equal(r3.decision, 'pass')
  assert.equal(r3.reason, 'known-failures')
})

test('pytest 实跑：分层同名和双命名目标都参与，公共夹具回退全量', t => {
  const dir = tmpProject({
    'pytest.ini': '[pytest]\n',
    'src/order.py': 'flag = False',
    'tests/api/__init__.py': '', 'tests/unit/__init__.py': '',
    'tests/api/test_order.py': 'def test_ok(): assert True',
    'tests/unit/test_order.py': 'def test_bad(): assert False',
    'tests/unit/order_test.py': 'def test_also(): assert True'
  })
  t.after(() => cleanup(dir))
  const plan = CORE.detect(dir)
  assert.equal(plan.select(dir, ['tests/conftest.py']), null)
  assert.equal(plan.select(dir, ['tests/helpers.py']), null)
  assert.deepEqual(plan.select(dir, ['src/order.py']).args.slice(-3),
    ['tests/api/test_order.py', 'tests/unit/order_test.py', 'tests/unit/test_order.py'])
  CORE.markEdit(dir, 'src/order.py')
  const r = CORE.runGate(dir)
  assert.equal(r.reason, 'baseline-unknown', JSON.stringify(r))
  assert.equal(r.decision, 'unevaluated')
  assert.equal(CORE.status(dir).baseline, null)
  assert.equal(r.schedule.reason, 'subset-fallback')
  assert.equal(r.evidence.total, 3)
  assert.deepEqual(r.failing, ['tests/unit/test_order.py::test_bad'])
})

test('pytest 实跑：未收集到测试不能建立失败基线', t => {
  const dir = tmpProject({ 'pytest.ini': '[pytest]\n', 'tests/test_empty.py': '' })
  t.after(() => cleanup(dir))
  const r = CORE.runGate(dir, { force: true })
  assert.equal(r.reason, 'no-tests-executed', JSON.stringify(r))
  assert.equal(CORE.status(dir).baseline, null)
})

test('pytest 修复态新增工作区文件触发 snapshot-changed 与 task_verify 提示', t => {
  const testName = 'tests/test_calc.py::test_calc'
  const method = 'helper.py#calc'
  const dir = tmpProject({
    'pytest.ini': '[pytest]\n',
    'helper.py': 'def calc(x, y):\n    if x == 5:\n        return 999\n    return x + y\n',
    'tests/test_old.py': 'def test_old():\n    assert True\n',
  })
  t.after(() => cleanup(dir))
  commitFixture(dir)
  const svc = createProjectService('py410-diag', { defaultView: 'compact' })
  svc.bind([dir])
  const ov = svc.call('project_overview')
  const binding = ov.project.binding
  const call = (name, args = {}) => svc.call(name, { binding, ...args })
  const started = call('task_start', {
    title: '未注册测试诊断',
    files: ['helper.py'],
    checks: [{ test: testName, behavior: '两数相加' }],
    methods: [{ id: method, purpose: '求和', output: '和', sideEffects: false }],
  })
  fs.writeFileSync(path.join(dir, 'tests/test_calc.py'), 'from helper import calc\ndef test_calc():\n    assert calc(5, 1) == 6\n')
  const red = call('task_verify', { id: started.id, revision: started.revision })
  assert.equal(red.state, 'pending', JSON.stringify(red))
  assert.equal(red.reason, 'manual-repair', JSON.stringify(red))
  fs.writeFileSync(path.join(dir, 'tests/test_empty.py'), 'VALUE = 1\n')
  const brief = call('task_get', { id: started.id, view: 'repair' })
  assert.equal(brief.state, 'pending', JSON.stringify(brief))
  assert.equal(brief.reason, 'snapshot-changed', JSON.stringify(brief))
  assert.equal(brief.next, 'task_verify', JSON.stringify(brief))
  assert.deepEqual(brief.changedFiles, ['tests/test_empty.py'])
})

test('pytest historical failure cannot mask weakened assertions, and errors are filtered', t => {
  const root = tmpProject({ 'pytest.ini': '[pytest]\n', '.gitignore': '__pycache__/\n.pytest_cache/\n',
    'logic.py': 'def calc(n): return n * 2\n', 'test_old.py': 'from logic import calc\ndef test_old(): assert calc(2)==4\ndef test_other(): assert calc(3)==6\n' })
  t.after(() => cleanup(root))
  commitFixture(root)
  const svc = createProjectService('histpy')
  svc.bind([root])
  const ov = svc.call('project_overview'), binding = ov.project.binding
  svc.call('settings_update', { binding, revision: ov.revision, operationId: randomUUID(), patch: { gateMode: 'smart' } })
  assert.equal(CORE.runGate(root, { prepare: true, session: 'histpy' }).decision, 'pass')
  const f = path.join(root, 'test_old.py'), old = fs.readFileSync(f, 'utf8')
  fs.writeFileSync(f, old.replace('calc(3)==6', 'True'))
  fs.writeFileSync(path.join(root, 'logic.py'), 'def calc(n): return 99 if n==2 else n * 2\n')
  commitFixture(root)
  const spec = { binding, title: 'verify', files: ['logic.py'], checks: [{ test: 'test_new.py::test_new', behavior: 'new' }] }
  assert.throws(() => svc.call('task_start', spec), e => e.details?.recovery?.reason === 'assertion-review')
  fs.writeFileSync(f, old)
  commitFixture(root)
  const { id, revision } = svc.call('task_start', spec)
  fs.writeFileSync(path.join(root, 'test_new.py'), 'def test_new(): raise ValueError("api_key=PY_FAKE_SECRET")\n')
  const result = svc.call('task_verify', { binding, id, revision, view: 'full' })
  assert.ok(result.history.at(-1).failureExcerpt?.length)
  assert.doesNotMatch(JSON.stringify(result.history), /PY_FAKE_SECRET/)
})

test('pytest 已有方法负数边界改动触发 boundary-review 并支持工作区独立补测与修复', t => {
  const root = tmpProject({
    'pytest.ini': '[pytest]\n',
    '.gitignore': '__pycache__/\n.pytest_cache/\n',
    'payroll.py': 'def billable_hours(hours, rate):\n    return 0 if hours < 0 else hours * rate\n',
    'tests/test_payroll.py': 'from payroll import billable_hours\ndef test_positive():\n    assert billable_hours(4, 100) == 400\n',
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const svc = createProjectService('py-boundary', { defaultView: 'compact' })
  svc.bind([root])
  const ov = svc.call('project_overview'), binding = ov.project.binding
  const call = (name, args = {}) => svc.call(name, { binding, ...args })
  call('settings_update', {
    revision: ov.revision,
    operationId: randomUUID(),
    patch: { gateMode: 'smart' },
  })
  assert.equal(CORE.runGate(root, { prepare: true, session: 'py-boundary' }).decision, 'pass')

  const started = call('task_start', {
    title: '新增加班滞纳金',
    files: ['payroll.py'],
    checks: [{ test: 'tests/test_late.py::test_late', behavior: '按天计算滞纳金' }],
    methods: [{ id: 'payroll.py#late_penalty', planned: true, purpose: '滞纳金', output: '元', sideEffects: false }],
  })
  fs.writeFileSync(path.join(root, 'payroll.py'), [
    'def billable_hours(hours, rate):',
    '    if hours < 0:',
    '        return hours * rate',
    '    return hours * rate',
    'def late_penalty(days):',
    '    return days * 15 if days > 0 else 0',
  ].join('\n') + '\n')
  fs.writeFileSync(path.join(root, 'tests/test_late.py'), 'from payroll import late_penalty\ndef test_late():\n    assert late_penalty(2) == 30\n')

  const blocked = call('task_verify', { id: started.id, revision: started.revision, view: 'repair' })
  assert.equal(blocked.state, 'pending')
  assert.equal(blocked.reason, 'boundary-review')
  assert.equal(blocked.next, 'review-boundary')

  fs.writeFileSync(path.join(root, 'tests/test_boundary_hours.py'), 'from payroll import billable_hours\ndef test_negative_hours():\n    assert billable_hours(-5, 100) == 0\n')
  const caught = call('task_verify', { id: blocked.id, revision: blocked.revision, view: 'repair' })
  assert.equal(caught.state, 'pending', JSON.stringify(caught))
  assert.equal(caught.reason, 'unexpected-failures', JSON.stringify(caught))
  assert.deepEqual(caught.unexpected, ['tests/test_boundary_hours.py::test_negative_hours'])

  fs.writeFileSync(path.join(root, 'payroll.py'), [
    'def billable_hours(hours, rate):',
    '    if hours < 0:',
    '        return 0',
    '    return hours * rate',
    'def late_penalty(days):',
    '    return days * 15 if days > 0 else 0',
  ].join('\n') + '\n')
  const repaired = call('task_verify', { id: caught.id, revision: caught.revision, view: 'repair' })
  assert.equal(repaired.state, 'verified', JSON.stringify(repaired))
})

test('pytest 中途加入且有未提交改动时可通过 fromHead 从干净 HEAD 快照建立基线并拦截回归', t => {
  const root = tmpProject({
    'pytest.ini': '[pytest]\n',
    '.gitignore': '__pycache__/\n.pytest_cache/\n',
    'calc.py': 'def mul(a, b):\n    return a * b\n',
    'tests/test_calc.py': 'from calc import mul\ndef test_mul():\n    assert mul(3, 4) == 12\n',
  })
  t.after(() => cleanup(root))
  const head = commitFixture(root)

  const broken = 'def mul(a, b):\n    return a + b\n'
  fs.writeFileSync(path.join(root, 'calc.py'), broken)
  fs.writeFileSync(path.join(root, 'wip.py'), 'DRAFT = True\n')

  const svc = createProjectService('py-head')
  svc.bind([root])
  const binding = svc.call('project_overview').project.binding
  assert.equal(svc.call('baseline_prepare', { binding }).reason, 'clean-revision-required')

  const ready = svc.call('baseline_prepare', { binding, fromHead: true, requirement: 'Python HEAD 基线' })
  assert.equal(ready.decision, 'pass', JSON.stringify(ready))
  assert.equal(ready.isolated, true)
  assert.equal(ready.protection.commit, head)
  assert.equal(fs.readFileSync(path.join(root, 'calc.py'), 'utf8'), broken)
  assert.equal(fs.existsSync(path.join(root, 'wip.py')), true)
  const gate = CORE.runGate(root, { session: 'py-head' })
  assert.equal(gate.decision, 'block')
  assert.ok(['regression-after-green', 'strict-failures'].includes(gate.reason), gate.reason)
})
