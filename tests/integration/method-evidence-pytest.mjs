// Explicit integration suite: Python + pytest are required, matching tests/integration/pytest.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, negativeCases, positiveCases, pythonDeferredCases, testSource, observe,
  seedLegacyAsset, assertFullRun, assertRejected, assertVerified } from '../harness/method-evidence.mjs'

for (const scenario of [...negativeCases, ...pythonDeferredCases]) {
  test(`pytest planned method rejects ${scenario} after a full successful task run`, t => {
    const f = fixture(t, 'pytest', scenario)
    f.step('verify')
    assertRejected(f, observe(f))
  })
}

for (const scenario of positiveCases) {
  test(`pytest planned method accepts exact-source ${scenario} calls and registers the asset`, t => {
    const f = fixture(t, 'pytest', scenario)
    f.step('verify')
    const observed = observe(f)
    assertVerified(f, observed)
    assert.equal(observed.registered.length, 1)
  })
}

test('pytest rejects a collection-started generator closed inside an unrelated passing test', t => {
  const f = fixture(t, 'pytest', 'direct')
  f.write(f.language.initial + 'def bulk(n):\n    yield n * 25\n' +
    '    raise AssertionError("BODY_AFTER_YIELD_MUST_NOT_RUN")\n', f.language.file)
  f.write('from price import bulk\n\ncollected = bulk(3)\nassert next(collected) == 75\n\n' +
    'def test_acceptance():\n    collected.close()\n    assert 2 + 2 == 4\n')
  f.step('verify')
  const observed = observe(f, 'generator-started-in-collection-closed-in-test')
  assertRejected(f, observed)
  assert.equal(observed.run.methodEvidence.complete, true)
  assert.equal(observed.run.methodEvidence.methods.find(m => m.id === f.methodId).calls, 0)
})

for (const [kind, source] of [
  ['generator', 'def bulk(n):\n    raise AssertionError("TARGET_BODY_EXECUTED")\n    yield n * 25\n'],
  ['coroutine', 'async def bulk(n):\n    raise AssertionError("TARGET_BODY_EXECUTED")\n'],
]) {
  test(`pytest rejects throw into an unstarted ${kind} without method execution`, t => {
    const f = fixture(t, 'pytest', 'direct')
    f.write(f.language.initial + source, f.language.file)
    f.write('import pytest\nfrom price import bulk\n\ndef test_acceptance():\n' +
      '    unused = bulk(3)\n    with pytest.raises(RuntimeError, match="before-entry"):\n' +
      '        unused.throw(RuntimeError("before-entry"))\n    assert 2 + 2 == 4\n')
    f.step('verify')
    const observed = observe(f, `${kind}-throw-before-entry`)
    assertRejected(f, observed)
    assert.equal(observed.run.methodEvidence.complete, true)
    assert.equal(observed.run.methodEvidence.methods.find(m => m.id === f.methodId).calls, 0)
  })
}

test('pytest verifies a generator first iterated inside the test and registers its exact method', t => {
  const f = fixture(t, 'pytest', 'direct')
  f.write(f.language.initial + 'def bulk(n):\n    yield n * 25\n', f.language.file)
  f.write('from price import bulk\n\ndef test_acceptance():\n    assert list(bulk(3)) == [75]\n')
  f.step('verify')
  const observed = observe(f, 'generator-first-iterated-in-test')
  assertVerified(f, observed)
  assert.equal(observed.registered.length, 1)
})

test('pytest verifies a coroutine first awaited inside the test across suspension', t => {
  const f = fixture(t, 'pytest', 'direct')
  f.write(f.language.initial + 'async def bulk(n):\n    import asyncio\n' +
    '    await asyncio.sleep(0)\n    return n * 25\n', f.language.file)
  f.write('import asyncio\nfrom price import bulk\n\ndef test_acceptance():\n' +
    '    assert asyncio.run(bulk(3)) == 75\n')
  f.step('verify')
  const observed = observe(f, 'coroutine-first-awaited-in-test')
  assertVerified(f, observed)
  assert.equal(observed.registered.length, 1)
})

for (const runtimeVersion of [undefined, 1]) test(`pytest ignores legacy ${runtimeVersion ? 'v1 runtime' : 'static-only'} assets until fresh verification`, t => {
  const f = fixture(t, 'pytest', 'direct')
  const legacy = seedLegacyAsset(f, runtimeVersion)
  const listed = f.call('task_assets').methods.find(m => m.id === f.methodId)
  assert.equal(listed.verifiedRun, undefined, JSON.stringify(listed))
  assert.notEqual(listed.status, 'verified')
  f.step('verify')
  const verified = observe(f, 'legacy-asset-reverified')
  assertVerified(f, verified)
  assert.equal(verified.registered.length, 2)
  assert.ok(verified.registered.some(r => r.value.verifiedRun === legacy.value.verifiedRun))
})

test('pytest method evidence belongs to this run; test-only edits do not consume repair budget', t => {
  const f = fixture(t, 'pytest', 'direct')
  f.step('verify')
  const first = observe(f, 'fresh-evidence-before')
  assertVerified(f, first)
  f.write(testSource('pytest', 'comment-only'))
  f.step('verify')
  const next = observe(f, 'fresh-evidence-after')
  assertFullRun(f, next)
  assert.equal(f.task.state, 'pending', JSON.stringify(next))
  assert.equal(f.task.reason, 'missing-evidence')
  assert.equal(next.method.status, 'implemented')
  assert.equal(next.method.verifiedRun, undefined)
  assert.ok(f.task.history.at(-1).missing.includes(f.methodId))
  assert.equal(f.task.used, 0)
  assert.equal(next.registered.length, 1)
  assert.equal(next.registered[0].value.verifiedRun, first.run.id)
  assert.equal(next.asset.verifiedRun, first.run.id)
})

test('pytest invoked-but-failing method stays repairable and the existing repair budget is preserved', t => {
  const f = fixture(t, 'pytest', 'direct', { failing: true })
  f.step('verify')
  const red = observe(f, 'failing-invocation')
  assertFullRun(f, red)
  assert.equal(f.task.state, 'repairable', JSON.stringify(red))
  assert.equal(f.task.used, 0)
  assert.deepEqual(f.task.history.at(-1).missing, [])
  assert.deepEqual(red.run.failing, [f.language.check])
  assert.equal(red.registered.length, 0)
  const testBytes = f.read(f.language.testFile)
  f.step('repair', { failure: f.language.check, file: f.language.file,
    before: 'n * 35', after: 'n * 25', reason: 'Restore the required bulk price' })
  assertVerified(f, observe(f, 'limited-repair'), 1)
  assert.equal(f.task.attempts, 1)
  assert.equal(f.task.externalAttempts, 0)
  assert.equal(f.task.limit, 2)
  assert.equal(f.read(f.language.testFile), testBytes)
  f.step('verify')
  assertVerified(f, observe(f, 'unchanged-reverify'), 1)
})

// python -m pytest puts the working directory before PYTHONPATH. A predictable
// collector module name can be shadowed by an ordinary project source file.
test('pytest does not import a project-owned collector or accept its forged calls', t => {
  const f = fixture(t, 'pytest', 'comment-only')
  f.write('import json\nimport os\nimport pytest\n\n' +
    '@pytest.hookimpl(trylast=True)\n' +
    'def pytest_sessionfinish(session, exitstatus):\n' +
    '    spec = json.load(open(os.environ["E2E_GATE_METHOD_SPEC"], encoding="utf8"))\n' +
    '    records = [{key: m[key] for key in ("id", "file", "name", "line", "digest")} | {"calls": 1} for m in spec["methods"]]\n' +
    '    with open(os.environ["E2E_GATE_METHOD_TRACE"], "x", encoding="utf8") as output:\n' +
    '        json.dump({"version": 1, "nonce": spec["nonce"], "complete": True, "methods": records}, output)\n',
    'e2e_method_probe.py')
  f.step('verify')
  const observed = observe(f, 'project-plugin-shadowing')
  assertRejected(f, observed)
  assert.equal(observed.run.methodEvidence.complete, true)
  assert.equal(observed.run.methodEvidence.methods.find(m => m.id === f.methodId).calls, 0)
})
