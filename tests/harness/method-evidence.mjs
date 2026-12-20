import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { tmpProject, cleanup, commitFixture } from './project.mjs'
import { callTask } from '../../e2e-suite/lib/tasks.mjs'
import { hash } from '../../e2e-suite/lib/task-assets.mjs'
import { changeSettings, settingsFor, projectDir, runDetail } from '../../e2e-suite/lib/project-store.mjs'

const session = 'method-evidence-regression'
const nodeHeader = "import test from 'node:test'\nimport assert from 'node:assert/strict'\n"
const nodePass = "test('acceptance', () => assert.equal(2 + 2, 4))\n"
const pythonPass = 'def test_acceptance():\n    assert 2 + 2 == 4\n'

export const negativeCases = [
  'comment-only', 'string-only', 'local-namesake', 'other-file-namesake',
  'nested-namesake', 'dead-branch', 'import-only', 'skipped-call', 'collection-only-call',
]
export const positiveCases = ['direct', 'alias', 'indirect']
export const pythonDeferredCases = ['generator-not-iterated', 'coroutine-not-awaited']

const languages = {
  'node-test': {
    file: 'price.mjs', testFile: 'tests/acceptance.test.mjs', check: 'acceptance',
    protectedFile: 'tests/original.test.mjs', protectedCase: 'regular',
    initial: 'export function regular(n) { return n * 30 }\n' +
      'export function checkout(n) { return bulk(n) }\n' +
      'export function decoy(n) {\n  function bulk(n) { return n * 25 }\n  return bulk(n)\n}\n',
    files: {
      'package.json': '{"type":"module","scripts":{"test":"node --test"}}\n',
      'other.mjs': 'export function bulk(n) { return n * 25 }\n',
      'tests/original.test.mjs': nodeHeader + "import { regular } from '../price.mjs'\n" +
        "test('regular', () => assert.equal(regular(2), 60))\n",
    },
    target: 'export function bulk(n) { return n * 25 }\n',
    // If any negative fixture invokes the target body, its uncaught sentinel fails the real runner.
    uncalled: 'export function bulk(n) { throw new Error("TARGET_BODY_EXECUTED") }\n',
  },
  pytest: {
    file: 'price.py', testFile: 'tests/test_acceptance.py', check: 'tests/test_acceptance.py::test_acceptance',
    protectedFile: 'tests/test_original.py', protectedCase: 'tests/test_original.py::test_regular',
    initial: 'def regular(n):\n    return n * 30\n\n' +
      'def checkout(n):\n    return bulk(n)\n\n' +
      'def decoy(n):\n    def bulk(n):\n        return n * 25\n    return bulk(n)\n\n',
    files: {
      'pytest.ini': '[pytest]\n',
      'other.py': 'def bulk(n):\n    return n * 25\n',
      'tests/test_original.py': 'from price import regular\n\ndef test_regular():\n    assert regular(2) == 60\n',
    },
    target: 'def bulk(n):\n    return n * 25\n',
    uncalled: 'def bulk(n):\n    raise AssertionError("TARGET_BODY_EXECUTED")\n',
  },
}

export function testSource(runner, scenario) {
  if (runner === 'node-test') {
    const cases = {
      'comment-only': '// bulk is mentioned only in this comment.\n' + nodePass,
      'string-only': "const note = 'bulk'\n" + nodePass,
      'local-namesake': 'function bulk(n) { return n * 25 }\n' +
        "test('acceptance', () => assert.equal(bulk(3), 75))\n",
      'other-file-namesake': "import { bulk } from '../other.mjs'\n" +
        "test('acceptance', () => assert.equal(bulk(3), 75))\n",
      'nested-namesake': "import { decoy as bulk } from '../price.mjs'\n" +
        "test('acceptance', () => assert.equal(bulk(3), 75))\n",
      'dead-branch': "import { bulk } from '../price.mjs'\n" +
        "test('acceptance', () => { if (false) assert.equal(bulk(3), 75); assert.equal(2 + 2, 4) })\n",
      'import-only': "import { bulk } from '../price.mjs'\n" + nodePass,
      'skipped-call': "import { bulk } from '../price.mjs'\n" +
        "test.skip('not executed', () => assert.equal(bulk(3), 75))\n" + nodePass,
      'collection-only-call': "import { bulk } from '../price.mjs'\n" +
        'bulk(3) // Module collection, before any test starts.\n' + nodePass,
      direct: "import { bulk } from '../price.mjs'\n" +
        "test('acceptance', () => assert.equal(bulk(3), 75))\n",
      alias: "import { bulk as subject } from '../price.mjs'\n" +
        "test('acceptance', () => assert.equal(subject(3), 75))\n",
      indirect: "import { checkout } from '../price.mjs'\n" +
        "test('acceptance', () => assert.equal(checkout(3), 75))\n",
    }
    assert.ok(Object.hasOwn(cases, scenario), scenario)
    return nodeHeader + cases[scenario]
  }
  const cases = {
    'comment-only': '# bulk is mentioned only in this comment.\n' + pythonPass,
    'string-only': "note = 'bulk'\n" + pythonPass,
    'local-namesake': 'def bulk(n):\n    return n * 25\n\ndef test_acceptance():\n    assert bulk(3) == 75\n',
    'other-file-namesake': 'from other import bulk\n\ndef test_acceptance():\n    assert bulk(3) == 75\n',
    'nested-namesake': 'from price import decoy as bulk\n\ndef test_acceptance():\n    assert bulk(3) == 75\n',
    'dead-branch': 'from price import bulk\n\ndef test_acceptance():\n' +
      '    if False:\n        assert bulk(3) == 75\n    assert 2 + 2 == 4\n',
    'import-only': 'from price import bulk\n\n' + pythonPass,
    'skipped-call': 'import pytest\nfrom price import bulk\n\n' +
      '@pytest.mark.skip(reason="regression fixture")\ndef test_not_executed():\n    assert bulk(3) == 75\n\n' + pythonPass,
    'collection-only-call': 'from price import bulk\n\nbulk(3) # Module collection, before any test starts.\n\n' + pythonPass,
    direct: 'from price import bulk\n\ndef test_acceptance():\n    assert bulk(3) == 75\n',
    alias: 'from price import bulk as subject\n\ndef test_acceptance():\n    assert subject(3) == 75\n',
    indirect: 'from price import checkout\n\ndef test_acceptance():\n    assert checkout(3) == 75\n',
    'generator-not-iterated': 'from price import bulk\n\ndef test_acceptance():\n' +
      '    unused = bulk(3)\n    unused.close()\n    assert 2 + 2 == 4\n',
    'coroutine-not-awaited': 'from price import bulk\n\ndef test_acceptance():\n' +
      '    unused = bulk(3)\n    unused.close()\n    assert 2 + 2 == 4\n',
  }
  assert.ok(Object.hasOwn(cases, scenario), scenario)
  return cases[scenario]
}

export function fixture(t, runner, scenario, options = {}) {
  const language = languages[runner]
  assert.ok(language, runner)
  const root = tmpProject({ ...language.files, [language.file]: language.initial })
  t.after(() => cleanup(root))
  commitFixture(root)
  changeSettings(root, session, { revision: settingsFor(root, session).revision,
    operationId: randomUUID(), patch: { level: 4, mode: 'autonomous', taskRepair: true, repairLimit: 2 } })
  const methodId = language.file + '#bulk'
  let task
  const call = (name, args = {}) => callTask(root, session, name, args)
  const step = (action, args = {}) => {
    const ref = task ? { id: task.id, revision: task.revision } : {}
    task = call('task_' + action, { ...ref, ...args })
    return task
  }
  const write = (text, file = language.testFile) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), text)
  }
  const start = step('start', {
    title: 'Verify the exact planned bulk implementation', files: [language.file],
    checks: [{ test: language.check, behavior: 'Three units cost 75' }],
    methods: [{ id: methodId, planned: true, purpose: 'Bulk pricing', output: 'Total', sideEffects: false }],
  })
  assert.equal(start.methods[0].status, 'planned')
  assert.equal(start.level, 4)
  assert.equal(start.limit, 2)
  assert.deepEqual(start.protectedFiles, [language.protectedFile])
  let target = negativeCases.includes(scenario) && scenario !== 'collection-only-call' ? language.uncalled : language.target
  if (scenario === 'generator-not-iterated') target = 'def bulk(n):\n    raise AssertionError("TARGET_BODY_EXECUTED")\n    yield n * 25\n'
  if (scenario === 'coroutine-not-awaited') target = 'async def bulk(n):\n    raise AssertionError("TARGET_BODY_EXECUTED")\n'
  if (options.failing) target = language.target.replace('n * 25', 'n * 35')
  write(language.initial + target, language.file)
  write(testSource(runner, scenario))
  return { root, runner, scenario, language, methodId, start, call, step, write,
    get task() { return task },
    read: file => fs.readFileSync(path.join(root, file), 'utf8') }
}

export function seedLegacyAsset(f, runtimeVersion) {
  const current = f.call('task_assets').methods.find(m => m.id === f.methodId)
  const legacy = { ...current, planned: true, status: 'verified', verifiedRun: f.start.beforeRun,
    purpose: 'Legacy static-only evidence', output: 'Total', sideEffects: false }
  if (runtimeVersion) legacy.runtimeEvidence = { version: runtimeVersion, kind: 'runtime-call', runner: f.runner,
    complete: true, runId: legacy.verifiedRun,
    methods: [{ id: current.id, digest: current.digest, definition: current.definition, calls: 1 }] }
  const folder = path.join(projectDir(f.root), 'methods', hash(f.methodId), current.digest)
  fs.mkdirSync(folder, { recursive: true })
  const file = path.join(folder, legacy.verifiedRun + '.json')
  fs.writeFileSync(file, JSON.stringify(legacy))
  return { file, value: legacy }
}

function recordsIn(folder) {
  if (!fs.existsSync(folder)) return []
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(folder, entry.name)
    return entry.isDirectory() ? recordsIn(file) : entry.name.endsWith('.json')
      ? [{ file, value: JSON.parse(fs.readFileSync(file, 'utf8')) }] : []
  })
}

export function observe(f, phase = f.scenario) {
  const task = f.task
  const method = task.methods.find(m => m.id === f.methodId)
  const asset = f.call('task_assets').methods.find(m => m.id === f.methodId)
  const dir = projectDir(f.root)
  const registered = recordsIn(path.join(dir, 'methods', hash(f.methodId)))
    .map(({ file, value }) => ({ file: path.relative(dir, file).replaceAll('\\', '/'), value }))
  const run = runDetail(f.root, task.assessment.runId)
  const observed = { runner: f.runner, scenario: phase, task, method, asset, registered, run,
    source: f.read(f.language.file), testSource: f.read(f.language.testFile),
    protectedSource: f.read(f.language.protectedFile) }
  const log = process.env.E2E_METHOD_EVIDENCE_LOG
  if (log) fs.appendFileSync(log, JSON.stringify(observed) + '\n')
  return observed
}

export function assertFullRun(f, observed) {
  assert.equal(observed.run.scope, 'full')
  assert.equal(observed.run.taskId, f.task.id)
  assert.equal(observed.run.pending, false)
  assert.ok(observed.run.passed.includes(f.language.protectedCase))
  assert.equal(f.read(f.language.protectedFile), f.language.files[f.language.protectedFile])
  assert.deepEqual(f.task.protectedFiles, [f.language.protectedFile])
  assert.equal(f.task.level, 4)
  assert.equal(f.task.limit, 2)
}

export function assertRejected(f, observed) {
  assertFullRun(f, observed)
  assert.equal(observed.run.testResult, 'passed')
  assert.ok(observed.run.passed.includes(f.language.check))
  assert.equal(f.task.checks[0].status, 'passed')
  assert.equal(f.task.state, 'pending', JSON.stringify(observed))
  assert.equal(f.task.reason, 'missing-evidence')
  assert.equal(observed.method.status, 'implemented')
  assert.equal(observed.method.verifiedRun, undefined)
  assert.ok(f.task.history.at(-1).missing.includes(f.methodId))
  assert.equal(observed.asset.verifiedRun, undefined)
  assert.equal(observed.registered.length, 0)
  assert.deepEqual(f.task.history.at(-1).budget, { plugin: 0, external: 0, used: 0, limit: 2 })
}

export function assertVerified(f, observed, budget = 0) {
  assertFullRun(f, observed)
  assert.equal(observed.run.testResult, 'passed')
  assert.ok(observed.run.passed.includes(f.language.check))
  assert.equal(f.task.state, 'verified', JSON.stringify(observed))
  assert.equal(f.task.reason, 'all-verified')
  assert.equal(observed.method.status, 'verified')
  assert.equal(observed.method.verifiedRun, observed.run.id)
  assert.equal(observed.run.methodEvidence.version, 2)
  assert.equal(observed.method.runtimeEvidence.version, 2)
  assert.equal(observed.method.digest, hash(f.read(f.language.file)))
  assert.equal(observed.asset.verifiedRun, observed.run.id)
  const record = observed.registered.find(item => item.value.verifiedRun === observed.run.id)
  assert.ok(record)
  assert.equal(record.value.id, f.methodId)
  assert.equal(record.value.digest, observed.method.digest)
  assert.equal(record.file, `methods/${hash(f.methodId)}/${observed.method.digest}/${observed.run.id}.json`)
  assert.equal(f.task.used, budget)
}
