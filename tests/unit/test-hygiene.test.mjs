import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import {
  detectTestLayer,
  extractTestProfile,
  checkTestCoupling,
  checkTestSmells,
  inspectTestHygiene,
} from '../../e2e-suite/lib/test-hygiene.mjs'
import { runGate } from '../../e2e-suite/lib/gate-core.mjs'
import { buildGateDiagnostics, suggestRunReview } from '../../e2e-suite/lib/qa-assistant.mjs'
import { configureGateModel } from '../../e2e-suite/lib/gate-model.mjs'

const SESSION = 'test-hygiene-suite'

function tmpProject(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-hyg-'))
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  return dir
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
}

function commitFixture(root, msg = 'init') {
  const git = args => spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true })
  if (!fs.existsSync(path.join(root, '.git'))) {
    git(['init'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
  }
  git(['add', '-A'])
  git(['commit', '-m', msg, '--allow-empty'])
}

test('e2e-suite/rules/AGENTS.md exists with universal testing rules', () => {
  const rulesPath = path.resolve('e2e-suite/rules/AGENTS.md')
  assert.equal(fs.existsSync(rulesPath), true)
  const text = fs.readFileSync(rulesPath, 'utf8')
  assert.match(text, /Test public behavior, not implementation/)
  assert.match(text, /TEST_GATE_HYGIENE=0/)
  assert.doesNotMatch(text, /update-manifest\.mjs|bump\.mjs/)
})

test('detectTestLayer classifies flat tests/ as unit unless non-unit stem', () => {
  assert.equal(detectTestLayer('tests/foo.test.mjs'), 'unit')
  assert.equal(detectTestLayer('tests/test_calc.py'), 'unit')
  assert.equal(detectTestLayer('tests/foo.e2e.test.mjs'), 'other')
  assert.equal(detectTestLayer('tests/api-flow.test.mjs'), 'other')
  assert.equal(detectTestLayer('tests/integration/a.test.mjs'), 'integration')
  assert.equal(detectTestLayer('tests/unit/a.test.mjs'), 'unit')
})

test('extractTestProfile and checkTestCoupling recognize path aliases (@/, ~/, #/) and ignore scoped npm packages', () => {
  const content = `
import test from 'node:test'
import assert from 'node:assert/strict'
import { pkgFn } from '@scope/pkg'
import { a } from '@/a'
import { b } from '~/b'
import { c } from '@/c'
import { d } from '~/d'
import { s } from '#internal/secret'
test('aliases', () => { assert.equal(pkgFn() + a() + b() + c() + d() + s(), 0) })
`
  const prof = extractTestProfile('/tmp', 'tests/alias.test.mjs', content)
  assert.equal(prof.layer, 'unit')
  assert.ok(prof.localImports.includes('@/a'))
  assert.ok(prof.localImports.includes('~/b'))
  assert.ok(prof.localImports.includes('#internal/secret'))
  assert.equal(prof.localImports.some(x => x.startsWith('@scope/')), false)

  const warnings = checkTestCoupling('/tmp', 'tests/alias.test.mjs', content, prof)
  assert.ok(warnings.some(w => w.code === 'high-import-fanout' && w.threshold === 4))
  assert.ok(warnings.some(w => w.code === 'deep-internal-import'))
})

test('checkTestSmells detects JS/TS focused, assertionless, tautological, and source-text coupling without false positives', () => {
  const smelly = `
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

test.only('empty-and-focused', () => {
  const x = 1 + 1
  return x
})
test('tautology', () => {
  assert.ok(true)
  expect(x).toBe(x)
  const src = fs.readFileSync(path.join(process.cwd(), 'src/app.js'), 'utf8')
  assert.match(src, /foo/)
})
`
  const codes = checkTestSmells('/tmp', 'tests/unit/smelly.test.mjs', smelly).map(w => w.code)
  assert.ok(codes.includes('focused-test'), codes.join(','))
  assert.ok(codes.includes('assertionless-test'), codes.join(','))
  assert.ok(codes.includes('tautological-assertion'), codes.join(','))
  assert.ok(codes.includes('source-text-coupling'), codes.join(','))

  const clean = `
import test from 'node:test'
import fs from 'node:fs'
import { verifyResult } from './helpers.mjs'

test.skip('skipped-empty', () => {})
test('helper-and-fixture', () => {
  const raw = fs.readFileSync('tests/fixtures/sample.json', 'utf8')
  verifyResult(raw.includes('ok'))
})
`
  assert.deepEqual(checkTestSmells('/tmp', 'tests/unit/clean.test.mjs', clean), [])
})

test('checkTestSmells detects Python assertionless, tautological, and source-text coupling without false positives', () => {
  const smelly = `
import re
def test_empty():
    x = 1 + 1

def test_tautology():
    assert True

def test_reads_source():
    text = open("src/service.py").read()
    assert "def run" in text
`
  const codes = checkTestSmells('/tmp', 'tests/test_smelly.py', smelly).map(w => w.code)
  assert.ok(codes.includes('assertionless-test'), codes.join(','))
  assert.ok(codes.includes('tautological-assertion'), codes.join(','))
  assert.ok(codes.includes('source-text-coupling'), codes.join(','))

  const clean = `
import pytest
@pytest.mark.skip(reason="pending")
def test_skipped():
    pass

def test_fixture_and_helper():
    data = open("tests/fixtures/data.json").read()
    verify_payload(data)
`
  assert.deepEqual(checkTestSmells('/tmp', 'tests/test_clean.py', clean), [])
})

test('TEST_GATE_HYGIENE=0 disables smell checks', () => {
  const prev = process.env.TEST_GATE_HYGIENE
  process.env.TEST_GATE_HYGIENE = '0'
  try {
    assert.deepEqual(
      checkTestSmells('/tmp', 'tests/unit/s.test.mjs', "test.only('a', () => { assert.ok(true) })"),
      [],
    )
    assert.deepEqual(
      inspectTestHygiene('/tmp', 'tests/unit/s.test.mjs', "test.only('a', () => { assert.ok(true) })"),
      [],
    )
  } finally {
    if (prev === undefined) delete process.env.TEST_GATE_HYGIENE
    else process.env.TEST_GATE_HYGIENE = prev
  }
})

test('runGate persists hygieneWarnings without altering pass verdict', t => {
  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'math.mjs': 'export const add = (a, b) => a + b\n',
    'tests/unit/math.test.mjs':
      "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../../math.mjs'\ntest('adds', () => { assert.equal(add(1, 2), 3) })\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  assert.equal(runGate(root, { prepare: true, session: SESSION }).decision, 'pass')

  fs.writeFileSync(
    path.join(root, 'tests/unit/extra.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('always-green', () => { assert.ok(true) })\n",
  )
  const res = runGate(root, { session: SESSION })
  assert.equal(res.decision, 'pass', JSON.stringify(res))
  assert.ok(Array.isArray(res.hygieneWarnings))
  assert.ok(res.hygieneWarnings.some(w => w.code === 'tautological-assertion' && w.file === 'tests/unit/extra.test.mjs'))
})

test('qa-assistant includes hygiene/redundancy/coupling in diagnostics and clean-pass review prompt', async t => {
  const diag = buildGateDiagnostics(null, {
    hygieneWarnings: [{ file: 'tests/a.test.mjs', code: 'tautological-assertion', msg: '检测到恒真断言' }],
    redundancyWarnings: [{ file: 'tests/a-dup.test.mjs', overlapsWith: 'tests/a.test.mjs', overlapRatio: 0.9 }],
    couplingMetrics: {
      testFanIn: [{ file: 'tests/hub.test.mjs', depCount: 22, high: true }],
      sourceBlast: [{ file: 'core.mjs', affectedTests: 4, totalTests: 5, high: true }],
    },
  })
  assert.match(diag, /测试卫生提醒/)
  assert.match(diag, /疑似重复测试/)
  assert.match(diag, /高耦合\/爆炸半径/)

  const root = tmpProject({
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'math.mjs': 'export const add = (a, b) => a + b\n',
    'tests/unit/math.test.mjs':
      "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../../math.mjs'\ntest('adds', () => { assert.equal(add(1, 2), 3) })\n",
  })
  t.after(() => cleanup(root))
  commitFixture(root)
  configureGateModel(root, {
    enabled: true,
    provider: 'openai-compatible',
    authMode: 'api-key',
    baseUrl: 'https://api.example.com/v1',
    model: 'm1',
    apiKey: 'sk-test-1234567890',
  })
  assert.equal(runGate(root, { prepare: true, session: SESSION }).decision, 'pass')
  fs.writeFileSync(
    path.join(root, 'tests/unit/extra.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('always-green', () => { assert.ok(true) })\n",
  )
  const run = runGate(root, { session: SESSION })
  assert.equal(run.decision, 'pass')
  assert.equal(run.testResult, 'passed')

  let capturedPrompt = ''
  let capturedSystem = ''
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    capturedSystem = body.messages?.[0]?.content || ''
    capturedPrompt = body.messages?.[1]?.content || ''
    return {
      ok: true,
      status: 200,
      body: null,
      text: async () => JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ verdict: 'false-green', note: '空/恒真断言' }) } }],
      }),
    }
  }
  const suggestion = await suggestRunReview(root, run.runId, { fetchImpl })
  assert.equal(suggestion.ok, true, JSON.stringify(suggestion))
  assert.match(capturedPrompt, /测试卫生提醒/)
  assert.match(capturedPrompt, /tautological-assertion/)
  assert.match(capturedSystem, /assertionless-test/)
})

test('project.html renders advisory hygiene, redundancy, and coupling section separately from red alertCount', () => {
  const html = fs.readFileSync(path.resolve('e2e-suite/mcp/project.html'), 'utf8')
  assert.match(html, /测试卫生与耦合建议/)
  assert.match(html, /run\.hygieneWarnings/)
  assert.match(html, /run\.redundancyWarnings/)
  assert.match(html, /run\.couplingMetrics\?\.testFanIn/)
  assert.match(html, /run\.couplingMetrics\?\.sourceBlast/)
})

test('checkTestSmells ignores temp fixture reads while still flagging repo source text coupling', () => {
  const tempFixtureTest = `
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

test('reads temp fixtures', () => {
  const root = tmpProject({ 'lib/a.mjs': 'export const a = 1\\n' })
  const dir = tmpDir('e2e-temp-')
  const raw1 = fs.readFileSync(path.join(root, 'lib/a.mjs'), 'utf8')
  const raw2 = fs.readFileSync(path.join(dir, 'lib/b.mjs'), 'utf8')
  const raw3 = fs.readFileSync(path.join(result.backupDir, 'lib/c.mjs'), 'utf8')
  assert.match(raw1, /export/)
  assert.ok(raw2.includes('b'))
  assert.ok(raw3.includes('c'))
})
`
  assert.deepEqual(
    checkTestSmells('/tmp', 'tests/unit/fixture-reader.test.mjs', tempFixtureTest).filter(w => w.code === 'source-text-coupling'),
    [],
  )

  const realSourceViaCwd = `
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

test('matches repo source via cwd', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/app.js'), 'utf8')
  assert.match(src, /foo/)
})
`
  assert.ok(
    checkTestSmells('/tmp', 'tests/unit/repo-reader-cwd.test.mjs', realSourceViaCwd).some(w => w.code === 'source-text-coupling'),
  )

  const realSourceViaResolve = `
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

test('matches repo source via resolve', () => {
  const src = fs.readFileSync(path.resolve('src/app.js'), 'utf8')
  assert.match(src, /foo/)
})
`
  assert.ok(
    checkTestSmells('/tmp', 'tests/unit/repo-reader-resolve.test.mjs', realSourceViaResolve).some(w => w.code === 'source-text-coupling'),
  )
})
