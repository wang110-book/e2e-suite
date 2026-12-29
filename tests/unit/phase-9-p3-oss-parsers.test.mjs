import test from 'node:test'
import assert from 'node:assert/strict'
import util from 'node:util'
import { parseGoJson, parseVitestJson, parseJestJson, parseMochaJson, parseJunitXml, parseDotnetTrx } from '../../e2e-suite/lib/structured-parsers.mjs'
import { parseDiffChangedLines } from '../../e2e-suite/lib/diff-coverage.mjs'
import { isExcludedModelPath } from '../../e2e-suite/lib/gate-model.mjs'
import { compareSemver } from '../../e2e-suite/lib/plugin-update.mjs'

test('structured parsers handle Go JSON, Vitest/Jest JSON, Mocha JSON, JUnit XML, and dotnet TRX', () => {
  const goOut = [
    JSON.stringify({ Action: 'pass', Package: 'pkg/a', Test: 'TestOk' }),
    JSON.stringify({ Action: 'fail', Package: 'pkg/a', Test: 'TestBad' }),
    JSON.stringify({ Action: 'skip', Package: 'pkg/a', Test: 'TestSkip' }),
  ].join('\n')
  const go = parseGoJson(goOut)
  assert.equal(go.structured, true)
  assert.equal(go.total, 3)
  assert.equal(go.skipped, 1)
  assert.deepEqual(go.failures, [{ name: 'TestBad', pkg: 'pkg/a' }])
  assert.equal(parseGoJson('plain text').structured, false)

  const jestJson = JSON.stringify({
    numTotalTests: 3,
    numPendingTests: 1,
    testResults: [{
      name: 'tests/a.test.js',
      assertionResults: [
        { fullName: 'suite pass', status: 'passed' },
        { fullName: 'suite fail', status: 'failed' },
        { fullName: 'suite skip', status: 'pending' },
      ],
    }],
  })
  const jv = parseJestJson(jestJson)
  assert.equal(jv.structured, true)
  assert.equal(jv.total, 3)
  assert.equal(jv.skipped, 1)
  assert.equal(jv.failures[0].name, 'suite fail')
  assert.equal(parseVitestJson(jestJson).structured, true)

  const mocha = parseMochaJson(JSON.stringify({
    stats: { tests: 2, pending: 0 },
    passes: [{ fullTitle: 'ok case' }],
    failures: [{ fullTitle: 'bad case', file: 'test/a.js' }],
  }))
  assert.equal(mocha.structured, true)
  assert.equal(mocha.total, 2)
  assert.equal(mocha.failures[0].name, 'bad case')

  const junit = parseJunitXml(`<?xml version="1.0"?>
    <testsuite tests="3">
      <testcase classname="tests.test_a" name="test_ok" file="tests/test_a.py"/>
      <testcase classname="tests.test_a" name="test_fail" file="tests/test_a.py"><failure message="boom"/></testcase>
      <testcase classname="tests.test_a" name="test_skip" file="tests/test_a.py"><skipped/></testcase>
    </testsuite>`)
  assert.equal(junit.structured, true)
  assert.equal(junit.total, 3)
  assert.equal(junit.skipped, 1)
  assert.equal(junit.failures[0].name, 'tests.test_a::test_fail')

  const trx = parseDotnetTrx(`<TestRun><Results>
    <UnitTestResult testName="Calc.AddTest" outcome="Passed" />
    <UnitTestResult testName="Calc.SubTest" outcome="Failed" />
    <UnitTestResult testName="Calc.OldTest" outcome="NotExecuted" />
  </Results></TestRun>`)
  assert.equal(trx.structured, true)
  assert.equal(trx.total, 3)
  assert.equal(trx.skipped, 1)
  assert.deepEqual(trx.failures, [{ name: 'Calc.SubTest' }])
})

test('util.stripVTControlCharacters strips OSC 8 hyperlinks and ANSI color codes', () => {
  const input = '\x1B]8;;https://example.com\x07\x1B[31mFAIL\x1B[0m\x1B]8;;\x07'
  assert.equal(util.stripVTControlCharacters(input), 'FAIL')
})

test('isExcludedModelPath uses picomatch with brace expansion and ! negation rules', () => {
  assert.equal(isExcludedModelPath('config/local.yaml', ['config/*.{yml,yaml}']), true)
  assert.equal(isExcludedModelPath('config/local.json', ['config/*.{yml,yaml}']), false)
  assert.equal(isExcludedModelPath('generated/a.mjs', ['generated/**', '!generated/keep.mjs']), true)
  assert.equal(isExcludedModelPath('generated/keep.mjs', ['generated/**', '!generated/keep.mjs']), false)
})

test('plugin-update compareSemver handles prerelease ordering via compare-versions', () => {
  assert.equal(compareSemver('1.5.4-rc.1', '1.5.4'), -1)
  assert.equal(compareSemver('1.5.4-rc.2', '1.5.4-rc.1'), 1)
  assert.equal(compareSemver('1.5.3', '1.5.3'), 0)
  assert.equal(compareSemver('not-a-ver', '1.5.3'), 0)
})

test('parseDiffChangedLines uses parse-diff and unquotes C-escaped Chinese/spaced paths and renames', () => {
  const diff = [
    'diff --git "a/src/\\346\\265\\213\\350\\257\\225 file.js" "b/src/\\346\\265\\213\\350\\257\\225 file.js"',
    '--- "a/src/\\346\\265\\213\\350\\257\\225 file.js"',
    '+++ "b/src/\\346\\265\\213\\350\\257\\225 file.js"',
    '@@ -1,0 +2,2 @@',
    '+const a = 1',
    '+const b = 2',
  ].join('\n')
  const map = parseDiffChangedLines(diff)
  assert.deepEqual([...(map.get('src/测试 file.js') || [])], [2, 3])
})
