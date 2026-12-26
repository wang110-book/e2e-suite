// 显式运行 npm run test:pytest，依赖 Python 和 pytest。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as CORE from '../../e2e-suite/lib/gate-core.mjs'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { checkChangedGuards } from '../harness/changed-guards.mjs'

checkChangedGuards(true)

test('pytest 执行时新增失败和跳过同时发生，保留两个清单并拦截',t=>{
  const root=tmpProject({'pytest.ini':'[pytest]\n','test_price.py':'def test_a(): assert True\ndef test_b(): assert True\n'})
  t.after(()=>cleanup(root))
  commitFixture(root)
  assert.equal(CORE.runGate(root,{prepare:true}).reason,'green')
  fs.writeFileSync(path.join(root,'test_price.py'),'import pytest\ndef test_a(): assert False\n@pytest.mark.skip\ndef test_b(): assert True\n')
  const result=CORE.runGate(root,{force:true,full:true,once:{profile:'strict'}})
  assert.equal(result.decision,'block',JSON.stringify(result))
  assert.deepEqual(result.fresh,['test_price.py::test_a'])
  assert.deepEqual(result.missingCases,['test_price.py::test_b'])
})

test('pytest 空项目只在原实现上收集并保护真实通过的特征用例', () => {
  const dir = tmpProject({'pytest.ini':'[pytest]\n', 'price.py':'def amount(n): return n * 2\n'})
  try {
    commitFixture(dir)
    const svc = createProjectService()
    svc.bind([dir])
    const {binding} = svc.call('project_overview').project
    const task = svc.call('task_start',{binding, title:'计价封顶', files:['price.py'],
      checks:[{test:'test_new.py::test_cap',behavior:'最多计三件'}]})
    assert.equal(task.level,2)
    fs.writeFileSync(path.join(dir,'test_old.py'),'from price import amount\ndef test_old(): assert amount(2)==4\n')
    const p = svc.call('task_characterize',{binding,id:task.id,revision:task.revision})
    assert.deepEqual(p.protectedCases,['test_old.py::test_old'])
    assert.equal(p.bootstrap.status,'characterized')
    fs.writeFileSync(path.join(dir,'test_new.py'),'from price import amount\ndef test_cap(): assert amount(5)==6\n')
    fs.writeFileSync(path.join(dir,'price.py'),'def amount(n): return min(n, 3) * 2\n')
    const done = svc.call('task_verify',{binding,id:p.id,revision:p.revision})
    assert.equal(done.state,'verified')
  } finally { cleanup(dir) }
})

test('pytest 生成用例可受控还原复合参数，保持预期对象类型和原断言', () => {
  const dir = tmpProject({ 'pytest.ini': '[pytest]\n', 'logic.py': 'def echo(value): return value\n',
    'tests/test_old.py': 'from logic import echo\ndef test_old(): assert echo(1)==1\n' })
  try {
    commitFixture(dir)
    const service = createProjectService()
    service.bind([dir])
    const { binding } = service.call('project_overview').project
    const file = 'tests/test_structure.py', name = file + '::test_structure'
    const {id,revision} = service.call('task_start', { binding, title: '结构值', files: ['logic.py'],
      checks: [{ behavior: '保留 JSON 值类型', test: name }],
      methods: [{ id: 'logic.py#echo', purpose: '回显', output: '输入值', sideEffects: false }] })
    const data = { 中文: [null,0,false,'001','甲\n乙'] }
    const arg = { binding, id, revision, file, test: name, method: 'logic.py#echo',
      args: [JSON.stringify(data)], expected: data }
    assert.throws(() => service.call('task_backfill', arg), /重复编码/)
    const added = service.call('task_backfill', { ...arg, literalStrings: ['/args/0'] })
    const failed = service.call('task_verify', { binding, id, revision: added.revision })
    assert.deepEqual(failed.history[0].related, [name])
    const fixed = service.call('task_correct_test', { binding, id, revision: failed.revision, file,
      decode: ['/args/0'], argTypes: ['object'], reason: '还原对象' })
    assert.equal(fixed.state, 'verified',JSON.stringify(fixed))
    assert.equal(fixed.used,0)
    assert.equal(fixed.added[0].passedRun,fixed.history[1].runId)
  } finally { cleanup(dir) }
})

test('pytest 任务按完整用例 ID 自动补测，并从真实运行核对新旧功能', () => {
  const dir = tmpProject({ 'pytest.ini': '[pytest]\n', 'price.py': 'def total(qty): return qty * 30\n',
    'tests/test_old.py': 'from price import total\ndef test_old(): assert total(2)==60\n' })
  try {
    commitFixture(dir)
    const service = createProjectService()
    service.bind([dir])
    const { binding } = service.call('project_overview').project
    const file = 'tests/unit/test_empty.py', name = file + '::test_empty'
    const start = service.call('task_start', { binding, title: '空购物车', files: ['price.py'],
      checks: [{ behavior: '金额为零', test: name }],
      methods: [{ id: 'price.py#total', purpose: '计价', output: '元', sideEffects: false }] })
    const g = start.guidance
    assert.deepEqual(g.recommendations,[{file,test:name}])
    assert.deepEqual(g.methodIds,['price.py#total'])
    assert.deepEqual(g.protectedFiles,['tests/test_old.py'])
    assert.throws(() => service.call('task_backfill',{binding,id:start.id,revision:start.revision,
      file:'tests/test_wrong.py',method:g.methodIds[0],test:name,args:[0],expected:0}),
      e=>e.details.recovery.file===file)
    const added = service.call('task_backfill', { binding, id: start.id, revision: start.revision,
      ...g.recommendations[0], method:g.methodIds[0], args: [0], expected: 0 })
    const result = service.call('task_verify', { binding, id: start.id, revision: added.revision })
    assert.equal(result.state, 'verified', JSON.stringify(result))
    assert.equal(result.checks[0].status, 'passed')
    assert.deepEqual(result.protectedCases, ['tests/test_old.py::test_old'])
  } finally { cleanup(dir) }
})

test('pytest 修改前基线按文件与用例名保护，严格检查拒绝删除旧用例', () => {
  const dir = tmpProject({ 'pytest.ini': '[pytest]\n', 'tests/test_cart.py': 'def test_checkout(): assert True\ndef test_add(): assert True\n' })
  try {
    commitFixture(dir)
    const ready = CORE.runGate(dir, { prepare: true })
    assert.equal(ready.reason, 'green', JSON.stringify(ready))
    fs.writeFileSync(path.join(dir, 'tests/test_cart.py'), 'def test_checkout(): assert True\n')
    CORE.markEdit(dir, 'tests/test_cart.py')
    const subset = CORE.runGate(dir)
    assert.equal(subset.scope, 'subset')
    assert.equal(subset.reason, 'coverage-reduced')
    const r = CORE.runGate(dir, { ci: true })
    assert.equal(r.reason, 'coverage-reduced', JSON.stringify(r))
    assert.deepEqual(r.missingCases, ['tests/test_cart.py::test_add'])
  } finally { cleanup(dir) }
})

test('TIA 子集跑测全绿不得清基线、不得写绿史', () => {
  const dir = tmpProject({
    'pytest.ini': '[pytest]\ntestpaths = tests\n',
    'tests/test_a.py': 'def test_a():\n    assert False\n',
    'tests/test_b.py': 'def test_b():\n    assert True\n',
    'src/mod.py': 'x = 1\n',
  })
  try {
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
  } finally { cleanup(dir) }
})

test('pytest 实跑：分层同名和双命名目标都参与，公共夹具回退全量', () => {
  const dir = tmpProject({
    'pytest.ini': '[pytest]\n',
    'src/order.py': 'flag = False',
    'tests/api/__init__.py': '', 'tests/unit/__init__.py': '',
    'tests/api/test_order.py': 'def test_ok(): assert True',
    'tests/unit/test_order.py': 'def test_bad(): assert False',
    'tests/unit/order_test.py': 'def test_also(): assert True'
  })
  try {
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
  } finally { cleanup(dir) }
})

test('pytest 实跑：未收集到测试不能建立失败基线', () => {
  const dir = tmpProject({ 'pytest.ini': '[pytest]\n', 'tests/test_empty.py': '' })
  try {
    const r = CORE.runGate(dir, { force: true })
    assert.equal(r.reason, 'no-tests-executed', JSON.stringify(r))
    assert.equal(CORE.status(dir).baseline, null)
  } finally { cleanup(dir) }
})

test('pytest 区间批量补测保留布尔值与边界，变异验证只读原工程',t=>{
  const dir=tmpProject({'pytest.ini':'[pytest]\n','price.py':'def free(n): return n >= 10\n',
    'tests/test_old.py':'def test_old(): assert True\n'})
  t.after(()=>cleanup(dir))
  commitFixture(dir)
  const svc=createProjectService('one',{defaultView:'compact'})
  svc.bind([dir])
  const {binding}=svc.call('project_overview').project
  const method='price.py#free',file='tests/test_range.py',name=file+'::test_range'
  const task=svc.call('task_start',{binding,title:'包邮',files:['price.py'],
    checks:[{test:name,behavior:'十件起免运费'}],methods:[{id:method,purpose:'包邮',output:'布尔值',sideEffects:false}]})
  const ref={binding,id:task.id,test:name}
  const added=svc.call('task_backfill',{...ref,revision:task.revision,method,file,
    matrix:{exhaustive:true,ranges:[{args:[0],index:0,max:20,bands:[[0,false],[10,true]]}]}})
  const done=svc.call('task_verify',{binding,id:task.id,revision:added.revision})
  assert.equal(done.state,'verified')
  assert.equal(done.behavior.passed,21)
  const probe=svc.call('task_probe',{...ref,revision:done.revision,limit:1,budgetMs:20000})
  assert.equal(probe.killed,1,JSON.stringify(probe))
  assert.match(fs.readFileSync(path.join(dir,'price.py'),'utf8'),/>=/)
})

test('pytest 依据开工提交的整数规则生成库存交叉组合并复验',t=>{
  const test='tests/test_stock.py::test_stock'
  const method='stock.py#available'
  const dir=tmpProject({'pytest.ini':'[pytest]\n','stock.py':'def available(n, held): return max(0, n-held)\n',
    'tests/test_old.py':'def test_old(): assert True\n',
    'e2e.behaviors.json':JSON.stringify({[test]:{method,domains:[[0,19],[0,19]],expect:['max',0,['sub','$0','$1']]}})})
  t.after(()=>cleanup(dir))
  commitFixture(dir)
  const svc=createProjectService('one',{defaultView:'compact'})
  svc.bind([dir])
  const {binding}=svc.call('project_overview').project
  const task=svc.call('task_start',{binding,title:'可用库存',files:['stock.py'],checks:[{test,behavior:'可用量至少为零'}],
    methods:[{id:method,purpose:'按预留量计算库存',output:'整数',sideEffects:false}]})
  const done=svc.call('task_verify',{binding,...{id:task.id,revision:task.revision},view:'repair'})
  assert.equal(done.state,'verified',JSON.stringify(done))
  assert.equal(done.behavior.passed,400)
})

test('pytest P0-1/P0-2: 变更驱动联合分支检出、单元素 edits 修复与跨提交故障输入重放', t => {
  const test1 = 'tests/test_pay.py::test_pay'
  const test2 = 'tests/test_pay_v2.py::test_pay_v2'
  const method = 'pay.py#pay'
  const rule = { method, domains: [[0, 10000], [0, 12000]], perCallUs: 80, expect: ['max', 0, ['sub', '$0', ['floorDiv', ['mul', '$0', '$1'], 10000]]] }
  const dir = tmpProject({
    'pytest.ini': '[pytest]\n',
    'pay.py': 'def pay(x, y):\n    return max(0, x - (x * y) // 10000)\n',
    'tests/test_old.py': 'def test_old():\n    assert True\n',
    'e2e.behaviors.json': JSON.stringify({ [test1]: rule, [test2]: rule }),
  })
  t.after(() => cleanup(dir))
  commitFixture(dir)
  const svc = createProjectService('py410', { defaultView: 'compact' })
  svc.bind([dir])
  const ov = svc.call('project_overview')
  const binding = ov.project.binding
  const call = (name, args = {}) => svc.call(name, { binding, ...args })
  call('settings_update', {
    operationId: randomUUID(),
    revision: ov.revision,
    patch: { level: 4, taskRepair: true, mode: 'autonomous', repairLimit: 3 },
  })

  const r1 = call('task_start', {
    title: 'Python 联合故障修复',
    files: ['pay.py'],
    checks: [{ test: test1, behavior: '扣减万分比向下取整优惠' }],
    methods: [{ id: method, purpose: '计算支付金额', output: '整数分', sideEffects: false }],
  })
  fs.writeFileSync(path.join(dir, 'pay.py'),
    'def pay(x, y):\n    if x == 173 and y == 420:\n        return 0\n    return max(0, x - (x * y) // 10000)\n')
  const red = call('task_verify', { revision: r1.revision, view: 'repair' })
  assert.equal(red.state, 'repairable')
  const full1 = call('task_get', { id: r1.id, view: 'full' })
  assert.ok(full1.added[0].behavior.diffMatched >= 1)
  assert.equal(full1.added[0].behavior.riskTier, 'branch-change')
  assert.ok(full1.history.at(-1).faultEvidence.some(f => f.args[0] === 173 && f.args[1] === 420))

  const fixed = call('task_repair', {
    id: r1.id,
    revision: red.revision,
    reason: 'remove bogus py branch',
    edits: [{ file: 'pay.py', before: '    if x == 173 and y == 420:\n        return 0\n', after: '' }],
  })
  assert.equal(fixed.state, 'verified')
  assert.equal(fixed.next, 'done')

  commitFixture(dir)
  const r2 = call('task_start', {
    title: 'Python 跨提交重放',
    files: ['pay.py'],
    checks: [{ test: test2, behavior: '扣减万分比向下取整优惠' }],
    methods: [{ id: method, purpose: '计算支付金额', output: '整数分', sideEffects: false }],
  })
  assert.deepEqual(r2.faultProtection, { inherited: 1 })
  fs.writeFileSync(path.join(dir, 'pay.py'),
    'def pay(x, y):\n    if (x ^ y) == 265 and x + y == 593 and x < y:\n        return 0\n    return max(0, x - (x * y) // 10000)\n')
  const red2 = call('task_verify', { revision: r2.revision, view: 'repair' })
  assert.equal(red2.state, 'repairable')
  const full2 = call('task_get', { id: r2.id, view: 'full' })
  assert.ok(full2.added[0].behavior.faultReused >= 1)
  assert.ok(full2.history.at(-1).related.includes(test2))
})

test('pytest P0-3/P0-4: 未注册 Python 测试文件诊断与仅注释变更降档预算', t => {
  const testName = 'tests/test_calc.py::test_calc'
  const method = 'helper.py#calc'
  const dir = tmpProject({
    'pytest.ini': '[pytest]\n',
    'helper.py': 'def calc(x, y):\n    return x + y\n',
    'tests/test_old.py': 'def test_old():\n    assert True\n',
    'e2e.behaviors.json': JSON.stringify({
      [testName]: { method, domains: [[0, 10000], [0, 12000]], perCallUs: 80, anchors: [[42, 84]], expect: ['add', '$0', '$1'] },
    }),
  })
  t.after(() => cleanup(dir))
  commitFixture(dir)
  const svc = createProjectService('py410-p34', { defaultView: 'compact' })
  svc.bind([dir])
  const ov = svc.call('project_overview')
  const binding = ov.project.binding
  const call = (name, args = {}) => svc.call(name, { binding, ...args })
  call('settings_update', {
    operationId: randomUUID(),
    revision: ov.revision,
    patch: { level: 4, taskRepair: true, mode: 'autonomous', repairLimit: 3 },
  })

  // P0-4: 仅注释修改降档至 128 并保留 anchors
  const t1 = call('task_start', {
    title: 'Python 注释降档',
    files: ['helper.py'],
    checks: [{ test: testName, behavior: '两数相加' }],
    methods: [{ id: method, purpose: '求和', output: '和', sideEffects: false }],
  })
  fs.writeFileSync(path.join(dir, 'helper.py'), '# only comment\ndef calc(x, y):\n    return x + y\n')
  const ok = call('task_verify', { revision: t1.revision })
  assert.equal(ok.state, 'verified')
  const full = call('task_get', { id: t1.id, view: 'full' })
  assert.equal(full.added[0].behavior.riskTier, 'docs-comments')
  assert.equal(full.added[0].behavior.count, 128)
  assert.ok(fs.readFileSync(path.join(dir, full.added[0].file), 'utf8').includes('[42,84]'))

  // P0-3: 修复态下新建未注册 def test_ 的 Python 测试文件返回精准诊断
  fs.rmSync(path.join(dir, full.added[0].file))
  fs.writeFileSync(path.join(dir, 'helper.py'), 'def calc(x, y):\n    return x + y\n')
  const dir2 = tmpProject({
    'pytest.ini': '[pytest]\n',
    'helper.py': 'def calc(x, y):\n    if x == 5:\n        return 999\n    return x + y\n',
    'tests/test_old.py': 'def test_old():\n    assert True\n',
    'e2e.behaviors.json': JSON.stringify({
      [testName]: { method, domains: [[0, 10000], [0, 12000]], perCallUs: 80, expect: ['add', '$0', '$1'] },
    }),
  })
  t.after(() => cleanup(dir2))
  commitFixture(dir2)
  const svc2 = createProjectService('py410-diag', { defaultView: 'compact' })
  svc2.bind([dir2])
  const ov2 = svc2.call('project_overview')
  const b2 = ov2.project.binding
  const call2 = (name, args = {}) => svc2.call(name, { binding: b2, ...args })
  call2('settings_update', {
    operationId: randomUUID(),
    revision: ov2.revision,
    patch: { level: 4, taskRepair: true, mode: 'autonomous', repairLimit: 3 },
  })
  const t2 = call2('task_start', {
    title: '未注册测试诊断',
    files: ['helper.py'],
    checks: [{ test: testName, behavior: '两数相加' }],
    methods: [{ id: method, purpose: '求和', output: '和', sideEffects: false }],
  })
  const red = call2('task_verify', { revision: t2.revision })
  assert.equal(red.state, 'repairable')
  fs.writeFileSync(path.join(dir2, 'tests/test_empty.py'), 'VALUE = 1\n')
  const brief = call2('task_get', { view: 'repair' })
  assert.equal(brief.next, 'fix-test-file')
  assert.equal(brief.diagnostic.issue, 'unregistered-test-file')
})

test('pytest L5: 回归测试隔离重放、受控应用、选测规则并入 TIA 与撤销回退', t => {
  const dir = tmpProject({
    'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
    'calc.py': 'def discount(n):\n    return 0\n',
    'tests/test_calc.py': 'from calc import discount\ndef test_base():\n    assert discount(1) == 0\n',
  })
  t.after(() => cleanup(dir))
  commitFixture(dir)

  const svc = createProjectService('py5-l5', { defaultView: 'full' })
  svc.bind([dir])
  const binding = svc.call('project_overview').project.binding
  const call = (name, args = {}) => svc.call(name, { binding, ...args })

  assert.equal(call('baseline_prepare', { requirement: 'pytest L5' }).decision, 'pass')
  call('settings_update', {
    operationId: randomUUID(),
    revision: call('settings_get').revision,
    patch: { level: 5, mode: 'autonomous', taskRepair: true, repairLimit: 3 },
  })

  fs.writeFileSync(path.join(dir, 'calc.py'), 'def discount(n):\n    return 10 if n > 5 else 0\n')
  commitFixture(dir)
  const bugCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()

  fs.writeFileSync(path.join(dir, 'calc.py'), 'def discount(n):\n    return 10 if n >= 5 else 0\n')
  commitFixture(dir)
  const fixedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()

  const cand = call('l5_assets', {
    action: 'propose',
    kind: 'regression-test',
    file: 'tests/test_discount_edge.py',
    testName: 'test_threshold_five',
    content: 'from calc import discount\ndef test_threshold_five():\n    assert discount(5) == 10\n',
    bugCommit,
    fixedCommit,
  })
  const verified = call('l5_assets', { action: 'verify', candidateId: cand.candidate.id })
  assert.equal(verified.verification.ok, true, JSON.stringify(verified.verification))
  assert.equal(verified.verification.bugFailed, true)
  assert.equal(verified.verification.fixedPassed, true)
  assert.equal(verified.verification.regularDiscovered, true)

  call('l5_assets', { action: 'apply', candidateId: cand.candidate.id })
  commitFixture(dir)

  const rule = call('l5_assets', {
    action: 'propose',
    kind: 'selection-rule',
    module: 'calc.py',
    targets: ['tests/test_discount_edge.py'],
    historyCases: [{ dirtyFiles: ['calc.py'], expectedTargets: ['tests/test_discount_edge.py'] }],
  })
  assert.equal(call('l5_assets', { action: 'verify', candidateId: rule.candidate.id }).verification.ok, true)
  call('l5_assets', { action: 'apply', candidateId: rule.candidate.id })

  fs.writeFileSync(path.join(dir, 'calc.py'), 'def discount(n):\n    return 10 if n >= 5 else 0\n# touch\n')
  const run = CORE.runGate(dir, { force: true, full: false })
  assert.equal(run.schedule.reason, 'affected')
  const detail = call('run_detail', { id: run.runId })
  assert.ok(detail.attempts.at(-1).targets.includes('tests/test_discount_edge.py'))
  assert.equal(run.decision, 'pass')

  const reverted = call('l5_assets', { action: 'revert', candidateId: cand.candidate.id })
  assert.equal(reverted.candidate.status, 'reverted')
  assert.equal(fs.existsSync(path.join(dir, 'tests/test_discount_edge.py')), false)
})

test('pytest historical failure cannot mask weakened assertions, and errors are filtered',t=>{
  const root=tmpProject({'pytest.ini':'[pytest]\n','.gitignore':'__pycache__/\n.pytest_cache/\n',
    'logic.py':'def calc(n): return n * 2\n','test_old.py':'from logic import calc\ndef test_old(): assert calc(2)==4\ndef test_other(): assert calc(3)==6\n'})
  t.after(()=>cleanup(root))
  commitFixture(root)
  const svc=createProjectService('histpy')
  svc.bind([root])
  const ov=svc.call('project_overview'),binding=ov.project.binding
  svc.call('settings_update',{binding,revision:ov.revision,operationId:randomUUID(),patch:{level:5,mode:'autonomous',deliveryMode:'adaptive'}})
  assert.equal(CORE.runGate(root,{prepare:true,session:'histpy'}).decision,'pass')
  const f=path.join(root,'test_old.py'), old=fs.readFileSync(f,'utf8')
  fs.writeFileSync(f,old.replace('calc(3)==6','True'))
  fs.writeFileSync(path.join(root,'logic.py'),'def calc(n): return 99 if n==2 else n * 2\n')
  commitFixture(root)
  const spec={binding,title:'verify',files:['logic.py'],checks:[{test:'test_new.py::test_new',behavior:'new'}]}
  assert.throws(()=>svc.call('task_start',spec),e=>e.details?.recovery?.reason==='assertion-review')
  fs.writeFileSync(f,old)
  commitFixture(root)
  const {id,revision}=svc.call('task_start',spec)
  fs.writeFileSync(path.join(root,'test_new.py'),'def test_new(): raise ValueError("api_key=PY_FAKE_SECRET")\n')
  const result=svc.call('task_verify',{binding,id,revision,view:'full'})
  assert.ok(result.history.at(-1).failureExcerpt?.length)
  assert.doesNotMatch(JSON.stringify(result.history),/PY_FAKE_SECRET/)
})

test('pytest 已有方法负数边界改动触发 boundary-review 并支持独立预期补测与修复', t => {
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
    patch: { level: 5, mode: 'autonomous', deliveryMode: 'adaptive', taskRepair: true, repairLimit: 3 },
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

  const backfilled = call('task_backfill', {
    id: blocked.id,
    revision: blocked.revision,
    file: 'tests/test_boundary_hours.py',
    test: 'tests/test_boundary_hours.py::test_negative_hours',
    method: 'payroll.py#billable_hours',
    args: [-5, 100],
    expected: 0,
  })
  const caught = call('task_verify', { id: backfilled.id, revision: backfilled.revision, view: 'repair' })
  assert.equal(caught.state, 'repairable')

  const repaired = call('task_repair', {
    id: caught.id,
    revision: caught.revision,
    reason: '负数工时归零',
    file: 'payroll.py',
    before: '    if hours < 0:\n        return hours * rate',
    after: '    if hours < 0:\n        return 0',
    view: 'repair',
  })
  assert.equal(repaired.state, 'verified')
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
  assert.equal(CORE.runGate(root, { session: 'py-head' }).reason, 'regression-after-green')
})
