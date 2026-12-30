import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { inspectTests } from '../../e2e-suite/lib/test-safety.mjs'

test('inspectTests pre-filter and cache detect newly added git-internal IO after edit', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'tests/safe.test.mjs': "import test from 'node:test'\ntest('safe', () => {})\n",
  })
  t.after(() => cleanup(root))
  assert.deepEqual(inspectTests(root), [])
  assert.deepEqual(inspectTests(root), [])

  // Modify file content (bump size and mtime) to inject unsafe .git write
  const target = path.join(root, 'tests/safe.test.mjs')
  const future = new Date(Date.now() + 2000)
  fs.writeFileSync(target, "import fs from 'node:fs'\nfs.writeFileSync('.git/HEAD', 'ref: refs/heads/evil')\n")
  fs.utimesSync(target, future, future)
  const findings = inspectTests(root)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].kind, 'git-internal')
})
