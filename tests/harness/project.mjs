import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as CORE from '../../e2e-suite/lib/gate-core.mjs'
import { after } from 'node:test'

// 各测试文件使用独立数据目录，子进程继承，避免读写真实用户设置。
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-data-'))
process.env.E2E_SUITE_HOME = dataDir
delete process.env.E2E_SUITE_SESSION_ID
after(() => fs.rmSync(dataDir, { recursive: true, force: true }))

export function tmpProject(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-test-'))
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(dir, name)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, content)
  }
  return dir
}
export function cleanup(dir) {
  const st = CORE.stateFor(dir)
  try { fs.rmSync(st.stateDir, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
}
