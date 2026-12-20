#!/usr/bin/env node
/**
 * gate-core — 测试门禁共享内核。
 * 被三个薄壳复用：hooks/gate-hook.mjs（事件驱动拦截）、mcp/server.mjs（可查询能力面）、
 * lib/gate-cli.mjs（跨宿主/CI 命令行）。
 *
 * 判定语义：
 *   PostToolUse(Edit|Write 碰 src/tests/manifest) 记脏 → Stop 跑栈；
 *   修改前可显式准备保护基线。已改动且无历史证据时首红待核实，禁止把它当作历史失败。
 *
 * 三种决策：
 *   pass         — 绿 / 基线内 / 抖动放行 / 未改动；
 *   block        — 新增失败、回归、构建失败（打回）；
 *   unevaluated  — 门禁无法评估（测试器缺失、超时、输出溢出、输出不可解析）。
 *                  hook 对 unevaluated 放行会话（门禁坏了不卡人），但必须显式告警，
 *                  绝不再伪装成 pass——否则"超时/溢出"会被当成"全绿"。
 *
 * 状态目录 %TEMP%\zcode-test-gate\<项目路径哈希>，与全局版共享同一份基线。
 * 注意：本模块禁止顶层读取 stdin / 计算 cwd——stdin 归各薄壳自己管（MCP 用它传 JSON-RPC）。
 */
import { observeNode, nodeFailures, nodeFailCount, checkEvidence, passedNames } from './evidence.mjs'
import { observeMethods } from './method-evidence.mjs'
import { nodeTargets } from './feedback.mjs'
import { inspectDelivery, deliveryResult } from './delivery.mjs'
import { count, measure } from './task-cost.mjs'
import {baselineAssertions,changedAssertions} from './assertion-history.mjs'
import { inheritedCoverage } from './continuity.mjs'
import { activeSelectionRules } from './l5-assets.mjs'
import { appendRun, hostSession, projectIdentity, settingsFor, protectionFor, publishProtection, capabilities as available,
  recordRecoveries, resetProtection, listRuns } from './project-store.mjs'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'

const ANCHORS = ['package.json', 'pyproject.toml', 'setup.py', 'requirements.txt', 'pytest.ini', 'tox.ini', 'setup.cfg', 'Cargo.toml',
  'go.mod', 'CMakeLists.txt', 'Makefile', 'makefile', 'build.ninja', 'meson.build']

export function findRoot(start) {
  let dir = path.resolve(start)
  for (let i = 0; i < 12; i++) {
    try {
      const entries = fs.readdirSync(dir)
      if (entries.some(e => ANCHORS.includes(e) || e.endsWith('.sln'))) return dir
    } catch { break }
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  return path.resolve(start)
}

export function stateFor(projectRoot) {
  const normalized = projectIdentity(projectRoot)
  const key = crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 12)
  const stateDir = path.join(os.tmpdir(), 'zcode-test-gate', key)
  return {
    key, stateDir,
    markerPath: path.join(stateDir, 'dirty'),
    baselinePath: path.join(stateDir, 'baseline.json'),
    everGreenPath: path.join(stateDir, 'ever-green'),
    quarantinePath: path.join(stateDir, 'quarantine.json'),
    logPath: path.join(stateDir, 'gate.log'),
    lastRunPath: path.join(stateDir, 'last-run.json'),
  }
}

export function log(st, msg) {
  try {
    fs.mkdirSync(st.stateDir, { recursive: true })
    if (fs.existsSync(st.logPath) && fs.statSync(st.logPath).size > 262144) fs.truncateSync(st.logPath, 0)
    fs.appendFileSync(st.logPath, `${new Date().toISOString()} ${msg}\n`)
  } catch {}
}

const CODE_EXT = new Set(['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp', '.hxx', '.py', '.js', '.mjs', '.cjs',
  '.ts', '.tsx', '.jsx', '.go', '.rs', '.cs', '.java', '.kt', '.rb', '.php', '.swift', '.scala',
  '.html', '.htm', '.css', '.scss', '.less', '.vue', '.svelte'])
const MANIFEST = new Set(['package.json', 'Cargo.toml', 'CMakeLists.txt', 'go.mod', 'pyproject.toml',
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'go.sum', 'Cargo.lock', 'poetry.lock', 'uv.lock',
  'setup.py', 'requirements.txt', 'pytest.ini', 'tox.ini', 'setup.cfg', 'Makefile', 'meson.build', 'build.ninja'])

// ── 测试文件命名空间（规范见 skills/test-namespace/SKILL.md）──
// 两类偏离，各一条警告（均不拦截；TEST_GATE_NS=0 整体关闭）：
//   test-outside-namespace  —— 测试命名的文件写在 tests/ 树外（Go/Rust 惯例除外）
//   test-will-not-be-discovered —— tests/ 树内的代码文件不匹配 runner 发现命名（假绿源头）
//
// 关键：路径不能区分"测试文件"与"放在 tests/ 下的普通项目文件"（setup/mocks/factories/
// helpers 都是合法非测试文件）。因此必须看**内容**——只有真的含测试声明才判定为测试，
// 否则一律放行，避免把正常项目文件误报成命名违规。
const NS_ROOT = /^(tests?|spec|__tests__)\//i
const NS_EXEMPT = /^(tests?|spec|__tests__)\/(harness|testdata|fixtures|mocks|__mocks__|factories|__fixtures__)\//i
const NS_TEST_JS = /\.(test|spec)\.[cm]?[jt]sx?$/i
const NS_TEST_PY = /^test_.*\.py$|_test\.py$/i
const NS_TEST_GO = /_test\.go$/i          // Go 惯例：与源码同目录，不算偏离
const NS_TEST_CS = /Tests\.cs$/i
const NS_TEST_CPP = /_?tests?\.(cpp|cc|cxx)$/i
const NS_IMPL = /\.(m|c|cc|cpp|cxx|h|hpp|py|js|mjs|cjs|ts|tsx|jsx|go|cs|java|kt|rb|php|swift|scala)$/i
// pytest 约定文件：在 tests/ 树内但不是用例，不算命名偏离
const NS_PY_SPECIAL = /^(conftest\.py|__init__\.py|pytest\.ini)$/i

// 测试声明特征（按语言）。只认"定义了一条测试"的构造，不认 assert/expect 的单纯 import，
// 否则把用断言库的普通模块也误判成测试。
const TEST_SIGNATURES = {
  js: /(^|[^.\w])(test|it|describe|suite)(\.(only|skip|each|concurrent))?\s*\(/m,
  py: /^\s*(def\s+test_\w+|class\s+Test\w*)/m,
  go: /^func\s+(Test|Benchmark|Fuzz)\w*\s*\(/m,
  cs: /^\s*\[(Test|Fact|Theory|TestMethod|TestCase)\b/m,
  cpp: /^\s*(TEST|TEST_F|TEST_P|TYPED_TEST|BOOST_AUTO_TEST_CASE)\s*\(/m,
  rs: /#\[(test|tokio::test)\]/,
  java: /^\s*@(Test|ParameterizedTest|RepeatedTest)\b/m,
}
function looksLikeTestContent(text, base) {
  if (!text) return false
  const sample = text.slice(0, 65536)          // 只看前 64KB，避免大文件开销
  if (/\.(py)$/i.test(base)) return TEST_SIGNATURES.py.test(sample)
  if (/\.go$/i.test(base)) return TEST_SIGNATURES.go.test(sample)
  if (/\.cs$/i.test(base)) return TEST_SIGNATURES.cs.test(sample)
  if (/\.(cpp|cc|cxx)$/i.test(base)) return TEST_SIGNATURES.cpp.test(sample)
  if (/\.rs$/i.test(base)) return TEST_SIGNATURES.rs.test(sample)
  if (/\.(java|kt)$/i.test(base)) return TEST_SIGNATURES.java.test(sample)
  return TEST_SIGNATURES.js.test(sample)
}

/**
 * @param {string} rel 项目内相对路径
 * @param {{content?:string}} [opts] 文件内容。提供时做内容判定（准确）；
 *   省略时仅对"文件名本身已强烈表明是测试"的路径告警，其余一律放行（宁可漏报不误报）。
 */
export function checkNamespace(rel, opts = {}) {
  if (process.env.TEST_GATE_NS === '0') return null
  const r = rel.replace(/\\/g, '/')
  if (/(^|\/)(vendor|node_modules|dist|build|coverage)\//.test(r)) return null
  const base = r.split('/').pop() || ''
  if (NS_PY_SPECIAL.test(base)) return null
  if (NS_TEST_GO.test(base)) return null                    // Go 同位置惯例
  if (/\.rs$/i.test(base)) return null                       // Rust：src 内 #[cfg(test)] 与 tests/*.rs 都是正典

  const namedTest = NS_TEST_JS.test(base) || NS_TEST_PY.test(base) || NS_TEST_CS.test(base) || NS_TEST_CPP.test(base)
  const hasContent = typeof opts.content === 'string'
  // 内容可用时以内容为准；否则只用"命名已明确"这一强信号，不做 tests/ 树内的猜测
  const isTest = hasContent ? looksLikeTestContent(opts.content, base) : namedTest

  if (namedTest && !NS_ROOT.test(r) && isTest) {
    return { code: 'test-outside-namespace', file: r,
      msg: `测试文件在 tests/ 命名空间之外：${r}（Go/Rust 同位置惯例除外）`,
      fix: '按 test-namespace 技能（e2e-suite:test-namespace）放置：移到 tests/<层级>/，层级选 unit/api/e2e/ui' }
  }
  if (NS_ROOT.test(r) && !NS_EXEMPT.test(r) && !namedTest && isTest) {
    return { code: 'test-will-not-be-discovered', file: r,
      msg: `tests/ 树内的文件含测试声明但命名不匹配 runner 发现规则：${r}——它永远不会被执行（假绿）`,
      fix: '按 test-namespace 技能改名：JS 用 *.test.*、Python 用 test_*.py；若它不是测试（mock/工厂/辅助），移到 tests/mocks、tests/factories 或 tests/harness/' }
  }
  return null
}

// 读文件内容供内容判定（读不到返回 null → 调用方退回路径判定）
function readSample(abs) {
  try {
    const st = fs.statSync(abs)
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return null
    return fs.readFileSync(abs, 'utf8')
  } catch { return null }
}

// 写时提示只对可能含测试声明的文本源码读内容——图片/压缩包/大文档不必整份读进内存
function readSampleIfSource(abs) {
  if (!NS_IMPL.test(path.extname(abs))) return null
  return readSample(abs)
}

export function isCodePath(rel) {
  const r = rel.replace(/\\/g, '/')
  const base = r.split('/').pop() || ''
  if (/^(tests?|src|lib|spec|pkg|cmd)\//i.test(r)) return true
  if (CODE_EXT.has(path.extname(base))) return true
  if (MANIFEST.has(base) || base.endsWith('.sln') || base.endsWith('.csproj')) return true
  return false
}

export function markEdit(projectRoot, filePath) {
  const st = stateFor(projectRoot)
  const abs = path.resolve(projectRoot, filePath)
  const rel = path.relative(projectRoot, abs).replace(/\\/g, '/')
  // 跨盘符时 path.relative 返回绝对路径（不以 .. 开头），必须显式排除，否则项目外改动也会触发跑测
  const inside = !path.isAbsolute(rel) && !rel.startsWith('..')
  if (inside && isCodePath(rel)) {
    fs.mkdirSync(st.stateDir, { recursive: true })
    fs.appendFileSync(st.markerPath, rel + '\n')
  }
  // 写时命名空间校验：读刚写完的文件内容做判定（路径不足以区分测试与普通文件）
  let nsWarning = null
  if (inside) {
    const content = readSampleIfSource(abs)
    nsWarning = content === null ? checkNamespace(rel) : checkNamespace(rel, { content })
  }
  return { marked: true, nsWarning }
}

// ── 失败名解析（各运行器输出格式不同，不能共用 jest 的符号行）───────────────
// 统一产出 { name, file? }；name 只取用例标识，剔除耗时/尾注，保证重跑可比较。
const stripAnsi = (s) => s.replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
const cleanName = (s) => s.replace(/\s*\(\d+(?:\.\d+)?\s*(?:ms|s|m|h)\)\s*$/i, '').trim()

function parseJest(out) {
  const names = [...out.matchAll(/^\s*(?:✕|×|✗|✖)\s+(.+)$/gm)].map(m => cleanName(m[1]))
  return names.filter(n => n && !/^failing tests?:?$/i.test(n)).map(n => ({ name: n }))
}
// pytest：`FAILED tests/test_a.py::test_a - assert 1 == 2`
// name 只取 file::test（稳定标识），断言消息单独放 message——消息里的数值/环境
// 每次都可能变，混进 name 会让同一条既有红被判成"新增失败"。
function parsePytest(out) {
  const seen = new Set()
  const rows = []
  for (const m of out.matchAll(/^FAILED\s+(\S+)(?:\s+-\s+(.*))?$/gm)) {
    const name = m[1]
    if (!seen.has(name)) { seen.add(name); rows.push({ name, file: m[1], ...(m[2] ? { message: m[2] } : {}) }) }
  }
  return rows
}
function parseCargo(out) {
  return [...out.matchAll(/^\s*test\s+(\S+)\s+\.\.\.\s+FAILED/gm)].map(m => ({ name: m[1] }))
}
function parseGo(out) {
  return [...out.matchAll(/--- FAIL:\s+(\S+)/g)].map(m => ({ name: m[1] }))
}
function parseDotnet(out) {
  return [...out.matchAll(/^\s*Failed\s+(\S+)/gim)].map(m => ({ name: m[1] }))
}
function parseUnitTests(out) {
  return [...out.matchAll(/^\[FAIL\]\s+(\S+)/gm)].map(m => ({ name: m[1] }))
}
// vitest：`FAIL  src/a.test.ts > suite > case`；`× case` 行在部分 reporter 出现
function parseVitest(out) {
  const rows = []
  const seen = new Set()
  for (const m of out.matchAll(/^\s*FAIL\s+(\S+)\s+>\s+(.+)$/gm)) {
    const name = `${m[1]} > ${m[2].trim()}`
    if (!seen.has(name)) { seen.add(name); rows.push({ name, file: m[1] }) }
  }
  if (rows.length) return rows
  return [...out.matchAll(/^\s*(?:×|✕)\s+(.+)$/gm)].map(m => ({ name: cleanName(m[1]) }))
}
// mocha：`  1) suite` + `  case:`；以及 `failing` 段的编号块。取最常见的缩进失败行
function parseMocha(out) {
  const rows = []
  const seen = new Set()
  for (const m of out.matchAll(/^\s{2,}\d+\)\s+(.+)$/gm)) {
    const name = cleanName(m[1])
    if (name && !seen.has(name)) { seen.add(name); rows.push({ name }) }
  }
  return rows
}
// 通用兜底：FAIL/FAILED/✕ 前缀行，仍解析不出就返回空（由签名比对兜底）
function parseGeneric(out) {
  const rows = []
  const seen = new Set()
  for (const m of out.matchAll(/^\s*(?:FAIL(?:ED)?|✕|✖|×)\s+(\S.*)$/gm)) {
    const name = cleanName(m[1])
    if (name && !seen.has(name)) { seen.add(name); rows.push({ name }) }
  }
  return rows
}

function testCount(out) {
  const matches = [...out.matchAll(/(?:^|[^\w])(\d+)\s+failed\b/gi)]
  return matches.length ? +matches.at(-1)[1] : null
}
function vitestFailCount(out) {
  const line = out.split(/\r?\n/).findLast(l => /^\s*Tests\s{2,}.*\d+/.test(l))
  const m = line && line.match(/(\d+)\s+failed\b/i)
  return m ? Number(m[1]) : testCount(out)
}
function jestFailCount(out) {
  const line = out.split(/\r?\n/).findLast(l => /^\s*Tests:\s+/.test(l))
  const m = line && line.match(/(\d+)\s+failed\b/i)
  return m ? Number(m[1]) : testCount(out)
}
function goFailCount(out) {
  const count = (out.match(/^---\s+FAIL:\s+\S+/gm) || []).length
  return count > 0 ? count : null
}
function dotnetFailCount(out) {
  const m = out.match(/Failed:\s*(\d+)/i) || out.match(/失败:\s*(\d+)/)
  return m ? Number(m[1]) : testCount(out)
}

export function detect(projectRoot, { allowEmpty = false } = {}) {
  const p = (f) => path.join(projectRoot, f)
  const read = (f) => { try { return fs.readFileSync(p(f), 'utf8') } catch { return '' } }
  const has = (f) => { try { return fs.existsSync(p(f)) } catch { return false } }
  const lsSafe = (d) => { try { return fs.readdirSync(d) } catch { return [] } }

  if (has('package.json')) {
    let pkg = {}
    try { pkg = JSON.parse(read('package.json')) } catch {}
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') ? 'bun' : 'npm'
    const script = pkg.scripts && typeof pkg.scripts.test === 'string' ? pkg.scripts.test : ''
    if (script && !/no tests? configured|no test specified|placeholder/i.test(script)) {
      // 按 test 脚本实际使用的运行器选解析器（原先一律套 jest，导致 node --test/vitest/mocha 全部失效）
      let runner = 'generic'
      if (/\bnode\s+--test\b|\bnode\s+-t\b/.test(script)) runner = 'node-test'
      else if (/\bjest\b/.test(script)) runner = 'jest'
      else if (/\bvitest\b/.test(script)) runner = 'vitest'
      else if (/\bmocha\b/.test(script)) runner = 'mocha'
      else if (has('jest.config.js') || has('jest.config.ts') || has('jest.config.cjs') || pkg.jest) runner = 'jest'
      else if (has('vitest.config.js') || has('vitest.config.ts') || has('vitest.config.mjs')) runner = 'vitest'
      else if (has('.mocharc.json') || has('.mocharc.js') || has('.mocharc.yml')) runner = 'mocha'
      const parser = { 'node-test': nodeFailures, jest: parseJest, vitest: parseVitest, mocha: parseMocha, generic: parseGeneric }[runner]
      // 仅宿主显式启用。存在生命周期脚本或自定义入口时始终使用包管理器。
      const native = process.env.E2E_SUITE_NODE_ENTRY === 'native' && pm === 'npm' &&
        script.trim() === 'node --test' && !pkg.scripts.pretest && !pkg.scripts.posttest &&
        !pkg.workspaces && !pkg.packageManager && !has('.npmrc') && !has('bun.lock') &&
        !has('node_modules/.bin/node') && !has('node_modules/.bin/node.cmd')
      return {
        runner,
        test: native ? {cmd:process.execPath,args:['--test']} :
          { cmd: pm, args: pm === 'npm' ? ['test', '--silent'] : ['run', 'test'] },
        parse: (o) => parser(stripAnsi(o)),
        failCount: runner === 'node-test' ? nodeFailCount : runner === 'vitest' ? vitestFailCount : runner === 'jest' ? jestFailCount : testCount,
      }
    }
  }
  if (/(^\s*pytest|python_requires.*pytest|\bpytest\b)/m.test(read('pyproject.toml')) || /\bpytest\b/.test(read('requirements.txt'))
      || has('pytest.ini') || has('tox.ini') || (has('setup.cfg') && /pytest/.test(read('setup.cfg')))) {
    let hasTests = has('tests')
    try { hasTests = hasTests || fs.readdirSync(projectRoot).some(f => f.startsWith('test_') && f.endsWith('.py')) } catch {}
    if (hasTests || allowEmpty) {
      return { runner: 'pytest', test: { cmd: 'python', args: ['-m', 'pytest', '-vv', '--no-header', '-rf'] },
        select: selectPytest(projectRoot),
        parse: (o) => parsePytest(stripAnsi(o)),
        failCount: testCount }
    }
  }
  if (has('Cargo.toml')) return { runner: 'cargo', test: { cmd: 'cargo', args: ['test'] },
    parse: (o) => parseCargo(stripAnsi(o)), failCount: testCount }
  if (has('go.mod')) return { runner: 'gotest', test: { cmd: 'go', args: ['test', './...'] },
    select: selectGo(projectRoot),
    parse: (o) => parseGo(stripAnsi(o)), failCount: goFailCount }
  const sln = lsSafe(projectRoot).find(f => f.endsWith('.sln'))
  if (sln) return { runner: 'dotnet', test: { cmd: 'dotnet', args: ['test', sln, '--nologo', '-v', 'q'] },
    parse: (o) => parseDotnet(stripAnsi(o)), failCount: dotnetFailCount }
  const csproj = lsSafe(projectRoot).find(f => f.endsWith('.csproj') && /Microsoft\.NET\.Test\.Sdk|xunit|nunit|MSTest/i.test(read(f)))
  if (csproj) return { runner: 'dotnet', test: { cmd: 'dotnet', args: ['test', csproj, '--nologo', '-v', 'q'] },
    parse: (o) => parseDotnet(stripAnsi(o)), failCount: dotnetFailCount }
  if (has('CMakeLists.txt') && has('build') && /add_executable\(\s*unit_tests/.test(read('CMakeLists.txt'))) {
    let cmakeBin = 'cmake'
    try {
      const m = read(path.join('build', 'CMakeCache.txt')).match(/^CMAKE_COMMAND:INTERNAL=(.+)$/m)
      if (m) cmakeBin = m[1].replace(/\r/g, '').trim()
    } catch {}
    const exeCandidates = ['build/Release/unit_tests.exe', 'build/Debug/unit_tests.exe', 'build/unit_tests']
      .map(x => p(x)).filter(x => fs.existsSync(x))
    if (exeCandidates.length) {
      return { runner: 'unit_tests_ex',
        build: [{ cmd: cmakeBin, args: ['--build', 'build', '--target', 'unit_tests', '--config', 'Release'], timeout: 360_000 }],
        test: { cmd: exeCandidates[0], args: [], timeout: 240_000 },
        parse: (o) => parseUnitTests(stripAnsi(o)), failCount: testCount }
    }
  }
  const mk = read('Makefile') || read('makefile')
  if (/^test\s*:/m.test(mk)) return { runner: 'make', test: { cmd: 'make', args: ['test'] },
    parse: (o) => parseGeneric(stripAnsi(o)), failCount: testCount }
  return null
}

// ── TIA 影响面选择（Datadog/mabl 口径：只跑受影响；映射不全 → 安全侧全量，只多跑不漏跑）──
// 脏文件为空 → 返回 null（调用方退回全量）。映射失败/共享面命中 → null（全量）。
function selectPytest(projectRoot) {
  // 递归收集 tests/ 树下的测试文件（支持 tests/unit/、tests/api/ 等分层命名空间）
  const testIndex = (() => {
    const index = new Map()   // test_<module>.py 文件名 → 相对路径
    const walk = (dir, depth) => {
      if (depth > 6) return
      let entries = []
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (e.name === 'node_modules' || e.name === '.git' || e.name === '__pycache__') continue
        const full = path.join(dir, e.name)
        if (e.isDirectory()) { walk(full, depth + 1); continue }
        if (!/^(test_.*|.*_test)\.py$/.test(e.name)) continue
        const rel = path.relative(projectRoot, full).replace(/\\/g, '/')
        if (!index.has(e.name)) index.set(e.name, [])
        index.get(e.name).push(rel)
      }
    }
    for (const d of ['tests', 'test']) walk(path.join(projectRoot, d), 0)
    return index
  })()

  return (_root, dirtyFiles) => {
    if (!dirtyFiles || !dirtyFiles.length) return null
    const targets = new Set()
    const testDirs = ['tests', 'test']
    for (const f of dirtyFiles) {
      const base = f.split('/').pop() || ''
      if (base === 'conftest.py' || base === '__init__.py' || (NS_TEST_PY.test(base) && !fs.existsSync(path.join(projectRoot, f)))) return null
      if (NS_TEST_PY.test(base)) { targets.add(f); continue }
      if (!base.endsWith('.py') || testDirs.includes(f.split('/')[0])) return null
      const stem = base.slice(0, -3)
      const found = ['test_' + stem + '.py', stem + '_test.py'].flatMap(name => testIndex.get(name) || [])
      if (!found.length) return null
      for (const file of found) targets.add(file)
    }
    if (!targets.size) return null
    return { args: ['-m', 'pytest', '-vv', '--no-header', '-rf', ...[...targets].sort()], note: `${targets.size} 个映射目标` }
  }
}
function selectGo(projectRoot) {
  return (_root, dirtyFiles) => {
    if (!dirtyFiles || !dirtyFiles.length) return null
    const pkgs = new Set()
    for (const f of dirtyFiles) {
      if (/\.go$/.test(f) && !f.startsWith('vendor/')) pkgs.add('./' + (f.split('/').slice(0, -1).join('/') || '.'))
      else return null // 非 .go 改动（go.mod/配置）→ 全量
    }
    if (!pkgs.size) return null
    return { args: ['test', ...[...pkgs].map(x => x === './.' ? './' : x).sort()], note: `${pkgs.size} 个包` }
  }
}

function applyL5SelectionRules(projectRoot, dirtyFiles, plan, selected) {
  const rules = activeSelectionRules(projectRoot)
  if (!rules.length || !dirtyFiles.length) return selected
  const matched = rules.filter(r => r.module === '.' || dirtyFiles.some(f => f === r.module || f.startsWith(r.module + '/')))
  if (!matched.length) return selected
  const extraTargets = [...new Set(matched.flatMap(r => Array.isArray(r.targets) ? r.targets : []))]
  if (!extraTargets.length || extraTargets.some(f => !fs.existsSync(path.join(projectRoot, f)))) return null
  if (plan.runner === 'pytest') {
    const baseTargets = selected ? selected.args.slice(plan.test.args.length) : null
    if (!baseTargets) {
      const covered = dirtyFiles.every(f => {
        const base = f.split('/').pop() || ''
        if (base === 'conftest.py' || base === '__init__.py') return false
        return NS_TEST_PY.test(base) || matched.some(r => r.module === '.' || f === r.module || f.startsWith(r.module + '/'))
      })
      if (!covered) return null
    }
    const allTargets = [...new Set([...(baseTargets || []), ...dirtyFiles.filter(f => NS_TEST_PY.test(f.split('/').pop() || '') && fs.existsSync(path.join(projectRoot, f))), ...extraTargets])].sort()
    return { args: ['-m', 'pytest', '-vv', '--no-header', '-rf', ...allTargets], targets: allTargets, note: `${allTargets.length} 个目标（含 L5 规则）` }
  }
  if (plan.runner === 'node-test' && !selected) {
    try {
      const { scripts } = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
      if (scripts?.test?.trim() !== 'node --test' || scripts.pretest || scripts.posttest) return null
    } catch { return null }
    const covered = dirtyFiles.every(f => {
      const base = f.split('/').pop() || ''
      if (base === 'package.json' || /config|lock/.test(base)) return false
      return NS_TEST_JS.test(base) || matched.some(r => r.module === '.' || f === r.module || f.startsWith(r.module + '/'))
    })
    if (!covered) return null
    const allTargets = [...new Set([...dirtyFiles.filter(f => NS_TEST_JS.test(f.split('/').pop() || '') && fs.existsSync(path.join(projectRoot, f))), ...extraTargets])].sort()
    return { cmd: process.execPath, args: ['--test', ...allTargets.map(f => './' + f)], targets: allTargets, note: `${allTargets.length} 个目标（含 L5 规则）` }
  }
  return selected
}

const sig = (s) => crypto.createHash('sha1').update(s).digest('hex')

// ── 基线 ────────────────────────────────────────────────────────────────
// 字段：failing（归一化失败名）、count、partial（是否由 TIA 子集跑测建立）、scope（子集目标）、
//       failedCount（测试器报告的失败数，用于识别"解析不全"）、signature（输出签名）。
function loadBaseline(st) { try { return JSON.parse(fs.readFileSync(st.baselinePath, 'utf8')) } catch { return null } }
function saveBaseline(st, projectRoot, extra) {
  fs.mkdirSync(st.stateDir, { recursive: true })
  fs.writeFileSync(st.baselinePath, JSON.stringify({
    at: new Date().toISOString(), project: projectRoot,
    failing: extra.failing || [], count: (extra.failing || []).length,
    partial: !!extra.partial, scope: extra.scope || null,
    buildOnly: !!extra.buildOnly,
    failedCount: extra.failedCount ?? null, signature: extra.signature || null,
  }, null, 2))
}

// ── 抖动隔离（QAPractices 口径的 hook 场景简化版）──────────────
// 结构 { [testName]: { flakyHits, greenStreak, quarantinedAt } }
// 规则：基线外新增失败 → 重跑一次；翻绿 = 一次 flakyHit；flakyHits ≥ 2 → 隔离（不拦，登记可见）。
//       隔离期每遇到一次"全绿回合"greenStreak+1；≥10 出隔离（Reintegrate）。重跑仍红 = 真回归，照常打回。
const FLAKY_HITS_TO_QUARANTINE = 2
const REINTEGRATE_GREEN_STREAK = 10
function loadQuarantine(st) { try { return JSON.parse(fs.readFileSync(st.quarantinePath, 'utf8')) } catch { return {} } }
function saveQuarantine(st, q) {
  fs.mkdirSync(st.stateDir, { recursive: true })
  fs.writeFileSync(st.quarantinePath, JSON.stringify(q, null, 2))
}
function quarantinedNames(q) { return Object.keys(q).filter(k => q[k].quarantinedAt) }

export function runStep(projectRoot, s) {
  const isCmdShell = process.platform === 'win32' && /^(npm|pnpm|yarn|bun|npx)$/.test(s.cmd)
  const opts = {
    cwd: projectRoot, timeout: s.timeout || 300_000, encoding: 'utf8', windowsHide: true,
    // 测试输出可能很大（失败堆栈/verbose reporter）；默认 1MB 会 ENOBUFS，被误判成"工具缺失"
    maxBuffer: 64 * 1024 * 1024,
  }
  opts.env = { ...process.env, ...s.env }
  // 嵌套 node --test 不能继承外层测试进程标识，否则子运行器可能直接跳过。
  delete opts.env.NODE_TEST_CONTEXT
  if (isCmdShell) {
    const args = (s.args || []).map(a => /\s/.test(a) ? JSON.stringify(a) : a)
    return spawnSync([s.cmd, ...args].join(' '), { ...opts, shell: true })
  }
  return spawnSync(s.cmd, s.args || [], opts)
}

// spawnSync 的 error 覆盖 ENOENT/ETIMEDOUT/ENOBUFS/EACCES——只有 ENOENT 才是"工具没装"
function spawnFailure(r) {
  if (!r.error) return null
  const code = r.error.code || ''
  if (code === 'ENOENT') return { kind: 'tool-missing', message: `命令不存在（${code}）` }
  if (code === 'ETIMEDOUT') return { kind: 'timeout', message: '执行超时' }
  if (code === 'ENOBUFS') return { kind: 'output-overflow', message: '输出超出缓冲上限' }
  return { kind: 'spawn-error', message: `${code || 'unknown'}: ${r.error.message || r.error}` }
}

// -z 保留中文、空格等路径，限制到当前项目。与写时标记合并，覆盖外部新增文件。
function gitChanges(projectRoot, context) {
  if (process.env.TEST_GATE_GIT_CHECK === '0') return []
  const r = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', '.'],
    { cwd: projectRoot, encoding: 'utf8', timeout: 10_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  if (r.error || r.status !== 0) return []
  const rows = r.stdout.split('\0').filter(Boolean)
  if (!rows.length) return []
  // 有修改时一次解析模块前缀和提交。只识别最后一行的完整对象名，保留目录名里的空白。
  const options = { cwd: projectRoot, encoding: 'utf8', timeout: 10_000, windowsHide: true }
  const meta = spawnSync('git', ['rev-parse', '--show-prefix', '--verify', 'HEAD'], options)
  const match = meta.status === 0 && /\r?\n([a-f0-9]{40}|[a-f0-9]{64})\r?\n$/.exec(meta.stdout)
  let prefix
  if (match) {
    prefix = meta.stdout.slice(0, match.index)
    context.commit = match[1]
  } else {
    prefix = spawnSync('git', ['rev-parse', '--show-prefix'], options).stdout?.replace(/\r?\n$/, '') || ''
  }
  return rows.map(row => row.slice(3)).filter(f => f.startsWith(prefix)).map(f => f.slice(prefix.length)).filter(isCodePath)
}

function headRevision(root) {
  if (process.env.TEST_GATE_GIT_CHECK === '0') return null
  const git = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: root, encoding: 'utf8', timeout: 2000, windowsHide: true,
  })
  return git.status === 0 ? git.stdout.trim() : null
}

function dirtyPaths(root, st, context) {
  let marked = []
  try { marked = fs.readFileSync(st.markerPath, 'utf8').split('\n').filter(Boolean) } catch {}
  return [...new Set([...marked, ...gitChanges(root, context)])]
}

function expectedTests(root, files, runner) {
  if (!['node-test', 'pytest', 'vitest', 'jest'].includes(runner)) return []
  return files.filter(f => {
    const name = path.basename(f)
    if (!(runner === 'pytest' ? name.endsWith('.py') : /\.[cm]?[jt]sx?$/i.test(name))) return false
    if (NS_EXEMPT.test(f) || (!NS_ROOT.test(f) && !NS_TEST_PY.test(name) && !NS_TEST_JS.test(name))) return false
    const text = readSampleIfSource(path.join(root, f))
    return text !== null && looksLikeTestContent(text, name)
  })
}

// 只承认有 HEAD、工作树与暂存区均干净的显式准备。获取失败不能解释成干净。
function cleanRevision(root, st) {
  if (fs.existsSync(st.markerPath)) return null
  const head = headRevision(root)
  if (!head) return null
  const g = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'],
    { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 5000 })
  return g.status === 0 && g.stdout === '' ? head : null
}

function hasAncestor(root, before, current) {
  if (!current || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(before)) return false
  if (current === before) return true
  return spawnSync('git', ['merge-base', '--is-ancestor', before, current],
    { cwd: root, windowsHide: true, timeout: 3000 }).status === 0
}

function riskReason(files) {
  if (files.some(f => MANIFEST.has(path.basename(f)) || /(^|\/)(?:conftest\.py|__init__\.py|[^/]+\.config\.[^/]+)$/.test(f))) return 'shared-config'
  if (files.some(f => /(^|\/)(shared|common|fixtures|harness|helpers|testdata|mocks)\//i.test(f))) return 'shared-code'
  if (files.length > 20) return 'large-change'
  return null
}

// 判定与测试结果分离。CI 不接受失败、不改变本地基线。
export function runGate(projectRoot, options = {}) {
  const workspace = options.workspace || projectRoot
  const session = options.session || hostSession()
  let config
  try { config = settingsFor(workspace, session, options.once) }
  catch (error) {
    return { decision: 'unevaluated', reason: 'invalid-settings', testResult: 'unknown', scope: 'none',
      messages: [error.message] }
  }
  const { values, sources, revision, capabilities } = config
  const delivery = !options.taskId && !options.prepare && !options.ci && !options.feedbackOnly &&
    (options.delivery === true || (!options.force && values.deliveryMode === 'adaptive'))
  const strict = delivery || options.ci || !!options.taskId || values.profile === 'strict'
  const policy = { values, sources, revision, capabilities, strict: !!strict,
    budgetMs: options.ci ? null : values.foregroundBudgetMs }
  if (!options.prepare && !options.force && !options.ci && !capabilities.automatic) {
    return { decision: 'pass', reason: 'automation-disabled', testResult: 'not-run', scope: 'none', policy }
  }
  const started = Date.now()
  const attempts = []
  const deadline = started + (policy.budgetMs ?? Infinity)
  const context = { ...options, commit: undefined, delivery, strict, policy, attempts, deadline, layers: config.layers }
  if (options.prepare) {
    context.full = context.force = true
    if (options.ci || typeof (options.requirement ?? '') !== 'string' || (options.requirement || '').length > 500) {
      return { decision: 'unevaluated', reason: 'invalid-preparation', testResult: 'not-run', scope: 'none',
        messages: ['请在开发环境准备基线，需求说明最多 500 字'] }
    }
  }
  const result = evaluateGate(projectRoot, context)
  if (context.schedule?.delivery?.status === 'checking') {
    Object.assign(context.schedule.delivery,{status:'unconfirmed',reason:result.reason})
  }
  result.policy = policy
  result.schedule = context.schedule
  result.pending = result.decision === 'unevaluated' && !options.prepare
  const protectedBy = context.protection
  if (protectedBy) {
    const { id, commit, at, requirement, total, failing } = protectedBy
    result.protection = { id, commit, at, requirement, total, failing }
  }
  if (!['skip-dirty-check', 'clean-turn'].includes(result.reason)) {
    const { decision, reason, runner, scope, testResult, evidence, failing, fresh } = result
    const module = path.relative(workspace, projectRoot) || '.'
    try {
      // 仅合并相邻相同问题的提示。每次仍重新执行，重复硬拦截保留原退出码和独立证据。
      if (!context.force && !options.ci && (decision !== 'pass' || testResult === 'failed')) {
        result.issue = sig(JSON.stringify([module, runner, reason, context.commit, policy.values,
          [...(context.changedFiles || [])].sort(), [...(failing || fresh || [])].sort(), evidence?.missing]))
        const previous = listRuns(workspace, { limit: 1 }).items[0]
        if (previous?.issue === result.issue) result.repeatOf = previous.id
      }
      const runData = { runner, decision, reason, scope, testResult, evidence,
        failing, fresh, policy, attempts, changedFiles: context.changedFiles, commit: context.commit,
        module, protection: result.protection, schedule: result.schedule, pending: result.pending,
        issue: result.issue, repeatOf: result.repeatOf, missingCases: result.missingCases, changedAssertions:result.changedAssertions, assetChanges:result.assetChanges, parentRunId: options.parentRunId,
        taskId: options.taskId, passed: result.passed, methodEvidence: result.methodEvidence,
        durationMs: Date.now() - started, trigger: options.taskId ? 'task' : options.parentRunId ? 'background' : options.prepare ? 'prepare'
          : options.ci ? 'ci' : options.force ? 'manual' : 'stop' }
      const run = measure('recordMs', () => appendRun(workspace, session, runData))
      result.runId = run.id
      if (context.clearMarker) context.clearMarker()
    } catch (error) {
      result.messages = [...(result.messages || []), '运行历史保存失败：' + error.message]
    }
  }
  return result
}

function evaluateGate(projectRoot, context) {
  const { skipDirtyCheck = false, force = false, ci = false, full = false,
    plan: injectedPlan, strict, policy, deadline, attempts } = context
  const st = stateFor(projectRoot)
  function executeStep(step, env) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { error: { code: 'ETIMEDOUT' }, status: null }
    return measure('runnerMs', () => runStep(projectRoot, { ...step, env: { ...step.env, ...env },
      timeout: Math.min(step.timeout || 300000, remaining) }))
  }
  let nsWarnings = [], selection = null, evidence = null
  const R = (decision, reason, extra = {}) => {
    const testResult = ['no-test-stack', 'skip-dirty-check', 'clean-turn', 'build-failed-first', 'build-failed'].includes(reason) ? 'not-run'
      : reason === 'baseline-unknown' ? 'failed' : decision === 'unevaluated' ? 'unknown'
      : reason === 'green' || reason === 'subset-green' ? 'passed'
      : reason === 'flaky-rerun-clear' ? 'flaky' : 'failed'
    const scope = !evidence ? 'none' : selection ? 'subset' : 'full'
    const result = { decision, reason, testResult, scope, ...extra,
      ...(evidence ? { evidence } : {}), ...(nsWarnings.length ? { nsWarnings } : {}) }
    if (extra.runner && !ci) {
      try {
        fs.mkdirSync(st.stateDir, { recursive: true })
        fs.writeFileSync(st.lastRunPath, JSON.stringify({ at: new Date().toISOString(), runner: extra.runner,
          decision, reason, testResult, scope }))
      } catch (e) { log(st, '无法保存最近运行：' + e.message) }
    }
    return result
  }
  // 延迟至记录落盘后清理，保留测试运行期间追加的改动。
  let marker
  try { marker = fs.readFileSync(st.markerPath, 'utf8') } catch {}
  const clearMarker = () => {
    if (marker === undefined) return
    context.clearMarker = () => {
      try {
        if (fs.readFileSync(st.markerPath, 'utf8') === marker) fs.unlinkSync(st.markerPath)
      } catch { /* 其他进程已处理 */ }
    }
  }

  if (skipDirtyCheck && !strict && !context.prepare) return R('pass', 'skip-dirty-check')
  const dirtyFiles = dirtyPaths(projectRoot, st, context)
  context.changedFiles = dirtyFiles
  if (!ci && !force && !dirtyFiles.length && !context.delivery) return R('pass', 'clean-turn')
  context.commit ??= headRevision(projectRoot)
  const plan = injectedPlan || detect(projectRoot, { allowEmpty: !!context.bootstrap })
  const risk = riskReason(dirtyFiles)
  context.schedule = { risk: risk ? 'high' : 'normal', reason: context.prepare ? 'prepare' : strict ? 'strict'
    : full || policy.values.testScope === 'full' ? 'full-requested' : risk || 'unmapped' }
  try { context.protection = protectionFor(projectRoot) }
  catch (error) { return R('unevaluated', 'invalid-protection', { messages: [error.message] }) }
  const protection = context.protection
  if (context.delivery) {
    const check = inspectDelivery(projectRoot, protection, context.commit, risk)
    if (!force && !dirtyFiles.length && ['no-current-delta','docs-only'].includes(check.issue)) return R('pass','clean-turn')
    context.check = check
    context.schedule.delivery = check.issue
      ? { status:'escalated', reason:check.issue, file:check.file }
      : { status:'checking', digest:check.digest, file:check.file, added:check.files }
  }
  policy.capabilities = available(policy.values, !!plan, !!protection && protection.runner === plan?.runner, context.layers)
  const bootstrap = context.taskId && context.bootstrap && !protection && context.baselineId === null
  if (context.taskId && !bootstrap && (!protection || protection.id !== context.baselineId)) {
    return R('unevaluated', 'task-baseline-changed')
  }
  if (context.prepare) {
    if (protection) return R('unevaluated', 'already-prepared', { messages: ['已有保护基线，未覆盖。'] })
    if (!context.commit || cleanRevision(projectRoot, st) !== context.commit) {
      return R('unevaluated', 'clean-revision-required', { messages: ['需要干净的 Git 提交且无待检查改动，未建立修改前基线。'] })
    }
    if (!['node-test', 'pytest', 'vitest', 'jest'].includes(plan?.runner)) return R('unevaluated', 'unsupported-protection',
      { messages: ['当前支持有用例证据的 Node、pytest、Vitest 与 Jest 修改前基线。'] })
  }
  if (protection && !hasAncestor(projectRoot, protection.commit, context.commit)) return R('unevaluated', 'unrelated-baseline',
    { messages: ['无法确认保护基线属于当前提交的历史，请核对分支和 Git 历史。'] })
  if (protection && plan?.runner !== protection.runner) return R('unevaluated', 'runner-changed',
    { messages: ['测试入口已变化，无法对照修改前证据。'] })
  if (!plan) {
    if (!ci) clearMarker()
    return R(strict ? 'unevaluated' : 'pass', 'no-test-stack')
  }
  log(st, `${force ? 'RUN' : 'STOP'} 门禁启动 runner=${plan.runner} root=${projectRoot}`)

  for (const b of plan.build || []) {
    const r = executeStep(b)
    attempts.push({ stage: 'build', status: r.status, error: r.error?.code })
    const fail = spawnFailure(r)
    if (fail) {
      log(st, `构建器不可用(${b.cmd}): ${fail.message} — unevaluated`)
      return R('unevaluated', fail.kind === 'timeout' ? 'build-timeout' : 'build-tool-missing', { runner: plan.runner,
        messages: [`构建器不可用（${fail.message}），本次无法评估测试状态`] })
    }
    if (r.status !== 0) {
      const base0 = loadBaseline(st)
      const tail = ((r.stderr || '') + (r.stdout || '')).slice(-3000)
      // 首红登记、之后打回——与测试基线同一生命周期。原实现"首放"但从不登记，
      // 导致构建永远失败的项目每回合都命中"首次"分支、永久放行。
      // 脏标记保留：构建红不因"本回合没再改文件"而变成 clean-turn 放行。
      if (!strict && !base0 && !protection && !fs.existsSync(st.everGreenPath)) {
        if (dirtyFiles.length) return R('unevaluated', 'build-baseline-unknown', { runner: plan.runner, tail,
          messages: ['修改前构建状态未知，未将本次失败登记为历史失败。'] })
        saveBaseline(st, projectRoot, { failing: [], buildOnly: true, signature: sig(String(r.status)) })
        log(st, '构建失败（首红）— 登记构建基线并放行一次，后续构建失败将打回')
        return R('pass', 'build-failed-first', { runner: plan.runner,
          messages: ['构建失败（首次）已登记为已知状态；再次构建失败将打回，修复后基线自动清除'],
          tail })
      }
      log(st, '构建失败 — 打回')
      return R('block', 'build-failed', { runner: plan.runner, tail })
    }
  }
  // 构建成功：构建基线作废（否则测试红会被当成"新增"而无法建立测试基线）
  if (!strict && loadBaseline(st)?.buildOnly) {
    try { fs.unlinkSync(st.baselinePath) } catch {}
  }

  const expected = expectedTests(projectRoot, dirtyFiles, plan.runner)
  if (policy.values.namespaceWarnings) nsWarnings = [...new Set(dirtyFiles.map(f => {
    const content = readSampleIfSource(path.join(projectRoot, f))
    return content === null ? checkNamespace(f) : checkNamespace(f, { content })
  }).filter(Boolean))]
  if (nsWarnings.length) log(st, `命名空间警告 ${nsWarnings.length} 条：${nsWarnings.map(w => w.code).join(',')}`)

  // TIA：pytest/go 能把脏文件映射到测试目标；叠加已验证的 L5 选测规则；映射不全 → 安全侧全量（只多跑不漏跑）
  let testStep = plan.test
  const baseSelected = !context.feedbackOnly && context.schedule.reason === 'unmapped' && plan.select ? plan.select(projectRoot, dirtyFiles) : null
  const selected = !context.feedbackOnly && context.schedule.reason === 'unmapped'
    ? applyL5SelectionRules(projectRoot, dirtyFiles, plan, baseSelected) : baseSelected
  if (selected && selected.args) {
    context.schedule.reason = 'affected'
    testStep = { ...plan.test, ...(selected.cmd ? { cmd: selected.cmd } : {}), args: selected.args }
    selection = selected
    log(st, `TIA 选择跑测：${selected.note}`)
  }

  // 首跑、补全和重跑使用相同的执行证据与异常检查。
  function attempt(step) {
    const execute = env => executeStep(step, (context.prepare || context.taskId) && plan.runner === 'pytest' ? { PYTHONDONTWRITEBYTECODE: '1', ...env } : env)
    const result = observeMethods(plan.runner, context.check?.targets || context.methods, env => plan.runner === 'node-test'
      ? observeNode(extra => execute({ ...env, ...extra })) : execute(env), context.check?.testFiles)
    const out = (result.stdout || '') + '\n' + (result.stderr || '')
    const failure = spawnFailure(result)
    const targets = context.check?.files ? [...new Set([...expected,...context.check.files])] : expected
    const { evidence: observed, issue } = checkEvidence(projectRoot, plan.runner, result, out, selection?.targets || targets)
    evidence = observed
    const names = [...new Set((plan.parse?.(out) || []).map(x => x.name))]
    const failedCount = plan.failCount?.(out) ?? null
    const parseIncomplete = failedCount !== null && failedCount > names.length
    const toolError = failure || result.signal || result.status === null ||
      (plan.runner === 'pytest' && [2, 3, 4].includes(result.status))
    const problem = failure?.kind === 'timeout' ? 'test-timeout' : failure ? 'test-tool-missing' : toolError ? 'runner-error' : issue ||
      (result.status === 0 && (names.length || failedCount > 0) ? 'inconsistent-result' : null)
    if (result.timing?.startupMs != null) {
      for (const key of ['startupMs','workersMs','drainMs']) count(key,result.timing[key])
    }
    attempts.push({ stage: 'test', scope: selection ? 'subset' : 'full', status: result.status,
      ...(result.timing ? {timing:result.timing,entry:step.cmd===process.execPath?'node':step.cmd} : {}),
      problem, evidence: observed, failing: names,
      targets: selection && ['pytest', 'gotest', 'node-test'].includes(plan.runner)
        ? (selection.targets || selection.args.slice(plan.runner === 'gotest' ? 1 : plan.test.args.length)) : undefined })
    return { result, out, names, failedCount, parseIncomplete, problem, message: failure?.message }
  }
  const unknown = (run, reason = run.problem) => R('unevaluated', reason, {
    runner: plan.runner, tail: run.out.slice(-3000),
    messages: [run.message || '无法确认测试结果（' + reason + '）' +
      (evidence.missing.length ? '，缺少执行证据：' + evidence.missing.join(', ') : '')] })
  const baseBefore = protection || loadBaseline(st)
  const incomplete = !baseBefore || baseBefore.partial || !baseBefore.failing?.length
  if (context.feedbackOnly && context.schedule.reason === 'unmapped' && plan.runner === 'node-test' &&
      ['npm',process.execPath].includes(plan.test.cmd) && !context.taskId && !ci && !context.prepare && !injectedPlan) {
    const targets = nodeTargets(projectRoot, dirtyFiles)
    if (targets?.length) {
      selection = { targets }
      const preview = attempt({cmd:process.execPath,args:['--test', ...targets.map(f=>'./'+f)]})
      attempts.at(-1).targets = targets
      if (!preview.problem && preview.result.status === 0 && evidence.total > 0 && !evidence.skipped && !evidence.missing.length) {
        context.schedule.reason = 'development-feedback'
        return R('unevaluated','feedback-only',{ runner:plan.runner, targets,
          messages:['关联测试通过，尚未全量验证。请用 task_verify 或正常项目运行完成验收。'] })
      }
      selection = null
      context.schedule.reason = 'subset-fallback'
    }
  }
  let run = attempt(testStep)
  if (context.check?.issue === 'frozen-test') {
    return R('block','frozen-test',{runner:plan.runner,
      testResult:run.problem?'unknown':run.result.status===0?'passed':'failed',failing:run.names,
      messages:['受保护测试发生变化，请保留原测试并在独立文件补测。']})
  }
  if (run.problem) return unknown(run)
  if (selection && run.result.status !== 0 && incomplete) {
    log(st, '子集红且基线不完整，回退全量')
    context.schedule.reason = 'subset-fallback'
    selection = null
    testStep = plan.test
    run = attempt(testStep)
    if (run.problem) return unknown(run)
  }
  const { result: t, out, names, failedCount, parseIncomplete } = run
  if (context.prepare) {
    if (t.status !== 0 && (!names.length || parseIncomplete)) return unknown(run, 'unparsable')
    if (cleanRevision(projectRoot, st) !== context.commit) return unknown(run, 'workspace-changed')
    const cases = [...new Set([...passedNames(plan.runner, out), ...names])]
    if (!evidence.total || cases.length !== evidence.total - evidence.skipped) return unknown(run, 'incomplete-case-evidence')
    const prior = loadBaseline(st)
    if (names.length && (strict || fs.existsSync(st.everGreenPath) || (prior && names.some(n => !prior.failing?.includes(n))))) {
      return R('block', 'prepare-failures', { runner: plan.runner, failing: names, messages: ['现有保护策略拒绝吸收本次失败。'] })
    }
    try {
      publishProtection(projectRoot, { commit: context.commit, runner: plan.runner, requirement: context.requirement || '',
        cases, failing: names, total: evidence.total, skipped: evidence.skipped,
        assertions:baselineAssertions(projectRoot,passedNames(plan.runner,out)) })
      context.protection = protectionFor(projectRoot)
    } catch (error) { return R('unevaluated', 'prepare-conflict', { messages: [error.message] }) }
    return R('pass', names.length ? 'prepared-failures' : 'green', { runner: plan.runner, failing: names,
      messages: ['已建立修改前基线，记录 ' + cases.length + ' 项，失败 ' + names.length + ' 项。'] })
  }
  let inherited=[]
  const assertions=[...(protection?.assertions || [])]
  if (protection) {
    try { inherited=inheritedCoverage(projectRoot,protection,context.commit,assertions,context.recovered) }
    catch { return R('unevaluated','coverage-unavailable',{messages:['无法核对跨轮保护记录，请检查提交历史和本地记录。']}) }
  }
  function coverageProblem(attempted) {
    if (!protection && !bootstrap) return null
    const passed = passedNames(plan.runner, attempted.out)
    const seen = new Set([...passed, ...attempted.names])
    const selectedFiles = selection && new Set(selection.targets || selection.args.slice(plan.test.args.length))
    const all=bootstrap ? [] : [...new Set([...protection.cases,...inherited])]
    const required=!selection ? all : all.filter(name=>selectedFiles.has(name.split('::')[0]))
    const missingCases = required.filter(name => !seen.has(name))
    if (missingCases.length || evidence.total == null || (protection && !selection && evidence.total - evidence.skipped < protection.total - protection.skipped)) {
      return R('unevaluated', 'coverage-reduced', { runner: plan.runner, missingCases, failing: attempted.names,
        messages: ['受保护用例缺失或跳过，无法完成验证：' + missingCases.slice(0, 6).join(', ')] })
    }
    if (attempted.names.some(n => passed.has(n)) || seen.size !== evidence.total - evidence.skipped) {
      return unknown(attempted, 'ambiguous-test-identity')
    }
    return null
  }
  const coverage = coverageProblem(run)
  if (coverage) return coverage
  // 完整入口仍须报告实际回归，旧断言变化只在没有新增失败时要求复核。
  if (!selection && assertions.length && (t.status===0 ||
      (!parseIncomplete && names.length && names.every(n=>protection.failing.includes(n))))) {
    const assetChanges=[]
    const changed=changedAssertions(projectRoot,assertions,protection.commit,assetChanges)
    if (changed.length) return R('unevaluated','assertion-review',{
      runner:plan.runner,changedAssertions:changed,assetChanges,failing:names,testResult:t.status===0?'passed':'failed',
      messages:['旧测试的断言、输入范围、入口或位置发生变化，请核对原预期。未确认等价：'+changed.slice(0,5).join(', ')]})
  }
  if (context.delivery && t.status === 0) {
    const check = context.check
    const issue = deliveryResult(projectRoot, check, passedNames(plan.runner,out), evidence,t.methodEvidence)
    const info = context.schedule.delivery
    if (issue) {
      Object.assign(info,{status:'escalated',reason:issue})
      const hard = issue === 'new-test-required'
      const message = hard ? '请新增独立测试文件并直接引用本轮实现，再完整验证。'
        : issue === 'missing-call-evidence' ? '未确认新增测试实际调用本轮实现，请检查测试或改用完整任务验收。'
        : '轻量交付证据不足，请使用完整任务流程核对需求与保护范围。'
      return R(hard?'block':'unevaluated',issue,{runner:plan.runner,testResult:'passed',messages:[message],methodEvidence:t.methodEvidence})
    }
    info.status = 'checked'
    info.called = t.methodEvidence.methods.filter(m=>m.calls>0).map(m=>m.id)
  }
  if (protection && !selection && !ci && !context.taskId && !parseIncomplete && (t.status === 0 || names.length)) {
    recordRecoveries(projectRoot, protection, passedNames(plan.runner, out))
  }
  if (strict) {
    const taskEvidence = context.taskId || context.delivery ? { passed: [...passedNames(plan.runner, out)], methodEvidence: t.methodEvidence } : {}
    if (t.status === 0) {
      if (!ci && !context.taskId) clearMarker()
      return R('pass', 'green', { runner: plan.runner, ...taskEvidence,
        ...(context.delivery ? { messages:['项目补测与完整回归通过，业务需求仍以任务验收为准。'] } : {}) })
    }
    if (!names.length || parseIncomplete) return unknown(run, 'unparsable')
    return R('block', ci ? 'ci-failures' : 'strict-failures', {
      runner: plan.runner, failing: names, ...taskEvidence, tail: out.slice(-3000),
      ...(context.taskId ? { failureOutput: out.length<=65536 ? out : out.slice(0,32768)+'\n=== truncated ===\n'+out.slice(-32768) } : {})
    })
  }
  const q = loadQuarantine(st)

  // 全绿
  if (t.status === 0) {
    clearMarker()
    // TIA 子集绿 ≠ 全量绿：未跑的用例状态未知，基线一律不动、也不写绿史。
    // （子集覆盖范围无法从失败名单反推——基线项可能恰好落在未跑的用例里。）
    if (selection) {
      const kept = (protection?.failing || loadBaseline(st)?.failing || []).length
      log(st, `TIA 子集全绿（${selection.note}）— 基线保留 ${kept} 项，不写绿史`)
      return R('pass', 'subset-green', { runner: plan.runner,
        messages: [`子集跑测全绿（${selection.note}）；基线保留 ${kept} 项，未建立绿史（全量绿才收紧门禁）`] })
    }
    const had = fs.existsSync(st.baselinePath)
    if (had) { try { fs.unlinkSync(st.baselinePath) } catch {} }
    fs.mkdirSync(st.stateDir, { recursive: true })
    fs.writeFileSync(st.everGreenPath, new Date().toISOString())
    let reintegrated = []
    let qChanged = false
    for (const name of Object.keys(q)) {
      if (!q[name].quarantinedAt) continue
      q[name].greenStreak = (q[name].greenStreak || 0) + 1
      qChanged = true
      if (q[name].greenStreak >= REINTEGRATE_GREEN_STREAK) { delete q[name]; reintegrated.push(name) }
    }
    if (qChanged) saveQuarantine(st, q)
    log(st, had ? '全绿 — 基线自动清除，绿史已立' : '全绿 — 脏标记已清，绿史已立')
    return R('pass', 'green', { runner: plan.runner, reintegrated,
      messages: [had ? '全绿，基线已自动清除，门禁收紧为一红即拦' : '全绿', ...reintegrated.map(n => `抖动测试 ${n} 连续 ${REINTEGRATE_GREEN_STREAK} 绿，已回炉主集`)] })
  }

  // 已有版本的签名基线仍可由全量结果补全。新的不可解析输出不能建立已知失败。
  if (!names.length || parseIncomplete) return unknown(run, 'unparsable')

  const outSig = sig(out.replace(/\s+/g, ' ').trim())
  const base = protection || loadBaseline(st)
  if (!base || (protection && !protection.failing.length)) {
    if (protection || fs.existsSync(st.everGreenPath)) {
      log(st, '有绿史且现红 — 回归，打回')
      return R('block', 'regression-after-green', { runner: plan.runner, failing: names,
        messages: ['出现回归，请检查本次改动和失败用例：' + names.join(', ')],
        tail: out.slice(-3000) })
    }
    if (dirtyFiles.length) return R('unevaluated', 'baseline-unknown', { runner: plan.runner, failing: names,
      messages: ['缺少修改前证据，本次失败待核实，不计入历史失败：' + names.join(', ')] })
    // 未检测到改动时兼容旧的本地观察基线。它不是显式的修改前证据。
    saveBaseline(st, projectRoot, { failing: names, signature: outSig, failedCount })
    clearMarker()
    log(st, `基线登记：${names.length} 个已知失败 — 首放`)
    return R('pass', 'baseline-created', { runner: plan.runner, failing: names,
      messages: [`已记录首次完整观察的 ${names.length} 个失败，修改前状态未知`] })
  }

  // 基线不完整（旧版子集基线 / 只有输出签名的不可解析基线）：
  // 此刻拿到的是全量可解析红盘，用它补全基线，绝不把未纳入基线的既有红当成新增失败。
  if (base.partial || ((base.failing || []).length === 0 && base.signature)) {
    if (dirtyFiles.length) return R('unevaluated', 'baseline-unknown', { runner: plan.runner, failing: names,
      messages: ['旧基线证据不完整，未用改动后的失败覆盖历史记录。'] })
    saveBaseline(st, projectRoot, { failing: names, signature: outSig, failedCount })
    clearMarker()
    const why = base.partial ? '原有基线仅覆盖 TIA 子集' : '原有基线只有输出签名、无失败名'
    log(st, `基线补全（${why}）→ ${names.length} 个已知失败`)
    return R('pass', 'baseline-completed', { runner: plan.runner, failing: names,
      messages: [`${why}；已用本次全量结果补全为 ${names.length} 个已知失败，只拦后续新增`] })
  }

  const known = new Set(base.failing || [])
  const quarantined = new Set(protection ? [] : quarantinedNames(q))
  const fresh = names.filter(n => !known.has(n) && !quarantined.has(n))

  // 基线外新增失败 → 先重跑一次甄别抖动（QAPractices 三信号里 hook 场景能做的：确定性复现）
  if (fresh.length) {
    if (policy.values.profile === 'light') {
      return R('unevaluated', 'retry-pending', { runner: plan.runner, fresh,
        messages: ['轻量检查发现新增失败，待复验：' + fresh.join(', ')] })
    }
    log(st, `新增失败 ${fresh.length} 个 — 重跑一次甄别抖动`)
    const second = attempt(testStep)
    if (second.problem) return unknown(second, 'rerun-' + second.problem)
    const retryCoverage = coverageProblem(second)
    if (retryCoverage) return retryCoverage
    const still = second.names
    if (second.result.status !== 0 && (!still.length || second.parseIncomplete)) {
      return unknown(second, 'rerun-unparsable')
    }
    const realFresh = still.filter(n => !known.has(n) && !quarantined.has(n))
    // 重跑仍红时不能从失败名消失推断恢复，更不能遗漏第二轮新出现的失败。
    if (realFresh.length) return R('block', 'new-failures', { runner: plan.runner, failing: still,
      fresh: realFresh, tail: second.out.slice(-3000), messages: ['重跑出现基线外失败：' + realFresh.join(', ')] })
    const passed = passedNames(plan.runner, second.out)
    if (!fresh.every(name => passed.has(name))) return unknown(second, 'rerun-inconclusive')
    const recovered = fresh
    for (const n of recovered) {
      q[n] = q[n] || { flakyHits: 0, greenStreak: 0, quarantinedAt: null }
      q[n].flakyHits += 1
      if (q[n].flakyHits >= FLAKY_HITS_TO_QUARANTINE && !q[n].quarantinedAt) q[n].quarantinedAt = new Date().toISOString()
    }
    if (recovered.length) saveQuarantine(st, q)
    if (recovered.length) {
      clearMarker()
      const nowQ = recovered.filter(n => q[n] && q[n].quarantinedAt)
      log(st, `重跑翻绿 ${recovered.length} 个 — 判抖动放行${nowQ.length ? `（隔离：${nowQ.join(', ')}）` : ''}`)
      return R('pass', 'flaky-rerun-clear', { runner: plan.runner, flaky: recovered, quarantined: nowQ,
        messages: [`重跑翻绿 ${recovered.length} 个，判为抖动放行`, ...nowQ.map(n => `${n} 抖动累计 ${q[n].flakyHits} 次，已隔离登记（连续 ${REINTEGRATE_GREEN_STREAK} 绿自动回炉）`)] })
    }
  }

  clearMarker()
  log(st, `失败 ${names.length} 个均在基线/隔离内 — 放行`)
  return R('pass', 'known-failures', { runner: plan.runner, failing: names })
}

export function status(projectRoot) {
  const st = stateFor(projectRoot)
  const plan = detect(projectRoot)
  let dirty = []
  try { dirty = [...new Set(fs.readFileSync(st.markerPath, 'utf8').trim().split('\n').filter(Boolean))] } catch {}
  let baseline = null
  try { baseline = JSON.parse(fs.readFileSync(st.baselinePath, 'utf8')) } catch {}
  let everGreen = null
  try { everGreen = fs.readFileSync(st.everGreenPath, 'utf8').trim() } catch {}
  const q = loadQuarantine(st)
  let logTail = []
  try { logTail = fs.readFileSync(st.logPath, 'utf8').trim().split('\n').slice(-8) } catch {}
  // 改动面分类（联动测试提示）：后端侧与前端侧同轮都命中 → 提示触发 e2e 联动回归（只提示不自动跑）
  // 注意：React/Vue 等前端源码也常放 src/，所以 backend 判据排除前端扩展名与前端目录，
  // 否则改一个 src/App.tsx 会同时命中两侧、把 jointE2eSuggested 误报成 true。
  const FRONTEND_EXT = /\.(html|htm|css|scss|less|vue|svelte|jsx|tsx)$/i
  const FRONTEND_DIR = /^(webui|ui|front|frontend|client|www|static|public|pages|components|styles|assets)\//i
  const backendHit = dirty.some(f => /^(server|api|backend)\//i.test(f)
    || (/^(src|lib|pkg|cmd)\//i.test(f) && !FRONTEND_EXT.test(f) && !FRONTEND_DIR.test(f)))
  const frontendHit = dirty.some(f => FRONTEND_DIR.test(f) || FRONTEND_EXT.test(f))
  return { projectRoot, stateDir: st.stateDir, detectedRunner: plan ? plan.runner : null, protection: protectionFor(projectRoot),
    dirty, baseline: baseline ? {
      at: baseline.at, count: baseline.count, failing: baseline.failing,
      partial: !!baseline.partial, scope: baseline.scope || null,
    } : null,
    everGreen, logTail,
    quarantine: Object.keys(q).length ? q : null,
    changeSurface: dirty.length ? { backend: backendHit, frontend: frontendHit, jointE2eSuggested: backendHit && frontendHit } : null }
}

export function reset(projectRoot) {
  const st = stateFor(projectRoot)
  const removed = []
  if (resetProtection(projectRoot)) removed.push('protection')
  for (const [f, name] of [[st.baselinePath, 'baseline'], [st.everGreenPath, 'ever-green'], [st.markerPath, 'marker'], [st.quarantinePath, 'quarantine'], [st.lastRunPath, 'last-run']]) {
    try { fs.unlinkSync(f); removed.push(name) } catch {}
  }
  log(st, 'RESET — 基线/绿史/脏标记/隔离区已清')
  return { removed }
}
