import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, negativeCases, positiveCases, testSource, observe,
  seedLegacyAsset, assertFullRun, assertRejected, assertVerified } from '../harness/method-evidence.mjs'

for (const scenario of negativeCases) {
  test(`Node planned method rejects ${scenario} after a full successful task run`, t => {
    const f = fixture(t, 'node-test', scenario)
    f.step('verify')
    assertRejected(f, observe(f))
  })
}

for (const scenario of positiveCases) {
  test(`Node planned method accepts exact-source ${scenario} calls and registers the asset`, t => {
    const f = fixture(t, 'node-test', scenario)
    f.step('verify')
    const observed = observe(f)
    assertVerified(f, observed)
    assert.equal(observed.registered.length, 1)
  })
}

test('Node definition identity uses UTF-16 source offsets with CRLF and supplementary Unicode', t => {
  const f = fixture(t, 'node-test', 'direct')
  f.write(('// 🧪 supplementary character before the declaration\n' + f.read(f.language.file))
    .replaceAll('\n', '\r\n'), f.language.file)
  f.step('verify')
  assertVerified(f, observe(f, 'crlf-unicode-offset'))
})

for (const runtimeVersion of [undefined, 1]) test(`Node ignores legacy ${runtimeVersion ? 'v1 runtime' : 'static-only'} assets until fresh verification`, t => {
  const f = fixture(t, 'node-test', 'direct')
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

test('Node method evidence belongs to this run; test-only edits do not consume repair budget', t => {
  const f = fixture(t, 'node-test', 'direct')
  f.step('verify')
  const first = observe(f, 'fresh-evidence-before')
  assertVerified(f, first)
  f.write(testSource('node-test', 'comment-only'))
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

test('Node invoked-but-failing method stays repairable and the existing repair budget is preserved', t => {
  const f = fixture(t, 'node-test', 'direct', { failing: true })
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
