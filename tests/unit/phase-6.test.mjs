import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkEvidence, passedNames } from '../../e2e-suite/lib/evidence.mjs'
import { detect } from '../../e2e-suite/lib/runner-detect.mjs'
import { detectHost, hostCompatibilityMatrix } from '../../e2e-suite/lib/host-compat.mjs'
import { tmpProject, cleanup } from '../harness/project.mjs'

test('vitest 执行证据与 passedNames 正确解析通过、失败、跳过、零用例与漏发现文件', t => {
  const root = tmpProject({})
  t.after(() => cleanup(root))

  const passOut = [
    ' ✓ tests/price.test.ts (2 tests) 5ms',
    '   ✓ adds tax 2ms',
    '   ✓ handles zero (1ms)',
    ' Test Files  1 passed (1)',
    '      Tests  2 passed (2)',
  ].join('\n')
  const ev = checkEvidence(root, 'vitest', { status: 0 }, passOut, ['tests/price.test.ts'])
  assert.equal(ev.issue, undefined)
  assert.deepEqual(ev.evidence, { total: 2, skipped: 0, missing: [] })
  assert.deepEqual([...passedNames('vitest', passOut)], ['tests/price.test.ts > adds tax', 'tests/price.test.ts > handles zero'])

  const missing = checkEvidence(root, 'vitest', { status: 0 }, passOut, ['tests/other.test.ts'])
  assert.equal(missing.issue, 'tests-not-discovered')
  assert.deepEqual(missing.evidence.missing, ['tests/other.test.ts'])

  const skippedOut = ' Test Files  1 passed (1)\n      Tests  1 skipped | 2 passed (3)\n'
  const skipEv = checkEvidence(root, 'vitest', { status: 0 }, skippedOut, [])
  assert.deepEqual(skipEv.evidence, { total: 3, skipped: 1, missing: [] })

  const emptyEv = checkEvidence(root, 'vitest', { status: 1 }, 'No test files found, exiting with code 1', [])
  assert.equal(emptyEv.issue, 'no-tests-executed')
  assert.equal(emptyEv.evidence.total, 0)
})

test('jest 执行证据与 passedNames 正确解析通过、跳过、零用例与 Windows 路径归一化', t => {
  const root = tmpProject({})
  t.after(() => cleanup(root))

  const out = [
    'PASS tests\\math.test.ts',
    '  ✓ adds numbers (4 ms)',
    '  ✓ rejects negatives (2 ms)',
    'Tests:       1 skipped, 2 passed, 3 total',
  ].join('\n')
  const ev = checkEvidence(root, 'jest', { status: 0 }, out, ['tests/math.test.ts'])
  assert.equal(ev.issue, undefined)
  assert.deepEqual(ev.evidence, { total: 3, skipped: 1, missing: [] })
  assert.deepEqual([...passedNames('jest', out)], ['adds numbers', 'rejects negatives'])

  const missing = checkEvidence(root, 'jest', { status: 0 }, out, ['tests/new.test.ts'])
  assert.equal(missing.issue, 'tests-not-discovered')

  const empty = checkEvidence(root, 'jest', { status: 1 }, 'No tests found, exiting with code 1', [])
  assert.equal(empty.issue, 'no-tests-executed')
})

test('gotest 与 dotnet（含中英文汇总与独立 .csproj）执行证据与探测', t => {
  const root = tmpProject({
    'RhinoPlugin.Tests.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.8.0" /><PackageReference Include="xunit" Version="2.6.0" /></ItemGroup></Project>\n',
  })
  t.after(() => cleanup(root))

  const det = detect(root)
  assert.equal(det.runner, 'dotnet')
  assert.deepEqual(det.test.args, ['test', 'RhinoPlugin.Tests.csproj', '--nologo', '-v', 'q'])

  const goVerbose = [
    '=== RUN   TestAdd',
    '--- PASS: TestAdd (0.00s)',
    '=== RUN   TestSlow',
    '--- SKIP: TestSlow (0.00s)',
    'PASS',
    'ok  \texample.com/pkg\t0.005s',
  ].join('\n')
  const goEv = checkEvidence(root, 'gotest', { status: 0 }, goVerbose, [])
  assert.equal(goEv.issue, undefined)
  assert.deepEqual(goEv.evidence, { total: 2, skipped: 1, missing: [] })
  assert.deepEqual([...passedNames('gotest', goVerbose)], ['TestAdd'])

  const goEmpty = checkEvidence(root, 'gotest', { status: 0 }, '?   \texample.com/empty\t[no test files]\n', [])
  assert.equal(goEmpty.issue, 'no-tests-executed')

  const dotnetEn = 'Passed RhinoPlugin.Tests.CalcTests.Add\nPassed!  - Failed:     0, Passed:     4, Skipped:     1, Total:     5, Duration: 12 ms\n'
  const enEv = checkEvidence(root, 'dotnet', { status: 0 }, dotnetEn, [])
  assert.equal(enEv.issue, undefined)
  assert.deepEqual(enEv.evidence, { total: 5, skipped: 1, missing: [] })
  assert.deepEqual([...passedNames('dotnet', dotnetEn)], ['RhinoPlugin.Tests.CalcTests.Add'])

  const dotnetZh = '已通过!  - 失败:     0， 通过:     3， 已跳过:     0， 总计:     3， 持续时间: 10 ms\n'
  const zhEv = checkEvidence(root, 'dotnet', { status: 0 }, dotnetZh, [])
  assert.equal(zhEv.issue, undefined)
  assert.deepEqual(zhEv.evidence, { total: 3, skipped: 0, missing: [] })

  const dotnetZero = checkEvidence(root, 'dotnet', { status: 0 }, 'No test is available in bin/Debug/net8.0/tests.dll.', [])
  assert.equal(dotnetZero.issue, 'no-tests-executed')
})

test('host-compat 准确区分已验证宿主与未验证外部宿主，不越权宣称支持', () => {
  const cliHost = detectHost({}, { surface: 'cli' })
  assert.equal(cliHost.host, 'cli')
  assert.equal(cliHost.environment, 'local-cli')
  assert.equal(cliHost.surfaces.sessionIsolation, false)
  assert.ok(cliHost.degradations.some(d => d.includes('会话标识')))

  const zcodeHost = detectHost({ ZCODE_PROJECT_DIR: '/repo', E2E_SUITE_SESSION_ID: 's1' }, { surface: 'mcp-stdio', session: 's1' })
  assert.equal(zcodeHost.host, 'zcode-desktop')
  assert.equal(zcodeHost.surfaces.mcpAppsUi, true)
  assert.equal(zcodeHost.surfaces.stopHook, true)
  assert.equal(zcodeHost.surfaces.sessionIsolation, true)
  assert.equal(zcodeHost.degradations.length, 0)

  const matrix = hostCompatibilityMatrix()
  const byId = Object.fromEntries(matrix.map(r => [r.id, r]))
  assert.equal(byId['local-cli'].status, 'verified')
  assert.equal(byId['mcp-stdio'].status, 'verified')
  assert.equal(byId['vscode-copilot'].status, 'unverified-external')
  assert.equal(byId['rhino-desktop-host'].status, 'unverified-external')
  assert.equal(byId['remote-web-mobile'].status, 'unverified-external')
})
