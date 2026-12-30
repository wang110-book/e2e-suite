import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { cleanup } from '../harness/project.mjs'
import { detectPluginLayout, checkForPluginUpdate, applyPluginUpdate } from '../../e2e-suite/lib/plugin-update.mjs'

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')

test('P0-02: applyPluginUpdate refuses unknown/source layouts without deleting files and keeps locally modified removed files', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-p0-02-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const target = path.join(dir, 'lib', 'gate-core.mjs')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, '// keep me\n')
  fs.writeFileSync(path.join(dir, '.e2e-suite-installed-manifest.json'), JSON.stringify({
    schemaVersion: 1, version: '1.4.8', layout: 'unknown',
    files: { 'lib/gate-core.mjs': { sha256: sha256(Buffer.from('// keep me\n')), size: 11 } },
  }))
  const res = await applyPluginUpdate({ pluginRoot: dir, tag: 'v1.5.0', fetchImpl: async () => { throw Error('should not fetch') } })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'source-repo')
  assert.equal(fs.existsSync(target), true, '异常布局下绝不得删除托管文件')

  // 旧托管文件若被本地修改，应保留到 keptLocal 而非删除
  const inst = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-upd-inst-'))
  t.after(() => fs.rmSync(inst, { recursive: true, force: true }))
  fs.mkdirSync(path.join(inst, '.zcode-plugin'), { recursive: true })
  fs.writeFileSync(path.join(inst, '.zcode-plugin/plugin.json'), JSON.stringify({ name: 'e2e-suite', version: '1.4.8' }) + '\n')
  fs.mkdirSync(path.join(inst, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(inst, 'lib', 'old.mjs'), '// locally modified\n')
  fs.writeFileSync(path.join(inst, '.e2e-suite-installed-manifest.json'), JSON.stringify({
    schemaVersion: 1, version: '1.4.8', layout: 'zcode',
    files: { 'lib/old.mjs': { sha256: sha256(Buffer.from('// original\n')), size: 12 } },
  }))
  const nextJson = JSON.stringify({ name: 'e2e-suite', version: '1.4.9' }) + '\n'
  const fetchImpl = async url => {
    if (/\/tags\?/.test(url)) return { ok: true, status: 200, text: async () => JSON.stringify([{ name: 'v1.4.9' }]) }
    if (url.endsWith('/update-manifest.json')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ schemaVersion: 1, root: 'e2e-suite', version: '1.4.9', tag: 'v1.4.9', files: { '.zcode-plugin/plugin.json': { sha256: sha256(Buffer.from(nextJson)), size: Buffer.byteLength(nextJson) } } }) }
    }
    return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(nextJson) }
  }
  const chk = await checkForPluginUpdate({ pluginRoot: inst, fetchImpl })
  assert.equal(chk.diff.deleted.length, 0)
  assert.equal(chk.diff.keptLocal.length, 1)
  assert.equal(chk.diff.keptLocal[0].path, 'lib/old.mjs')
})

test('P1-06/07/08: stable name preservation, case rename safety, codex layout stability, and planHash staleness', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-track-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const agDir = path.join(base, 'ag-inst')
  fs.mkdirSync(agDir, { recursive: true })
  fs.writeFileSync(path.join(agDir, 'plugin.json'), JSON.stringify({ name: 'e2e-suite-custom', version: '1.4.8' }) + '\n')

  // stable applyPluginUpdate 保留本地 plugin.json.name
  const agSrcBuf = Buffer.from(JSON.stringify({ name: 'e2e-suite', version: '1.4.9' }, null, 2) + '\n')
  const fetchImpl = async url => {
    if (/\/tags\?/.test(url)) return { ok: true, status: 200, text: async () => JSON.stringify([{ name: 'v1.4.9' }]) }
    if (url.endsWith('/update-manifest.json')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ schemaVersion: 1, root: 'e2e-suite', version: '1.4.9', tag: 'v1.4.9', files: { '.antigravity-plugin/plugin.json': { sha256: sha256(agSrcBuf), size: agSrcBuf.length } } }) }
    }
    return { ok: true, status: 200, arrayBuffer: async () => agSrcBuf }
  }
  const apStable = await applyPluginUpdate({ pluginRoot: agDir, tag: 'v1.4.9', fetchImpl })
  assert.equal(apStable.ok, true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(agDir, 'plugin.json'), 'utf8')).name, 'e2e-suite-custom')

  // 大小写重命名先删后写，不会误删新文件
  const caseInst = path.join(base, 'case-inst')
  fs.mkdirSync(path.join(caseInst, 'lib'), { recursive: true })
  const oldBuf = Buffer.from('export const v = 2\n')
  fs.writeFileSync(path.join(caseInst, 'plugin.json'), JSON.stringify({ name: 'e2e-suite', version: '1.4.8' }) + '\n')
  fs.writeFileSync(path.join(caseInst, 'lib/Foo.mjs'), oldBuf)
  fs.writeFileSync(path.join(caseInst, '.e2e-suite-installed-manifest.json'), JSON.stringify({
    schemaVersion: 1, version: '1.4.8', layout: 'antigravity',
    files: { 'lib/Foo.mjs': { sha256: sha256(oldBuf), size: oldBuf.length } },
  }))
  const caseFetch = async url => {
    if (url.endsWith('/update-manifest.json')) {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          schemaVersion: 1, root: 'e2e-suite', version: '1.4.9', tag: 'v1.4.9',
          files: {
            '.antigravity-plugin/plugin.json': { sha256: sha256(agSrcBuf), size: agSrcBuf.length },
            'lib/foo.mjs': { sha256: sha256(oldBuf), size: oldBuf.length },
          },
        }),
      }
    }
    if (url.endsWith('lib/foo.mjs')) return { ok: true, status: 200, arrayBuffer: async () => oldBuf }
    return { ok: true, status: 200, arrayBuffer: async () => agSrcBuf }
  }
  const apCase = await applyPluginUpdate({ pluginRoot: caseInst, tag: 'v1.4.9', fetchImpl: caseFetch })
  assert.equal(apCase.ok, true, JSON.stringify(apCase))
  assert.equal(fs.existsSync(path.join(caseInst, 'lib/foo.mjs')), true)
  const listing = fs.readdirSync(path.join(caseInst, 'lib'))
  assert.equal(listing.includes('foo.mjs'), true)

  // Codex 布局不被非 Codex 清单污染且不翻转，且 expectedPlanHash 拒绝过期计划
  const codexInst = path.join(base, 'codex-inst')
  fs.mkdirSync(path.join(codexInst, '.codex-plugin'), { recursive: true })
  fs.writeFileSync(path.join(codexInst, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'e2e-suite', version: '1.4.8' }) + '\n')
  const cxBuf = Buffer.from(JSON.stringify({ name: 'e2e-suite', version: '1.4.9' }, null, 2) + '\n')
  const cxFetch = async url => {
    if (url.endsWith('/update-manifest.json')) {
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          schemaVersion: 1, root: 'e2e-suite', version: '1.4.9', tag: 'v1.4.9',
          files: {
            '.zcode-plugin/plugin.json': { sha256: sha256(cxBuf), size: cxBuf.length },
            '.codex-plugin/plugin.json': { sha256: sha256(cxBuf), size: cxBuf.length },
          },
        }),
      }
    }
    return { ok: true, status: 200, arrayBuffer: async () => cxBuf }
  }
  const staleRes = await applyPluginUpdate({ pluginRoot: codexInst, tag: 'v1.4.9', fetchImpl: cxFetch, expectedPlanHash: '0'.repeat(64) })
  assert.equal(staleRes.ok, false)
  assert.equal(staleRes.reason, 'plan-stale')
  const apCodex = await applyPluginUpdate({ pluginRoot: codexInst, tag: 'v1.4.9', fetchImpl: cxFetch })
  assert.equal(apCodex.ok, true)
  assert.equal(fs.existsSync(path.join(codexInst, '.zcode-plugin/plugin.json')), false)
  assert.equal(detectPluginLayout(codexInst), 'codex')
})
