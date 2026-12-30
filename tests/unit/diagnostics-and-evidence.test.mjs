import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpProject, cleanup } from '../harness/project.mjs'
import { redactDiagnostic } from '../../e2e-suite/lib/diagnostics.mjs'
import { observedFailureNames, checkEvidence, passedNames } from '../../e2e-suite/lib/evidence.mjs'
import * as CORE from '../../e2e-suite/lib/gate-core.mjs'

const REPO = path.resolve(import.meta.dirname, '..', '..')

test('P1-03: observedFailureNames fallback always returns string[]', () => {
  const names = observedFailureNames('node-test', 'not ok 1 - tests/broken.test.mjs\n', [{ name: 'ok1', outcome: 'passed' }], 1)
  assert.deepEqual(names, ['tests/broken.test.mjs'])
  assert.equal(typeof names[0], 'string')
})

test('P2-01: node-evidence strips NODE_TEST_CONTEXT for async execFile(..., opts, cb) and exec(cmd, cb)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ev-cb-'))
  try {
    const fake = path.join(dir, 'fake.test.mjs')
    fs.writeFileSync(fake, '')
    const script = `
      const cp = require('node:child_process');
      const path = require('node:path');
      process.argv[1] = ${JSON.stringify(fake)};
      require(${JSON.stringify(path.join(REPO, 'e2e-suite/lib/node-evidence.cjs'))});
      cp.execFile(process.execPath, ['-e', 'console.log("EF=" + process.env.NODE_TEST_CONTEXT)'], { cwd: ${JSON.stringify(dir)} }, (err, out) => {
        if (err) throw err;
        cp.exec('"' + process.execPath + '" -e "console.log(\\'EX=\\' + process.env.NODE_TEST_CONTEXT)"', (e2, o2) => {
          if (e2) throw e2;
          console.log(out.trim() + '|' + o2.trim());
        });
      });
    `
    const res = spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8', E2E_GATE_TRACE: path.join(dir, 'trace.jsonl') },
      encoding: 'utf8', windowsHide: true,
    })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout.trim(), 'EF=undefined|EX=undefined')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('P2-03 & P3: diagnostics redacts common raw tokens and project.html fixes span-pill & 3-arg el()', () => {
  const raw = 'ghp_1234567890abcdefghijklmnop https://alice:hunter2@example.com/repo'
  const out = redactDiagnostic(raw)
  assert.doesNotMatch(out, /ghp_1234567890/)
  assert.doesNotMatch(out, /hunter2/)

  const html = fs.readFileSync(path.join(REPO, 'e2e-suite/mcp/project.html'), 'utf8')
  assert.doesNotMatch(html, /el\('span',\s*item\.l5\s*\?\s*pill\(/)
  assert.doesNotMatch(html, /el\([^)]+,\s*'muted'\)/)
  assert.doesNotMatch(html, /function\s+buildDefectForm\b/)
})

test('多运行器解析：gotest -v 与编译失败、dotnet 多项目汇总与中文失败、pytest 带空格参数化', t => {
  const root = tmpProject({ 'go.mod': 'module example.com/app\ngo 1.22\n' })
  t.after(() => cleanup(root))
  const goDet = CORE.detect(root)
  assert.ok(goDet.test.args.includes('-v'))
  const goBuildFail = 'FAIL\texample.com/pkg [build failed]\n'
  assert.equal(goDet.parse(goBuildFail).length, 1)
  assert.equal(goDet.failCount(goBuildFail), 1)

  const dotnetMulti = [
    'Failed:     0, Passed:     2, Skipped:     0, Total:     2, Duration: 5 ms',
    '失败 Test.Calc.Add (1, 2) [10 ms]',
    '已通过 Test.Calc.Sub (2, 1) [5 ms]',
    '失败:     1， 通过:     1， 已跳过:     0， 总计:     2， 持续时间: 15 ms',
  ].join('\n')
  const ev = checkEvidence(root, 'dotnet', { status: 1 }, dotnetMulti, [])
  assert.deepEqual(ev.evidence, { total: 4, skipped: 0, missing: [] })
  assert.deepEqual([...passedNames('dotnet', dotnetMulti)], ['Test.Calc.Sub (2, 1)'])

  const pyRoot = tmpProject({ 'pytest.ini': '[pytest]\n', 'tests/test_a.py': '' })
  t.after(() => cleanup(pyRoot))
  const pyDet = CORE.detect(pyRoot)
  const pyOut = 'FAILED tests/test_a.py::test_space[a b] - AssertionError: 1 != 2\n1 failed in 0.12s\n'
  assert.deepEqual(pyDet.parse(pyOut).map(r => r.name), ['tests/test_a.py::test_space[a b]'])
  assert.equal(pyDet.failCount(pyOut), 1)

  const pyLogPass = 'no tests ran in app log\n1 passed in 0.05s\n'
  const pyEv = checkEvidence(pyRoot, 'pytest', { status: 0 }, pyLogPass, [])
  assert.equal(pyEv.issue, undefined)
  assert.equal(pyEv.evidence.total, 1)
})
