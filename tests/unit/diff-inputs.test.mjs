import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseParamNames, classifyDiffText, extractDiffCandidates } from '../../e2e-suite/lib/diff-inputs.mjs'
import { variants, maskNonCode } from '../../e2e-suite/lib/behavior-probe.mjs'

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
  assert.equal(classifyDiffText('+ const label = String(x)', 'helper.mjs').tier, 'refactor')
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
