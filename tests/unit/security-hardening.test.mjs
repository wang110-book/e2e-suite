import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import http from 'node:http'
import { tmpProject, cleanup } from '../harness/project.mjs'
import * as UPD from '../../e2e-suite/lib/plugin-update.mjs'
import { writeSecret, readSecret, deleteSecret, clearSecretCache, secretBackendLabel } from '../../e2e-suite/lib/secret-store.mjs'
import { configureGateModel, gateModelConfig, invokeStructuredModel } from '../../e2e-suite/lib/gate-model.mjs'
import { suggestRunReview } from '../../e2e-suite/lib/qa-assistant.mjs'
import { appendRun, writeRunningProgress, readRunningProgress, clearRunningProgress } from '../../e2e-suite/lib/project-store.mjs'
import { execFileSync } from 'node:child_process'
import { commitFixture } from '../harness/project.mjs'
import { startHttpServer } from '../../e2e-suite/mcp/http-server.mjs'

const sha = s => crypto.createHash('sha256').update(s).digest('hex')
const entry = s => ({ sha256: sha(s), size: Buffer.byteLength(s) })
const tmpDir = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

function genKeyPair(id) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  return {
    id,
    spkiPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }
}

function makeSignedFetch({ tags, manifestText, sigText, files }) {
  return async url => {
    const ok = text => ({ ok: true, status: 200, text: async () => text })
    const notFound = { ok: false, status: 404, text: async () => '' }
    if (/\/tags\?/.test(url)) return ok(JSON.stringify(tags))
    if (/\/update-manifest\.json$/.test(url)) return manifestText !== undefined ? ok(manifestText) : notFound
    if (/\/update-manifest\.sig$/.test(url)) return sigText !== undefined ? ok(sigText) : notFound
    const f = String(url).match(/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/([^/]+)\/(?:e2e-suite\/)?(.+)$/)
    if (f) {
      const key = f[1] + '/' + decodeURIComponent(f[2])
      if (files[key] !== undefined) return ok(files[key])
    }
    return notFound
  }
}

test('Ed25519 manifest signing supports dual-key rotation, blocks tampering/missing sig, allows forks', async t => {
  const root = tmpDir('e2e-upd-sig-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, '.zcode-plugin'), { recursive: true })
  fs.writeFileSync(path.join(root, '.zcode-plugin/plugin.json'), JSON.stringify({ version: '1.4.0' }))

  const primary = genKeyPair('primary')
  const backup = genKeyPair('backup')
  const publicKeys = [
    { id: primary.id, spkiPem: primary.spkiPem },
    { id: backup.id, spkiPem: backup.spkiPem },
  ]
  const nextPlugin = JSON.stringify({ version: '1.5.0' })
  const manifestObj = {
    schemaVersion: 1,
    root: 'e2e-suite',
    version: '1.5.0',
    tag: 'v1.5.0',
    files: { '.zcode-plugin/plugin.json': entry(nextPlugin), 'lib/ok.mjs': entry('export const ok = true\n') },
  }
  const manifestText = JSON.stringify(manifestObj, null, 2)
  const files = { 'v1.5.0/.zcode-plugin/plugin.json': nextPlugin, 'v1.5.0/lib/ok.mjs': 'export const ok = true\n' }

  // 1. Valid primary signature passes check
  const primarySig = UPD.signManifestBytes(manifestText, primary.privatePem, 'primary')
  const okCheck = await UPD.checkForPluginUpdate({
    pluginRoot: root,
    publicKeys,
    fetchImpl: makeSignedFetch({ tags: [{ name: 'v1.5.0' }], manifestText, sigText: primarySig, files }),
  })
  assert.equal(okCheck.ok, true, JSON.stringify(okCheck))
  assert.equal(okCheck.signatureStatus, 'verified')
  assert.equal(okCheck.signatureKeyId, 'primary')

  // 2. Missing signature on official repo rejected
  const missCheck = await UPD.checkForPluginUpdate({
    pluginRoot: root,
    publicKeys,
    fetchImpl: makeSignedFetch({ tags: [{ name: 'v1.5.0' }], manifestText, sigText: undefined, files }),
  })
  assert.equal(missCheck.ok, false)
  assert.equal(missCheck.reason, 'signature-missing')

  // 3. Tampered manifest (1 trailing space) rejected on both check & apply
  const tamperedFetch = makeSignedFetch({ tags: [{ name: 'v1.5.0' }], manifestText: manifestText + ' ', sigText: primarySig, files })
  const badCheck = await UPD.checkForPluginUpdate({ pluginRoot: root, publicKeys, fetchImpl: tamperedFetch })
  assert.equal(badCheck.ok, false)
  assert.equal(badCheck.reason, 'signature-invalid')
  const badApply = await UPD.applyPluginUpdate({ pluginRoot: root, tag: 'v1.5.0', publicKeys, fetchImpl: tamperedFetch })
  assert.equal(badApply.ok, false)
  assert.equal(badApply.reason, 'signature-invalid')

  // 4. Custom fork without signature allowed
  const forkCheck = await UPD.checkForPluginUpdate({
    pluginRoot: root,
    repo: 'community-fork/e2e-suite',
    publicKeys,
    fetchImpl: makeSignedFetch({ tags: [{ name: 'v1.5.0' }], manifestText, sigText: undefined, files }),
  })
  assert.equal(forkCheck.ok, true)
  assert.equal(forkCheck.signatureStatus, 'skipped-custom-repo')

  // 5. Key rotation: backup key signature verifies and applies update
  const backupSig = UPD.signManifestBytes(manifestText, backup.privatePem, 'backup')
  const backupApply = await UPD.applyPluginUpdate({
    pluginRoot: root,
    tag: 'v1.5.0',
    publicKeys,
    fetchImpl: makeSignedFetch({ tags: [{ name: 'v1.5.0' }], manifestText, sigText: backupSig, files }),
  })
  assert.equal(backupApply.ok, true, JSON.stringify(backupApply))
  assert.equal(backupApply.signatureStatus, 'verified')
  assert.equal(backupApply.signatureKeyId, 'backup')
})

test('secret-store encrypts on Windows DPAPI, migrates legacy plaintext, and caches reads', t => {
  const root = tmpDir('e2e-secret-win-')
  const dataHome = tmpDir('e2e-secret-home-')
  const prevHome = process.env.E2E_SUITE_HOME
  process.env.E2E_SUITE_HOME = dataHome
  t.after(() => {
    if (prevHome === undefined) delete process.env.E2E_SUITE_HOME
    else process.env.E2E_SUITE_HOME = prevHome
    clearSecretCache()
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(dataHome, { recursive: true, force: true })
  })

  const secretFile = path.join(root, 'gate-model.secret.json')
  const apiKey = 'sk-win-中文-$pecial!@#\nline2'
  const written = writeSecret(secretFile, apiKey)
  const rawOnDisk = fs.readFileSync(secretFile, 'utf8')
  if (process.platform === 'win32') {
    assert.equal(written.backend, 'win-dpapi')
    assert.ok(!rawOnDisk.includes('sk-win-'), 'ciphertext file must not contain plaintext API key')
    assert.ok(JSON.parse(rawOnDisk).ciphertext)
  }
  const read1 = readSecret(secretFile)
  assert.equal(read1.apiKey, apiKey)
  assert.equal(read1.backend, written.backend)

  // Legacy plaintext migration + cache hit check
  const legacyFile = path.join(root, 'legacy.secret.json')
  fs.writeFileSync(legacyFile, JSON.stringify({ apiKey: 'sk-legacy-123456', updatedAt: '2026-01-01T00:00:00Z' }))
  const migrated = readSecret(legacyFile)
  assert.equal(migrated.apiKey, 'sk-legacy-123456')
  if (process.platform === 'win32') {
    assert.equal(migrated.backend, 'win-dpapi')
    assert.ok(!fs.readFileSync(legacyFile, 'utf8').includes('sk-legacy-123456'))
  }

  // gate-model integration exposes backend & label
  const proj = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  t.after(() => cleanup(proj))
  configureGateModel(proj, {
    scope: 'project', enabled: false, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://api.example.com/v1', model: 'm1', apiKey: 'sk-proj-secret-9999',
  })
  const cfg = gateModelConfig(proj)
  assert.equal(cfg.hasApiKey, true)
  assert.equal(cfg.secretBackend, written.backend)
  assert.equal(cfg.secretBackendLabel, secretBackendLabel(written.backend))
  assert.equal(cfg.secrets.project.backend, written.backend)
})

test('secret-store macOS Keychain & Linux Secret Service pass secrets via stdin and fall back safely', t => {
  const root = tmpDir('e2e-secret-xplat-')
  t.after(() => {
    clearSecretCache()
    fs.rmSync(root, { recursive: true, force: true })
  })

  // Simulated macOS Keychain
  const macStore = new Map()
  const macCalls = []
  const macExec = (cmd, args, opts) => {
    macCalls.push({ cmd, args, hasInput: Boolean(opts?.input) })
    if (args[0] === '-i') {
      assert.ok(!args.join(' ').includes('sk-mac-topsecret'), 'secret must never be passed via argv')
      const m = /add-generic-password\s+-U\s+-a\s+(\S+)\s+-s\s+\S+\s+-w\s+(\S+)/.exec(opts.input)
      assert.ok(m)
      macStore.set(m[1], m[2])
      return { status: 0, stdout: '' }
    }
    if (args[0] === 'find-generic-password') {
      const val = macStore.get(args[2])
      return val ? { status: 0, stdout: val + '\n' } : { status: 1, stdout: '' }
    }
    if (args[0] === 'delete-generic-password') {
      macStore.delete(args[2])
      return { status: 0, stdout: '' }
    }
    return { status: 1, stdout: '' }
  }
  const macFile = path.join(root, 'mac.secret.json')
  const mw = writeSecret(macFile, 'sk-mac-topsecret', { platform: 'darwin', exec: macExec, env: {} })
  assert.equal(mw.backend, 'macos-keychain')
  assert.ok(!fs.readFileSync(macFile, 'utf8').includes('sk-mac-topsecret'))
  const callsBeforeCache = macCalls.length
  assert.equal(readSecret(macFile, { platform: 'darwin', exec: macExec, env: {} }).apiKey, 'sk-mac-topsecret')
  assert.equal(macCalls.length, callsBeforeCache, 'second read with unchanged metadata must hit memory cache')
  deleteSecret(macFile, { platform: 'darwin', exec: macExec, env: {} })
  assert.equal(macStore.size, 0)

  // Simulated Linux Secret Service with DBUS_SESSION_BUS_ADDRESS
  const linuxStore = new Map()
  const linuxExec = (cmd, args, opts) => {
    assert.equal(cmd, 'secret-tool')
    if (args[0] === 'store') {
      assert.ok(!args.join(' ').includes('sk-linux-secret'))
      const acct = args[args.indexOf('account') + 1]
      linuxStore.set(acct, opts.input)
      return { status: 0, stdout: '' }
    }
    if (args[0] === 'lookup') {
      const acct = args[args.indexOf('account') + 1]
      return { status: 0, stdout: linuxStore.get(acct) || '' }
    }
    return { status: 0, stdout: '' }
  }
  const linuxFile = path.join(root, 'linux.secret.json')
  const lw = writeSecret(linuxFile, 'sk-linux-secret', {
    platform: 'linux',
    exec: linuxExec,
    env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' },
  })
  assert.equal(lw.backend, 'linux-secret-service')
  assert.ok(!fs.readFileSync(linuxFile, 'utf8').includes('sk-linux-secret'))
  assert.equal(readSecret(linuxFile, { platform: 'linux', exec: linuxExec, env: { DBUS_SESSION_BUS_ADDRESS: 'x' } }).apiKey, 'sk-linux-secret')

  // Headless Linux without DBUS falls back to file-0600
  const headlessFile = path.join(root, 'headless.secret.json')
  const hw = writeSecret(headlessFile, 'sk-headless', { platform: 'linux', exec: linuxExec, env: {} })
  assert.equal(hw.backend, 'file-0600')
  assert.equal(readSecret(headlessFile, { platform: 'linux', exec: linuxExec, env: {} }).apiKey, 'sk-headless')
})

test('HTTP MCP enforces token on non-loopback host and applies rate limiting', async t => {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  t.after(() => cleanup(root))

  await assert.rejects(
    () => startHttpServer({ host: '0.0.0.0', port: 0, roots: [root], token: '' }),
    /token/i,
  )

  const srv = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    roots: [root],
    token: 'rl-token',
    rateLimitMax: 3,
    rateLimitWindowMs: 60_000,
  })
  t.after(() => srv.close())

  for (let i = 0; i < 3; i++) {
    const r = await fetch(srv.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer rl-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'ping' }),
    })
    assert.equal(r.status, 200)
  }
  const blocked = await fetch(srv.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer rl-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
  })
  assert.equal(blocked.status, 429)
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1)
})

test('project.html declares strict CSP meta and hooks include expectation-conflict', () => {
  const html = fs.readFileSync(path.resolve('e2e-suite/mcp/project.html'), 'utf8')
  const m = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i)
  assert.ok(m, 'project.html must declare CSP meta')
  assert.match(m[1], /default-src 'none'/)
  assert.match(m[1], /connect-src 'none'/)
  assert.doesNotMatch(m[1], /frame-ancestors/i)

  const ag = fs.readFileSync(path.resolve('e2e-suite/hooks/antigravity.mjs'), 'utf8')
  const zc = fs.readFileSync(path.resolve('e2e-suite/hooks/gate-hook.mjs'), 'utf8')
  assert.match(ag, /'expectation-conflict'/)
  assert.match(zc, /'expectation-conflict'/)

  const core = fs.readFileSync(path.resolve('e2e-suite/lib/gate-core.mjs'), 'utf8')
  assert.match(core, /buildHumanDecisionPrompt\('expectation-conflict'/)
  assert.match(core, /buildHumanDecisionPrompt\('coverage-reduced'/)
})

test('OFFICIAL_PUBLIC_KEYS enrolls dual Ed25519 slots and enforces signature by default', async t => {
  assert.equal(UPD.OFFICIAL_PUBLIC_KEYS.length, 2)
  assert.deepEqual(UPD.OFFICIAL_PUBLIC_KEYS.map(k => k.id), ['primary', 'backup'])
  assert.notEqual(UPD.OFFICIAL_PUBLIC_KEYS[0].spkiPem, UPD.OFFICIAL_PUBLIC_KEYS[1].spkiPem)
  for (const key of UPD.OFFICIAL_PUBLIC_KEYS) {
    const pub = crypto.createPublicKey(key.spkiPem)
    assert.equal(pub.asymmetricKeyType, 'ed25519')
  }

  const root = tmpDir('e2e-upd-default-sig-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, '.zcode-plugin'), { recursive: true })
  fs.writeFileSync(path.join(root, '.zcode-plugin/plugin.json'), JSON.stringify({ version: '1.4.0' }))
  const manifestText = JSON.stringify({
    schemaVersion: 1,
    root: 'e2e-suite',
    version: '1.5.0',
    tag: 'v1.5.0',
    files: { 'lib/ok.mjs': entry('export const ok = true\n') },
  })
  const check = await UPD.checkForPluginUpdate({
    pluginRoot: root,
    fetchImpl: makeSignedFetch({ tags: [{ name: 'v1.5.0' }], manifestText, sigText: undefined, files: {} }),
  })
  assert.equal(check.ok, false)
  assert.equal(check.reason, 'signature-missing')
})

test('gate-model timeout defaults to 15m, allows up to 60m, and reports request-timeout', async t => {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  t.after(() => cleanup(root))

  assert.equal(gateModelConfig(root).timeoutMs, 900000)
  assert.equal(configureGateModel(root, { timeoutMs: 1800000 }).timeoutMs, 1800000)
  assert.equal(configureGateModel(root, { timeoutMs: 3600000 }).timeoutMs, 3600000)
  assert.throws(() => configureGateModel(root, { timeoutMs: 500 }))
  assert.throws(() => configureGateModel(root, { timeoutMs: 3600001 }))

  configureGateModel(root, {
    enabled: true, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://example.invalid/v1', model: 'm1', apiKey: 'sk-timeout-test', timeoutMs: 12000,
  })
  const res = await invokeStructuredModel(root, {
    prompt: 'hello',
    schemaSpec: { fields: { verdict: { type: 'string', required: true } } },
    fetchImpl: async () => {
      const err = new Error('The operation was aborted due to timeout')
      err.name = 'TimeoutError'
      throw err
    },
  })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'request-timeout')
  assert.equal(res.timeoutSec, 12)
})

test('suggestRunReview reviews prepare baseline runs via anchored commit diff', async t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'calc.mjs': 'export const f = x => x\n',
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  fs.writeFileSync(path.join(root, 'calc.mjs'), 'export const f = x => x + 1\n')
  execFileSync('git', ['add', 'calc.mjs'], { cwd: root, windowsHide: true })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'update calc'], { cwd: root, windowsHide: true })
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim()

  configureGateModel(root, {
    enabled: true, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://example.invalid/v1', model: 'm1', apiKey: 'sk-prepare-test',
  })
  const prepRun = appendRun(root, null, {
    decision: 'pass', reason: 'green', testResult: 'passed',
    scope: 'full', trigger: 'prepare', durationMs: 1000, module: '.', runner: 'node-test',
    commit: head, changedFiles: [],
  })
  const prompts = []
  const res = await suggestRunReview(root, prepRun.id, {
    fetchImpl: async (_, init) => {
      prompts.push(JSON.parse(init.body).messages.at(-1).content)
      return { ok: true, status: 200, body: null, text: async () => JSON.stringify({ choices: [{ message: { content: '{"verdict":"confirmed","note":"已核对基线提交改动"}' } }] }) }
    },
  })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.source, 'model')
  assert.deepEqual(res.evidenceUsed, ['commit-diff'])
  assert.match(prompts[0], /\+export const f = x => x \+ 1/)
})

test('project.html eliminates user-visible ms units and labels timeout in seconds', () => {
  const html = fs.readFileSync(path.resolve('e2e-suite/mcp/project.html'), 'utf8')
  const visibleMsLines = html.split('\n')
    .filter(l => /['"`]\s*ms\b|\+\s*['"`]\s*ms\b|毫秒|（ms）/.test(l) && !/animation-duration|transition-duration/.test(l))
  assert.deepEqual(visibleMsLines, [], `found unexpected visible ms strings:\n${visibleMsLines.join('\n')}`)
  assert.match(html, /单次超时（秒，默认 900）/)
  assert.match(html, /request-timeout/)
  assert.match(html, /function isRuleDeterminedRun\(run\)/)
  assert.match(html, /verdictShortLabel\(r\.review\.verdict, r\)/)
  assert.doesNotMatch(html, /verdicts\[r\.review\.verdict\]/)
  assert.match(html, /pill\('门禁已判'\)/)
  assert.doesNotMatch(html, /无需复核|规则已定性/)
  assert.match(html, /pill\('待复核', 'warn'\)/)
  assert.match(html, /record-dur/)
  assert.match(html, /record-note/)
  assert.match(html, /pre\s*\{[\s\S]*?max-height:\s*260px[\s\S]*?white-space:\s*pre-wrap[\s\S]*?overflow:\s*auto/)
  assert.doesNotMatch(html, /无需人工复核或调用分析模型/)
  assert.match(html, /if \(lp && lp\.total > 0\)/)
  assert.match(html, /value\.background\?\.active\) \{ startLiveProgressPolling\(\) \}/)
  assert.doesNotMatch(html, /historyWindowUntil|args\.until\s*=\s*lastAt/)
  assert.match(html, /historyOffsetStack/)
})

test('readRunningProgress reports 0% determinate progress when expectedTotal is known', t => {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  t.after(() => {
    clearRunningProgress(root)
    cleanup(root)
  })
  writeRunningProgress(root, {
    active: true,
    startedAt: new Date().toISOString(),
    runner: 'node-test',
    scope: 'full',
    expectedTotal: 120,
    cancellable: false,
  })
  const p = readRunningProgress(root)
  assert.equal(p.active, true)
  assert.equal(p.total, 120)
  assert.equal(p.completed, 0)
  assert.equal(p.percent, 0)
})

test('HTTP MCP unauthenticated loopback server blocks non-loopback Host header (DNS rebinding)', async t => {
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  const srv = await startHttpServer({ host: '127.0.0.1', port: 0, roots: [root] })
  t.after(async () => {
    await srv.close()
    cleanup(root)
  })
  const reqWithHost = hostHeader => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: srv.port,
      path: '/mcp',
      method: 'POST',
      headers: {
        Host: hostHeader,
        'Content-Type': 'application/json',
      },
    }, res => {
      let body = ''
      res.on('data', c => { body += c })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', reject)
    req.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }))
    req.end()
  })

  const evil = await reqWithHost('evil.example:8787')
  assert.equal(evil.status, 403)
  assert.match(evil.body, /Host not allowed/)

  const okIp = await reqWithHost(`127.0.0.1:${srv.port}`)
  assert.notEqual(okIp.status, 403)
  const okLocal = await reqWithHost(`localhost:${srv.port}`)
  assert.notEqual(okLocal.status, 403)
})
