import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tmpProject, cleanup } from '../harness/project.mjs'
import { writeSecret, readSecret, readSecretMeta, clearSecretCache, maskKeyPreview, secretBackendLabel } from '../../e2e-suite/lib/secret-store.mjs'
import { configureGateModel, gateModelConfig } from '../../e2e-suite/lib/gate-model.mjs'

const tmpDir = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

test('readSecretMeta returns masked metadata with zero OS subprocess spawns', t => {
  const dir = tmpDir('e2e-meta-')
  const prevHome = process.env.E2E_SUITE_HOME
  process.env.E2E_SUITE_HOME = path.join(dir, 'home')
  t.after(() => {
    if (prevHome === undefined) delete process.env.E2E_SUITE_HOME
    else process.env.E2E_SUITE_HOME = prevHome
    clearSecretCache()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  let execCount = 0
  const fakeExec = (cmd, args, opts) => {
    execCount++
    if (args[0] === '-i') return { status: 0, stdout: '' }
    if (args[0] === 'find-generic-password') {
      return { status: 0, stdout: Buffer.from('sk-meta-1234567890').toString('base64') + '\n' }
    }
    return { status: 0, stdout: '' }
  }
  const secretFile = path.join(dir, 'gate-model.secret.json')
  writeSecret(secretFile, 'sk-meta-1234567890', { platform: 'darwin', exec: fakeExec, env: {} })
  assert.equal(execCount, 1)

  const meta = readSecretMeta(secretFile, { platform: 'darwin', exec: fakeExec, env: {} })
  assert.equal(execCount, 1, 'readSecretMeta must NOT spawn OS credential helper when preview exists')
  assert.equal(meta.hasApiKey, true)
  assert.equal(meta.apiKeyPreview, maskKeyPreview('sk-meta-1234567890'))
  assert.equal(meta.backend, 'macos-keychain')

  // gateModelConfig must preserve exact masked preview and backend metadata without exposing raw key
  const root = tmpProject({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) })
  t.after(() => cleanup(root))
  configureGateModel(root, {
    scope: 'project', enabled: false, provider: 'openai-compatible', authMode: 'api-key',
    baseUrl: 'https://api.example.com/v1', model: 'm1', apiKey: 'sk-proj-abcdefghij',
  })
  const cfg = gateModelConfig(root)
  assert.equal(cfg.hasApiKey, true)
  assert.equal(cfg.apiKeyPreview, 'sk-***ghij')
  assert.equal(cfg.secrets.project.hasApiKey, true)
  assert.ok(!JSON.stringify(cfg).includes('sk-proj-abcdefghij'))
  assert.equal(readSecret(secretFile, { platform: 'darwin', exec: fakeExec, env: {} }).apiKey, 'sk-meta-1234567890')
})

test('gate-model exposes secret backend and label matching secret-store', t => {
  const root = tmpDir('e2e-secret-gm-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const written = writeSecret(path.join(root, 'gm.secret.json'), 'sk-gm-test-1234')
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
