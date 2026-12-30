import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseParamNames, classifyDiffText, extractDiffCandidates } from '../../e2e-suite/lib/diff-inputs.mjs'
import { variants, maskNonCode } from '../../e2e-suite/lib/behavior-probe.mjs'
import { combinations, samplingPlan } from '../../e2e-suite/lib/behavior-plan.mjs'

test('差异输入饱和时保留关系、历史点、两端边界和精确联合输入', () => {
  const rule = { domains: [[0,100000]], expect: '$0', anchors: [[17]],
    relations: [{ kind: 'nondecreasing', delta: [1] }] }
  const diffInputs = Array.from({length:64}, (_,i) => [100+i*10])
  const batch = combinations(rule,64,64,[[42]],{diffInputs,faultInputs:[[45]]})
  assert.equal(batch.examples.length,64)
  assert.ok(batch.pairs > 0)
  for (const n of [0,1,17,42,45,100,99999,100000]) assert.ok(batch.examples.some(([[x]])=>x===n))
  assert.equal(batch.reused,1)
  assert.equal(batch.faultReused,1)
})

test('有限预算优先保留布尔与整数联合条件', () => {
  const rows = extractDiffCandidates(['if (x === 173 && enabled && y === 420) return 0'],
    ['x','enabled','y'], [[0,10000],[false,true],[0,12000]], 4)
  assert.deepEqual(rows[0],[173,true,420])
})

test('变异不进入跨行模板或文档字符串，也不在块内右括号处停止', () => {
  const entry={definition:{line:1}}
  const js='function f(x) {\n  const msg = `foo\n  x >= 20\n  `\n  if (x) {\n    x = 1\n  }\n  return x + 1\n}'
  assert.deepEqual(variants(js,entry,false).map(v=>v.line),[8])
  const py='def f(x):\n    """\n    x >= 10\n    """\n    return x + 1'
  assert.deepEqual(variants(py,entry,true).map(v=>v.line),[5])
})

test('parseParamNames 正确清理默认值、rest 参数和 Python 类型标注', () => {
  assert.deepEqual(parseParamNames('x, y = 10'), ['x', 'y'])
  assert.deepEqual(parseParamNames('amount: int, rate: int = 0'), ['amount', 'rate'])
  assert.deepEqual(parseParamNames('...items'), ['items'])
  assert.deepEqual(parseParamNames(''), [])
})

test('classifyDiffText 区分注释文档、分支、算术、公开入口和纯重构', () => {
  assert.equal(classifyDiffText('', 'pay.mjs').tier, 'none')
  assert.equal(classifyDiffText('+ // only comment\n- /* old */', 'pay.mjs').tier, 'docs-comments')
  assert.equal(classifyDiffText('+ # python comment', 'pay.py').tier, 'docs-comments')
  assert.equal(classifyDiffText('+ export function pay(x) {}', 'pay.mjs').tier, 'public-entry')
  assert.equal(classifyDiffText('+ if (x >= 1000) return 0', 'pay.mjs').tier, 'branch-change')
  assert.equal(classifyDiffText('+ const fee = Math.floor(x * y / 10000)', 'pay.mjs').tier, 'arithmetic-change')
  assert.equal(classifyDiffText('- const tmp = x   \n+ const tmp = x', 'helper.mjs').tier, 'refactor')
  for (const diff of ['+ const label = String(x)', '- return 3600\n+ return 3601',
    '- x = 1\n+ x = 2', '- "a"\n+ "b"', '- return true\n+ return false']) {
    assert.equal(classifyDiffText(diff, 'helper.mjs').tier, 'unknown')
  }
  assert.equal(classifyDiffText('+ const tmp = x', 'pay.mjs', '计算支付金额').isMoneyOrStock, true)
})

test('extractDiffCandidates 提取单参边界、联合条件、取整分母与差值并过滤越界项', () => {
  const domains = [[0, 10000], [0, 12000]]
  const joint = extractDiffCandidates([
    'if (x === 173 && y === 420) return 0',
    'if (x >= 1000) return Math.floor(x * y / 10000)',
  ], ['x', 'y'], domains, 64)
  assert.ok(joint.some(a => a[0] === 173 && a[1] === 420))
  assert.ok(joint.some(a => a[0] === 172 && a[1] === 420))
  assert.ok(joint.some(a => a[0] === 999))
  assert.ok(joint.some(a => a[0] === 1000))
  assert.ok(joint.some(a => a[0] === 1001))
  assert.ok(joint.every(([x, y]) => x >= 0 && x <= 10000 && y >= 0 && y <= 12000))

  const pyJoint = extractDiffCandidates([
    'if x == 93 and y == 159:',
    '    return 0',
  ], ['x', 'y'], domains, 64, true)
  assert.deepEqual(pyJoint[0], [93, 159])

  // 注释和字符串中的数字不误识别为代码分支
  const ignored = extractDiffCandidates([
    "// if (x === 555 && y === 666) return 0",
    "const msg = 'if (x === 777 && y === 888)'",
  ], ['x', 'y'], domains, 64)
  assert.equal(ignored.length, 0)

  // 越界常量会被安全丢弃
  const bounded = extractDiffCandidates(['if (x === 999999) return 0'], ['x'], [[0, 100]], 64)
  assert.equal(bounded.length, 0)
})

test('behavior-probe maskNonCode 与 variants 在注释及字符串后继续扫描精确坐标', () => {
  const js = [
    'export function calc(x, flag) {',
    "  // guard: if (x <= 0) throw 'bad'",
    "  if (x < 0) throw new Error('negative >= 0')",
    '  /* block',
    '     comment >= < */',
    '  if (x >= 10) return x + 1',
    '  return x',
    '}',
  ].join('\n')
  const list = variants(js, { definition: { line: 1 } }, false)
  assert.ok(list.some(v => v.line === 3 && v.from === '<'))
  assert.ok(list.some(v => v.line === 6 && v.from === '>=' && js.split('\n')[5].slice(v.column, v.column + 2) === '>='))
  assert.ok(!list.some(v => v.line === 2 || v.line === 5))

  const py = [
    'def calc(x):',
    '    # comment x >= 5',
    '    msg = "ignore < 1"',
    '    if x >= 10:',
    '        return x - 1',
    '    return x',
  ].join('\n')
  const pyList = variants(py, { definition: { line: 1 } }, true)
  assert.ok(pyList.some(v => v.line === 4 && v.from === '>=' && py.split('\n')[3].slice(v.column, v.column + 2) === '>='))
  assert.equal(maskNonCode('a + "x+y" // z', false).length, 'a + "x+y" // z'.length)
})

test('diff-inputs + behavior-plan: strict inequality generates TRUE witness and samplingPlan avoids 3000ms cliff', () => {
  const cands = extractDiffCandidates(
    ['export function f(x, y) {', '  if (x > 10 && y < 20) return 99', '  return 0', '}'],
    ['x', 'y'],
    [[0, 100], [0, 100]],
    64,
    false,
  )
  // Must include the satisfying witness (11, 19) where x > 10 && y < 20 is TRUE.
  assert.ok(cands.some(row => row[0] === 11 && row[1] === 19), `expected [11,19] in ${JSON.stringify(cands)}`)

  const sp = samplingPlan(2500, false, 100)
  assert.ok(sp.sampleLimit > 64, `expected smooth budget > 64 at 2500ms, got ${sp.sampleLimit}`)
})
