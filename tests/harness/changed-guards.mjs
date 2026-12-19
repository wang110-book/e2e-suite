import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { tmpProject, commitFixture, cleanup } from './project.mjs'

export function checkChangedGuards(py) {
  for (const split of [true, false]) {
    const label = split ? '仅修改跨行联合条件的第二行' : '只修改返回常量时不降低预算'
    test((py ? 'pytest ' : 'node ') + label, t => {
      const file = py ? 'helper.py' : 'helper.mjs'
      const name = py ? 'tests/test_guard.py::test_guard' : 'guard'
      const method = file + '#calc'
      const rule = split
        ? { domains: [[0,10000],[0,12000]], expect: ['add','$0','$1'] }
        : { domains: [[0,10000]], expect: '$0' }
      const source = split
        ? py ? 'def calc(x, y):\n    if (x == 173 and  # keep\n        y == 0):\n        return x\n    return x + y\n'
          : 'export function calc(x,y) {\n  if (x === 173 && // keep\n      y === 0) return x\n  return x + y\n}\n'
        : py ? 'def calc(x):\n    if x == 3600:\n        return 3600\n    return x\n'
          : 'export function calc(x) {\n  if (x === 3600) {\n    return 3600\n  }\n  return x\n}\n'
      const root = tmpProject({
        ...(py ? { 'pytest.ini': '[pytest]\n', 'tests/test_old.py': 'def test_old():\n    assert True\n' }
          : { 'package.json': '{"scripts":{"test":"node --test"}}',
              'tests/old.test.mjs': "import test from 'node:test'\ntest('old',()=>{})\n" }),
        [file]: source,
        'e2e.behaviors.json': JSON.stringify({ [name]: { method, perCallUs: 80, ...rule } }),
      })
      t.after(() => cleanup(root))
      commitFixture(root)
      const svc = createProjectService('changed-guards', { defaultView: 'compact' })
      svc.bind([root])
      const overview = svc.call('project_overview')
      const call = (tool, args) => svc.call(tool, { binding: overview.project.binding, ...args })
      call('settings_update', { operationId: randomUUID(), revision: overview.revision,
        patch: { level: 4, taskRepair: true, mode: 'autonomous', repairLimit: 3 } })
      const behavior = split ? '返回两数之和' : '原样返回秒数'
      const start = call('task_start', { title: behavior, files: [file], checks: [{ test: name, behavior }],
        methods: [{ id: method, purpose: behavior, output: '整数', sideEffects: false }] })
      const modified = split ? source.replace('= 0)', '= 420)') : source.replace('return 3600', 'return 3601')
      fs.writeFileSync(path.join(root, file), modified)
      const result = call('task_verify', { revision: start.revision, view: 'repair' })
      assert.equal(result.state, 'repairable')
      const full = call('task_get', { id: start.id, view: 'full' })
      const stats = full.added[0].behavior
      assert.equal(stats.count, 1024)
      assert.equal(stats.riskTier, split ? 'branch-change' : 'unknown')
      assert.ok(stats.diffMatched > 0)
      assert.deepEqual(full.history.at(-1).faultEvidence[0].args, split ? [173,420] : [3600])
    })
  }
}
