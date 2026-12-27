import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import {
  parsePorcelainV2,
  getGitStatusSync,
  getGitStatusAsync,
  invalidateGitStatusCache,
  getGitStatusCacheStats,
  resetGitStatusCacheStats,
} from '../../e2e-suite/lib/git-status-cache.mjs'
import { headRevision, markEdit, status } from '../../e2e-suite/lib/gate-core.mjs'
import { inventory, clearAssetCache } from '../../e2e-suite/lib/task-assets.mjs'
import { writeSecret, readSecret, clearSecretCache } from '../../e2e-suite/lib/secret-store.mjs'

const tmpDir = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

test('parsePorcelainV2 handles unborn, detached, spaces, unicode, unmerged, and subdir prefix', t => {
  const unborn = parsePorcelainV2('# branch.oid (initial)\0# branch.head main\0? new file.mjs\0')
  assert.equal(unborn.head, null)
  assert.equal(unborn.unparsed, false)
  assert.equal(unborn.clean, false)
  assert.deepEqual(unborn.entries, [{ xy: '??', repoPath: 'new file.mjs', v1Row: '?? new file.mjs' }])

  const oid = 'a'.repeat(40)
  const raw = [
    `# branch.oid ${oid}`,
    '# branch.head (detached)',
    '1 .M N... 100644 100644 100644 1111111 1111111 src/中文 空格.mjs',
    '1 A. N... 000000 100644 100644 0000000 2222222 src/added.mjs',
    '1 .D N... 100644 100644 000000 3333333 3333333 src/deleted.mjs',
    'u UU N... 100644 100644 100644 100644 4444444 5555555 6666666 src/conflict.mjs',
    '2 R. N... 100644 100644 100644 7777777 8888888 R100 src/renamed.mjs',
    'src/old.mjs',
    '? src/untracked.mjs',
    '',
  ].join('\0')
  const parsed = parsePorcelainV2(raw)
  assert.equal(parsed.head, oid)
  assert.equal(parsed.unparsed, false)
  assert.deepEqual(parsed.entries, [
    { xy: ' M', repoPath: 'src/中文 空格.mjs', v1Row: ' M src/中文 空格.mjs' },
    { xy: 'A ', repoPath: 'src/added.mjs', v1Row: 'A  src/added.mjs' },
    { xy: ' D', repoPath: 'src/deleted.mjs', v1Row: ' D src/deleted.mjs' },
    { xy: 'UU', repoPath: 'src/conflict.mjs', v1Row: 'UU src/conflict.mjs' },
    { xy: 'R ', repoPath: 'src/renamed.mjs', v1Row: 'R  src/renamed.mjs' },
    { xy: '??', repoPath: 'src/untracked.mjs', v1Row: '?? src/untracked.mjs' },
  ])

  const root = tmpProject({
    'sub/a.mjs': 'export const a = 1\n',
    'sub/中文 文件.mjs': 'export const b = 2\n',
  })
  t.after(() => { invalidateGitStatusCache(); cleanup(root) })
  commitFixture(root)
  fs.writeFileSync(path.join(root, 'sub', 'a.mjs'), 'export const a = 2\n')
  const snap = getGitStatusSync(path.join(root, 'sub'), { fresh: true, needPrefix: true })
  assert.equal(snap.ok, true)
  assert.equal(snap.isRepo, true)
  assert.equal(snap.prefix, 'sub/')
  assert.equal(snap.entries.length, 1)
  assert.equal(snap.entries[0].relPath, 'a.mjs')
  assert.equal(snap.entries[0].exactPrefixMatch, true)
})

test('git status cache hits within TTL, invalidates immediately on commit/fingerprint change, and respects fresh', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const x = 1\n',
  })
  t.after(() => { invalidateGitStatusCache(); cleanup(root) })
  const head1 = commitFixture(root)
  invalidateGitStatusCache()
  resetGitStatusCacheStats()

  const s1 = getGitStatusSync(root, { ttlMs: 10000 })
  assert.equal(s1.ok, true)
  assert.equal(s1.clean, true)
  assert.equal(s1.head, head1)
  assert.equal(getGitStatusCacheStats().misses, 1)

  const s2 = getGitStatusSync(root, { ttlMs: 10000 })
  assert.equal(s2.clean, true)
  assert.equal(getGitStatusCacheStats().hits, 1)

  const sFresh = getGitStatusSync(root, { fresh: true })
  assert.equal(sFresh.clean, true)
  assert.equal(getGitStatusCacheStats().misses, 2)

  // Modify file + markEdit -> cache invalidated immediately
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const x = 2\n')
  markEdit(root, 'a.mjs')
  assert.deepEqual(status(root).dirty, ['a.mjs'])

  const sDirty = getGitStatusSync(root)
  assert.equal(sDirty.clean, false)
  assert.equal(sDirty.entries.length, 1)

  // Commit immediately within TTL -> .git fingerprint changes so next call observes clean worktree and prunes marker
  const head2 = commitFixture(root)
  assert.notEqual(head2, head1)
  const afterCommit = getGitStatusSync(root, { ttlMs: 10000 })
  assert.equal(afterCommit.clean, true)
  assert.equal(afterCommit.head, head2)
  assert.ok(getGitStatusCacheStats().fingerprintMisses >= 1)
  assert.deepEqual(status(root).dirty, [])
})

test('getGitStatusAsync coalesces concurrent calls and isolates invalidated inflight queries', async t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'a.mjs': 'export const x = 1\n',
  })
  t.after(() => { invalidateGitStatusCache(); cleanup(root) })
  const head = commitFixture(root)
  invalidateGitStatusCache()
  resetGitStatusCacheStats()

  const results = await Promise.all(Array.from({ length: 6 }, () => getGitStatusAsync(root)))
  for (const r of results) {
    assert.equal(r.ok, true)
    assert.equal(r.clean, true)
    assert.equal(r.head, head)
  }
  const st1 = getGitStatusCacheStats()
  assert.equal(st1.misses, 1)
  assert.equal(st1.coalesced, 5)

  // Invalidate while an async query is inflight: second query must NOT coalesce with stale inflight,
  // and stale inflight must NOT populate cache after invalidation.
  invalidateGitStatusCache(root)
  resetGitStatusCacheStats()
  const pOld = getGitStatusAsync(root)
  fs.writeFileSync(path.join(root, 'new.mjs'), 'export const n = 1\n')
  invalidateGitStatusCache(root)
  const pNew = getGitStatusAsync(root)
  const [, rNew] = await Promise.all([pOld, pNew])
  assert.equal(rNew.clean, false)
  assert.equal(rNew.entries.length, 1)
  const st2 = getGitStatusCacheStats()
  assert.equal(st2.misses, 2)
  assert.equal(st2.coalesced, 0)

  const cached = getGitStatusSync(root)
  assert.equal(cached.clean, false)
  assert.equal(cached.entries.length, 1)
})

test('headRevision fast path matches git rev-parse HEAD across branch, detached HEAD, and unborn repo', t => {
  const unborn = tmpDir('e2e-unborn-')
  const repo = tmpProject({ 'a.mjs': 'export const a = 1\n' })
  t.after(() => {
    invalidateGitStatusCache()
    cleanup(repo)
    fs.rmSync(unborn, { recursive: true, force: true })
  })

  execFileSync('git', ['init'], { cwd: unborn, windowsHide: true })
  assert.equal(headRevision(unborn), null)

  commitFixture(repo)
  const expected = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim()
  resetGitStatusCacheStats()
  assert.equal(headRevision(repo), expected)
  assert.ok(getGitStatusCacheStats().fastHeads >= 1)

  execFileSync('git', ['checkout', '--detach', expected], { cwd: repo, windowsHide: true })
  assert.equal(headRevision(repo), expected)
  assert.ok(getGitStatusCacheStats().fastHeads >= 2)
})

test('macKeychainWrite falls back to file-0600 when security exits 0 with non-empty stderr', t => {
  const dir = tmpDir('e2e-mac-stderr-')
  t.after(() => {
    clearSecretCache()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const secretFile = path.join(dir, 'mac.secret.json')
  const failingExec = () => ({ status: 0, stdout: '', stderr: 'security: SecKeychainItemCreateFromContent: User interaction is not allowed.\n' })
  const written = writeSecret(secretFile, 'sk-headless-mac-test', { platform: 'darwin', exec: failingExec, env: {} })
  assert.equal(written.backend, 'file-0600')
  const read = readSecret(secretFile, { platform: 'darwin', exec: failingExec, env: {} })
  assert.equal(read.apiKey, 'sk-headless-mac-test')
  assert.equal(read.backend, 'file-0600')
})

test('inventory reuses cached tracked ls-files with valid git-status-cache and still throws on deleted file', t => {
  const root = tmpProject({
    'a.mjs': 'export const a = 1\n',
    'tests/a.test.mjs': "import test from 'node:test'; import { a } from '../a.mjs'; test('a', () => a)\n",
  })
  t.after(() => {
    clearAssetCache()
    invalidateGitStatusCache()
    cleanup(root)
  })
  commitFixture(root)
  clearAssetCache()
  invalidateGitStatusCache()

  const snap1 = getGitStatusSync(root, { needPrefix: true })
  assert.equal(snap1.ok, true)
  const inv1 = inventory(root, new Map(), snap1)
  assert.ok(Object.hasOwn(inv1.hashes, 'a.mjs'))
  assert.ok(Object.hasOwn(inv1.hashes, 'tests/a.test.mjs'))

  // Write a new untracked file WITHOUT invalidating git-status-cache ->
  // standalone inventory() MUST immediately observe it (no stale TTL cache).
  fs.writeFileSync(path.join(root, 'b.mjs'), 'export const b = 2\n')
  const invLive = inventory(root, new Map())
  assert.ok(Object.hasOwn(invLive.hashes, 'b.mjs'))

  // Refresh git-status-cache and pass snap2 explicitly -> inventory includes b.mjs
  const snap2 = getGitStatusSync(root, { fresh: true, needPrefix: true })
  assert.equal(snap2.ok, true)
  const inv2 = inventory(root, new Map(), snap2)
  assert.ok(Object.hasOwn(inv2.hashes, 'b.mjs'))

  // Delete a tracked file -> both standalone and explicit-snap inventory must still throw
  fs.unlinkSync(path.join(root, 'a.mjs'))
  const snap3 = getGitStatusSync(root, { fresh: true, needPrefix: true })
  assert.throws(() => inventory(root, new Map()))
  assert.throws(() => inventory(root, new Map(), snap3))
})

test('antigravity.mjs lazy fast-path handles non-write PostToolUse and non-idle Stop cleanly', () => {
  const hookPath = fileURLToPath(new URL('../../e2e-suite/hooks/antigravity.mjs', import.meta.url))
  const r1 = spawnSync(process.execPath, [hookPath], {
    encoding: 'utf8',
    windowsHide: true,
    input: JSON.stringify({ hookEventName: 'PostToolUse', toolCall: { name: 'read_file' }, workspacePaths: [process.cwd()] }),
  })
  assert.equal(r1.status, 0, r1.stderr)
  assert.deepEqual(JSON.parse(r1.stdout), {})

  const r2 = spawnSync(process.execPath, [hookPath], {
    encoding: 'utf8',
    windowsHide: true,
    input: JSON.stringify({ hookEventName: 'Stop', fullyIdle: false, terminationReason: 'NO_TOOL_CALL', workspacePaths: [process.cwd()] }),
  })
  assert.equal(r2.status, 0, r2.stderr)
  assert.deepEqual(JSON.parse(r2.stdout), { decision: 'stop' })
})
