import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { tmpProject, cleanup, commitFixture } from '../harness/project.mjs'
import { parseDiffChangedLines, computeV8DiffCoverage, computePyDiffCoverage, formatUncoveredRanges } from '../../e2e-suite/lib/diff-coverage.mjs'
import { updateBlindSpots } from '../../e2e-suite/lib/qa-assistant.mjs'

test('diff-coverage: parses git diff hunks and computes covered vs uncovered lines from V8 JSON', () => {
  const root = tmpProject({
    'src/calc.mjs': 'export function calc(x) {\n  if (x > 10) {\n    return x * 2\n  }\n  return x\n}\n',
  })
  try {
    const diff = [
      'diff --git a/src/calc.mjs b/src/calc.mjs',
      '--- a/src/calc.mjs',
      '+++ b/src/calc.mjs',
      '@@ -2,0 +2,4 @@',
      '+  if (x > 10) {',
      '+    return x * 2',
      '+  }',
      '+  return x',
    ].join('\n')
    const changed = parseDiffChangedLines(diff)
    assert.deepEqual([...changed.get('src/calc.mjs')], [2, 3, 4, 5])
    const fileUrl = 'file:///' + path.join(root, 'src/calc.mjs').replace(/\\/g, '/').replace(/^\/+/, '')
    const src = fs.readFileSync(path.join(root, 'src/calc.mjs'), 'utf8')
    const startRet2 = src.indexOf('return x * 2')
    const covData = [{
      result: [{
        url: fileUrl,
        functions: [{
          ranges: [
            { startOffset: 0, endOffset: src.length, count: 1 },
            { startOffset: startRet2, endOffset: startRet2 + 'return x * 2'.length, count: 0 },
          ],
        }],
      }],
    }]
    const report = computeV8DiffCoverage(root, covData, changed)
    assert.equal(report.totalChanged, 3) // lines 2, 3, 5 (line 4 is `}`)
    assert.equal(report.totalCovered, 2)
    assert.deepEqual(report.files[0].uncoveredLines, [3])
  } finally {
    cleanup(root)
  }
})

test('diff-coverage (Python): supports standard coverage.py JSON and filters docstrings/comments/else', t => {
  const root = tmpProject({
    'src/pricing.py': [
      'def calc(amount):',
      '    """Docstring line."""',
      '    # comment line',
      '    if amount > 100:',
      '        return amount - 20',
      '    else:',
      '        return amount',
      '',
    ].join('\n'),
  })
  t.after(() => cleanup(root))
  const changed = new Map([['src/pricing.py', new Set([2, 3, 4, 5, 6, 7])]])
  const coveragePyJson = {
    files: {
      'src/pricing.py': { executed_lines: [1, 4, 7] },
    },
  }
  const report = computePyDiffCoverage(root, coveragePyJson, changed)
  assert.deepEqual(report.files[0].changedLines, [4, 5, 7])
  assert.deepEqual(report.files[0].coveredLines, [4, 7])
  assert.deepEqual(report.files[0].uncoveredLines, [5])
  assert.equal(report.totalUncovered, 1)
  assert.equal(formatUncoveredRanges([3, 4, 5, 10, 12, 13]), '3-5, 10, 12-13')
})

test('qa-assistant: updateBlindSpots surfaces execution-verified uncovered-diff-lines with formatted ranges', async t => {
  const root = tmpProject({ 'package.json': '{"scripts":{"test":"node --test"}}' })
  t.after(() => cleanup(root))
  const res = await updateBlindSpots(root, {
    changedFiles: ['src/payment.mjs'],
    diff: '',
    diffCoverage: {
      totalChanged: 5,
      totalCovered: 1,
      totalUncovered: 4,
      ratio: 0.2,
      files: [{ file: 'src/payment.mjs', uncoveredLines: [12, 13, 14, 20], changedCount: 5, coveredCount: 1 }],
    },
  })
  const hit = res.items.find(i => i.kind === 'uncovered-diff-lines')
  assert.ok(hit, JSON.stringify(res))
  assert.equal(hit.severity, 'high')
  assert.match(hit.reason, /12-14, 20/)
})
