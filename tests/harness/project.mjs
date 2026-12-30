import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { stateFor } from '../../e2e-suite/lib/store-primitives.mjs'
import { after } from 'node:test'
import { execFileSync } from 'node:child_process'

// 各测试文件使用独立数据目录，子进程继承，避免读写真实用户设置。
const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'suite-data-')))
process.env.E2E_SUITE_HOME = dataDir
if (process.env.E2E_SUITE_AUTO_BASELINE === undefined) process.env.E2E_SUITE_AUTO_BASELINE = '0'
delete process.env.E2E_SUITE_SESSION_ID
after(() => {
  // Background/auto-baseline child processes may still be releasing handles on POSIX; cleanup must not fail tests.
  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch {}
})

export function tmpProject(files = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-test-')))
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(dir, name)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, content)
  }
  return dir
}
export function cleanup(dir) {
  const st = stateFor(dir)
  try { fs.rmSync(st.stateDir, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
}

export function commitFixture(dir) {
  const git = (...args) => execFileSync('git', args, { cwd: dir, windowsHide: true, encoding: 'utf8' }).trim()
  if (!fs.existsSync(path.join(dir, '.git'))) git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'before')
  return git('rev-parse', 'HEAD')
}
