import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { detect, runGate, stateFor, extractFailureTail } from '../../e2e-suite/lib/gate-core.mjs'
import { inspectDelivery } from '../../e2e-suite/lib/delivery.mjs'
import { isNewTestsOnly } from '../../e2e-suite/lib/smart-schedule.mjs'

const PLUGIN = fileURLToPath(new URL('../../e2e-suite/', import.meta.url))
const CLI = path.join(PLUGIN, 'lib', 'gate-cli.mjs')
const AG_HOOK = path.join(PLUGIN, 'hooks', 'antigravity.mjs')
const SESSION = 'f4e50d70-90db-4d58-b76a-d30f2809106c'

function dispatchAntigravity(root, event, extra = {}, env = {}) {
  const params = {
    conversationId: SESSION,
    rootConversationId: SESSION,
    cwd: root,
    workspacePaths: [root],
    hookEventName: event,
    executionNum: 0,
    continuationActive: false,
    fullyIdle: true,
    terminationReason: 'NO_TOOL_CALL',
    ...extra,
  }
  const r = spawnSync(process.execPath, [AG_HOOK], {
    cwd: PLUGIN,
    encoding: 'utf8',
    input: JSON.stringify(params),
    windowsHide: true,
    env: { ...process.env, TEST_GATE_SKIP: '0', TEST_GATE_GIT_CHECK: '1', ...env },
  })
  assert.equal(r.status, 0, r.stderr)
  return { response: JSON.parse(r.stdout), stderr: r.stderr }
}

function makeUnittestFixture(t) {
  const root = tmpProject({
    'calc.py': 'def add(a, b):\n    return a + b\n',
    'other.py': 'def mul(a, b):\n    return a * b\n',
    'tests/helper_mod.py': 'BIAS = 0\n',
    'tests/test_calc.py': [
      'import unittest',
      'from helper_mod import BIAS',
      'import calc',
      '',
      'class CalcTest(unittest.TestCase):',
      '    def test_add(self):',
      '        self.assertEqual(calc.add(2, 3), 5 + BIAS)',
      '',
    ].join('\n'),
    'tests/test_other.py': [
      'import unittest',
      'import other',
      '',
      'class OtherTest(unittest.TestCase):',
      '    def test_mul(self):',
      '        self.assertEqual(other.mul(2, 3), 6)',
      '',
    ].join('\n'),
  })
  commitFixture(root)
  t.after(() => cleanup(root))
  return root
}

test('unrecognized-test-stack 与 no-test-stack 区分，且 !plan 仍返回 nsWarnings', t => {
  const empty = tmpProject({ 'README.md': '# empty\n', 'src/app.rb': 'puts 1\n' })
  t.after(() => cleanup(empty))
  fs.mkdirSync(stateFor(empty).stateDir, { recursive: true })
  const rEmpty = runGate(empty, { session: SESSION, force: true })
  assert.equal(rEmpty.reason, 'no-test-stack')

  const unrec = tmpProject({
    'src/helper.test.mjs': "import test from 'node:test'\ntest('x', () => {})\n",
    'notes.txt': 'x\n',
  })
  t.after(() => cleanup(unrec))
  fs.mkdirSync(stateFor(unrec).stateDir, { recursive: true })
  fs.writeFileSync(stateFor(unrec).markerPath, 'src/helper.test.mjs\n')
  const rUnrec = runGate(unrec, { session: SESSION })
  assert.equal(rUnrec.reason, 'unrecognized-test-stack')
  assert.equal(rUnrec.testResult, 'not-run')
  assert.ok(rUnrec.unrecognizedTests?.includes('src/helper.test.mjs'))
  assert.ok(rUnrec.nsWarnings?.some(w => w.code === 'test-outside-namespace' && w.file === 'src/helper.test.mjs'))
})

test('extractFailureTail：超过 20KB 的 TAP 输出中精准保留靠前的失败报错块', () => {
  const failingBlock = [
    '# Subtest: manifest hash check',
    'not ok 2 - manifest hash check',
    '  ---',
    '  duration_ms: 12.34',
    '  error: \'expected manifest hash abc, got def\'',
    '  failureType: \'testCodeFailure\'',
    '  ...',
  ].join('\n')
  const filler = Array.from({ length: 240 }, (_, i) =>
    `# Subtest: passing test number ${i + 3} with extra padding text\nok ${i + 3} - passing test number ${i + 3} with extra padding text\n  ---\n  duration_ms: 1.0\n  ...`
  ).join('\n')
  const fullTap = `TAP version 13\nok 1 - first ok\n${failingBlock}\n${filler}\n1..242\n# tests 242\n# pass 241\n# fail 1\n`
  assert.ok(fullTap.length > 20_000)

  const extracted = extractFailureTail(fullTap, ['manifest hash check'], 3000)
  assert.ok(extracted.length <= 3000, `expected <= 3000 chars, got ${extracted.length}`)
  assert.match(extracted, /expected manifest hash abc, got def/)
  assert.match(extracted, /# tests 242/)
})

test('delivery：tests/harness 等共享辅助目录豁免 frozen-test，真实测试文件修改仍拦截', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'fee.mjs': 'export const fee = x => x * 2\n',
    'tests/harness/helper.mjs': 'export const helper = () => 1\n',
    'tests/old.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { fee } from '../fee.mjs'; test('old', () => assert.equal(fee(2), 4))\n",
  })
  t.after(() => cleanup(root))
  const head = commitFixture(root)
  const baseline = { runner: 'node-test', commit: head, failing: [], skipped: 0, cases: ['old'] }

  fs.writeFileSync(path.join(root, 'tests/harness/helper.mjs'), 'export const helper = () => 2\n')
  const harnessCheck = inspectDelivery(root, baseline, head)
  assert.notEqual(harnessCheck.issue, 'frozen-test')

  fs.writeFileSync(path.join(root, 'tests/old.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { fee } from '../fee.mjs'; test('old', () => assert.equal(fee(2), 4)) // edit\n")
  const realTestCheck = inspectDelivery(root, baseline, head)
  assert.equal(realTestCheck.issue, 'frozen-test')
  assert.equal(realTestCheck.file, 'tests/old.test.mjs')
})

