import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { hash, isTest, localFile, testNames } from '../../e2e-suite/lib/fs-utils.mjs'
import { projectIdentity, stateFor, sessionKey } from '../../e2e-suite/lib/store-primitives.mjs'
import { isProjectAnchor, checkNamespace, isCodePath, shouldBlockFakeGreen } from '../../e2e-suite/lib/gate-namespace.mjs'
import { quoteCmdArg, extractFailureTail } from '../../e2e-suite/lib/runner-detect.mjs'

const ROOT = path.resolve(import.meta.dirname, '..', '..')

function localImportsOf(rel) {
  const txt = fs.readFileSync(path.join(ROOT, rel), 'utf8')
  return [...new Set(
    [...txt.matchAll(/(?:import|export)\s+[\s\S]*?from\s+['"](\.[^'"]+)['"]/gm)]
      .map(m => path.relative(ROOT, path.resolve(path.dirname(path.join(ROOT, rel)), m[1])).replace(/\\/g, '/'))
      .filter(p => !p.includes('/vendor/')),
  )]
}

test('decoupled leaf modules expose stable public contracts', () => {
  assert.equal(hash('abc').length, 64)
  assert.equal(isTest('tests/unit/a.test.mjs'), true)
  assert.equal(isTest('e2e-suite/lib/fs-utils.mjs'), false)
  assert.deepEqual(testNames('a.test.mjs', "test('one', () => {})\n"), ['one'])
  assert.throws(() => localFile(ROOT, '../escape.mjs'))

  assert.equal(typeof projectIdentity(ROOT), 'string')
  assert.equal(stateFor(ROOT).markerPath.endsWith('dirty'), true)
  assert.equal(sessionKey('s1')?.length, 64)

  assert.equal(isProjectAnchor('package.json'), true)
  assert.equal(isProjectAnchor('random.txt'), false)
  assert.equal(isCodePath('e2e-suite/lib/fs-utils.mjs'), true)
  assert.equal(checkNamespace('README.md'), null)
  assert.equal(shouldBlockFakeGreen('no-tests-executed', { gateMode: 'strict' }), true)

  assert.equal(quoteCmdArg('hello world'), '"hello world"')
  assert.match(extractFailureTail('ok\nnot ok 1 - boom\n', ['boom']), /boom/)
})

test('architectural layer boundaries remain acyclic and decoupled', () => {
  assert.deepEqual(localImportsOf('e2e-suite/lib/gate-namespace.mjs'), [])
  assert.deepEqual(localImportsOf('e2e-suite/lib/fs-utils.mjs'), ['e2e-suite/lib/task-cost.mjs'])
  assert.deepEqual(localImportsOf('e2e-suite/lib/store-primitives.mjs'), ['e2e-suite/lib/plugin-channel.mjs'])

  const rdImps = localImportsOf('e2e-suite/lib/runner-detect.mjs')
  assert.equal(rdImps.includes('e2e-suite/lib/gate-core.mjs'), false)
  assert.equal(rdImps.includes('e2e-suite/lib/project-store.mjs'), false)

  const gsImps = localImportsOf('e2e-suite/lib/gate-state.mjs')
  assert.equal(gsImps.includes('e2e-suite/lib/gate-core.mjs'), false)
  assert.equal(gsImps.includes('e2e-suite/lib/qa-assistant.mjs'), false)
  assert.equal(gsImps.includes('e2e-suite/lib/diff-coverage.mjs'), false)

  for (const phaseMod of ['e2e-suite/lib/gate-exports.mjs', 'e2e-suite/lib/gate-preflight.mjs', 'e2e-suite/lib/gate-verdict.mjs']) {
    assert.equal(localImportsOf(phaseMod).includes('e2e-suite/lib/gate-core.mjs'), false, `${phaseMod} must not import gate-core.mjs`)
  }
  assert.deepEqual(localImportsOf('e2e-suite/mcp/tool-schemas.mjs'), ['e2e-suite/lib/project-store.mjs'])
  assert.equal(localImportsOf('e2e-suite/mcp/project.mjs').includes('e2e-suite/lib/gate-core.mjs'), false)

  assert.deepEqual(localImportsOf('tests/harness/project.mjs'), ['e2e-suite/lib/store-primitives.mjs'])

  // Enforce zero circular static imports across e2e-suite/
  const srcFiles = []
  const walk = d => {
    for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
      if (e.name === 'vendor' || e.name === 'node_modules') continue
      const rel = `${d}/${e.name}`
      if (e.isDirectory()) walk(rel)
      else if (rel.endsWith('.mjs')) srcFiles.push(rel)
    }
  }
  walk('e2e-suite')
  const graph = new Map(srcFiles.map(f => [f, localImportsOf(f)]))
  const state = new Map()
  const cycles = []
  const dfs = (u, stack) => {
    state.set(u, 1)
    stack.push(u)
    for (const v of graph.get(u) || []) {
      if (state.get(v) === 1) cycles.push(stack.slice(stack.indexOf(v)).concat(v).join(' -> '))
      else if (!state.get(v) && graph.has(v)) dfs(v, stack)
    }
    stack.pop()
    state.set(u, 2)
  }
  for (const f of srcFiles) if (!state.get(f)) dfs(f, [])
  assert.deepEqual(cycles, [], `Unexpected circular imports:\n${cycles.join('\n')}`)
})
