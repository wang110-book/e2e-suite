// Cross-version test runner: Node 20/22/24 disagree on directory args to --test,
// so collect test files explicitly and hand them to `node --test`.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dir = path.join(root, 'tests')
const files = []
function walk(folder) {
  for (const e of fs.readdirSync(folder, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue
    const full = path.join(folder, e.name)
    if (e.isDirectory()) walk(full)
    else if (/\.test\.[cm]?js$/.test(e.name)) files.push(full)
  }
}
walk(dir)
files.sort()
const res = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit', windowsHide: true })
process.exit(res.status ?? 1)
