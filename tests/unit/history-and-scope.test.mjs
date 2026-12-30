import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { historicalImpact } from '../../e2e-suite/lib/history-impact.mjs'
import { inventory, hash } from '../../e2e-suite/lib/task-assets.mjs'
import { inspectIndependentTests } from '../../e2e-suite/lib/repair-scope.mjs'

test('history-impact: reverse call graph discovers failing test calling a caller of modified helper', t => {
  const root = tmpProject({
    'helper.mjs': 'export function discount(x) { return x }\n',
    'service.mjs': "import { discount } from './helper.mjs'\nexport function checkout(x) { return discount(x) }\n",
    'unrelated.mjs': 'export function ping() { return 1 }\n',
    'checkout.test.mjs': "import { checkout } from './service.mjs'\nimport { ping } from './unrelated.mjs'\ntest('checkout_fail', () => assert.equal(checkout(10), 5))\ntest('ping_fail', () => assert.equal(ping(), 2))\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const task = { checks: [], methods: [{ id: 'helper.mjs#discount', name: 'discount' }] }
  const impacted = historicalImpact(root, inventory(root), task, ['checkout_fail', 'ping_fail'])
  assert.deepEqual(impacted, ['checkout_fail'])
})

test('repair-scope: inspectIndependentTests accepts unittest Python test files', t => {
  const root = tmpProject({
    'app.py': 'def add(a, b): return a + b\n',
    'tests/test_new.py': 'import unittest\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(1, 1)\n',
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  const appHash = hash(fs.readFileSync(path.join(root, 'app.py')))
  const assets = inventory(root)
  const task = {
    runner: 'unittest',
    protectedCases: [],
    existing: [],
    checks: [],
    snapshot: { hashes: { 'app.py': appHash }, tests: [] },
  }
  const res = inspectIndependentTests(root, task, assets, assets)
  assert.ok(Array.isArray(res.extra), JSON.stringify(res))
  assert.equal(res.extra.length, 1)
  assert.equal(res.extra[0].file, 'tests/test_new.py')
})
