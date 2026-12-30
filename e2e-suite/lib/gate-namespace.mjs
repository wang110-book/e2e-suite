import fs from 'node:fs'
import path from 'node:path'

const ANCHORS = ['package.json', 'pyproject.toml', 'setup.py', 'requirements.txt', 'pytest.ini', 'tox.ini', 'setup.cfg', 'Cargo.toml',
  'go.mod', 'CMakeLists.txt', 'Makefile', 'makefile', 'build.ninja', 'meson.build']

export function isProjectAnchor(name) {
  return ANCHORS.includes(name) || /\.slnx?$/i.test(name)
}

export function findRoot(start) {
  let dir = path.resolve(start)
  for (let i = 0; i < 12; i++) {
    try {
      const entries = fs.readdirSync(dir)
      if (entries.some(isProjectAnchor)) return dir
    } catch { break }
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  return path.resolve(start)
}

export const CODE_EXT = new Set(['.c', '.cc', '.cpp', '.cxx', '.h', '.hpp', '.hxx', '.py', '.js', '.mjs', '.cjs',
  '.ts', '.tsx', '.jsx', '.go', '.rs', '.cs', '.java', '.kt', '.rb', '.php', '.swift', '.scala',
  '.html', '.htm', '.css', '.scss', '.less', '.vue', '.svelte'])
export const MANIFEST = new Set(['package.json', 'Cargo.toml', 'CMakeLists.txt', 'go.mod', 'pyproject.toml',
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
export const NS_ROOT = /^(tests?|spec|__tests__)\//i
export const NS_EXEMPT = /^(tests?|spec|__tests__)\/(harness|testdata|fixtures|mocks|__mocks__|factories|__fixtures__)\//i
export const NS_TEST_JS = /\.(test|spec)\.[cm]?[jt]sx?$/i
export const NS_TEST_PY = /^test_.*\.py$|_test\.py$/i
export const NS_TEST_GO = /_test\.go$/i          // Go 惯例：与源码同目录，不算偏离
export const NS_TEST_CS = /Tests\.cs$/i
export const NS_TEST_CPP = /_?tests?\.(cpp|cc|cxx)$/i
export const NS_IMPL = /\.(m|c|cc|cpp|cxx|h|hpp|py|js|mjs|cjs|ts|tsx|jsx|go|cs|java|kt|rb|php|swift|scala)$/i
// pytest 约定文件：在 tests/ 树内但不是用例，不算命名偏离
export const NS_PY_SPECIAL = /^(conftest\.py|__init__\.py|pytest\.ini)$/i

// 测试声明特征（按语言）。只认"定义了一条测试"的构造，不认 assert/expect 的单纯 import，
// 否则把用断言库的普通模块也误判成测试。
export const TEST_SIGNATURES = {
  js: /(^|[^.\w])(test|it|describe|suite)(\.(only|skip|each|concurrent))?\s*\(/m,
  py: /^\s*(def\s+test_\w+|class\s+Test\w*|class\s+\w+\s*\([^)]*\bTestCase\b)/m,
  go: /^func\s+(Test|Benchmark|Fuzz)\w*\s*\(/m,
  cs: /^\s*\[(Test|Fact|Theory|TestMethod|TestCase)\b/m,
  cpp: /^\s*(TEST|TEST_F|TEST_P|TYPED_TEST|BOOST_AUTO_TEST_CASE)\s*\(/m,
  rs: /#\[(test|tokio::test)\]/,
  java: /^\s*@(Test|ParameterizedTest|RepeatedTest)\b/m,
}
export function looksLikeTestContent(text, base) {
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
export const TEMP_PROBE_FILE = /(^|\/)(_?tmp|tmp_|_?probe|debug|scratch)/i

export const FAKE_GREEN_REASONS = new Set(['no-tests-executed', 'missing-test-summary', 'runner-changed', 'task-entry-changed', 'test-scan-unavailable'])

export function shouldBlockFakeGreen(reason, values = {}) {
  if (!FAKE_GREEN_REASONS.has(reason)) return false
  if (process.env.E2E_SUITE_BLOCK_FAKE_GREEN === '1') return true
  return values?.gateMode === 'strict'
}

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
    if (opts.explicitFiles?.has(r)) return null
    const tempHint = TEMP_PROBE_FILE.test(r)
      ? '若为临时调试/探针脚本请直接删除或移出 tests/；若为正式测试请改名为可发现文件名（如 *.test.* 或 test_*.py）'
      : '按 test-namespace 技能改名：JS 用 *.test.*、Python 用 test_*.py；若它不是测试（mock/工厂/辅助），移到 tests/mocks、tests/factories 或 tests/harness/'
    return { code: 'test-will-not-be-discovered', file: r,
      msg: `tests/ 树内的文件含测试声明但命名不匹配 runner 发现规则：${r}——它永远不会被执行（假绿）`,
      fix: tempHint }
  }
  return null
}

// 读文件内容供内容判定（读不到返回 null → 调用方退回路径判定）
export function readSample(abs) {
  try {
    const st = fs.statSync(abs)
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return null
    return fs.readFileSync(abs, 'utf8')
  } catch { return null }
}

// 写时提示只对可能含测试声明的文本源码读内容——图片/压缩包/大文档不必整份读进内存
export function readSampleIfSource(abs) {
  if (!NS_IMPL.test(path.extname(abs))) return null
  return readSample(abs)
}

export function isCodePath(rel) {
  const r = rel.replace(/\\/g, '/')
  const base = r.split('/').pop() || ''
  if (/^(tests?|src|lib|spec|pkg|cmd)\//i.test(r)) return true
  if (CODE_EXT.has(path.extname(base).toLowerCase())) return true
  if (MANIFEST.has(base) || /\.slnx?$|\.csproj$/i.test(base)) return true
  return false
}

export function isNonTriggerDoc(file) {
  return /^(?:README(?:\.[\w-]+)?|CHANGELOG(?:\.[\w-]+)?|LICENSE(?:\.\w+)?|docs\/)/i.test(file)
}
