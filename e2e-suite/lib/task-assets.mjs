import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

export const hash = value => createHash('sha256').update(value).digest('hex')
export const isTest = file => /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|test\.[cm]?js|[^/]+\.(test|spec)\.[cm]?js)$/.test(file)
const declaresTests = text => /(?:^|\n)\s*(?:(?:async\s+)?def\s+test_\w+|(?:it|test|describe)(?:\.\w+)?)\s*\(/.test(text)
const source = /\.(?:[cm]?js|py)$/
const symbol = /^[a-zA-Z_]\w*$/
export function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

// 一次检查整批路径。退出码 1 表示没有匹配的忽略规则。
export function ignoredFiles(root, paths) {
  if (!paths.length) return new Set()
  try {
    const out = execFileSync('git', ['check-ignore', '-z', '--stdin'], {
      cwd: root, windowsHide: true, timeout: 8000, encoding: 'utf8', stdio: 'pipe',
      input: paths.join('\0') + '\0'
    })
    return new Set(out.split('\0').filter(Boolean))
  } catch (e) {
    if (e.status === 1) return new Set()
    throw e
  }
}

// 所有写入限定在项目真实目录内，不跟随链接，不原地改写硬链接。
export function localFile(root, file, create = false) {
  if (typeof file !== 'string' || !source.test(file) || /[\\:\0\r\n]/.test(file) ||
      file.split('/').some(part => !part || part.startsWith('.') || part === 'node_modules' || /[. ]$/.test(part))) {
    throw Error('需要项目内的相对源文件路径')
  }
  let target = root
  const parts = file.split('/')
  for (const [i, part] of parts.entries()) {
    target = path.join(target, part)
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    const last = i === parts.length - 1
    if (!stat && create) continue
    if (!stat || stat.isSymbolicLink() || (last ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      throw Error('文件不可用或包含链接：' + file)
    }
    if (last && stat.size > 1024 * 1024) throw Error('源文件超过 1 MiB：' + file)
  }
  return target
}

export function testNames(file, text) {
  return file.endsWith('.py')
    ? [...text.matchAll(/^\s*(?:async\s+)?def\s+(test_\w+)\s*\(/gm)].map(m => file + '::' + m[1])
    : [...text.matchAll(/\b(?:test|it)\s*\(\s*(['"])(.*?)\1/g)].map(m => m[2])
}

export function inventory(root) {
  const files = git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.')
    .split('\0').filter(f => source.test(f) && !/(^|\/)(?:\.|node_modules\/)/.test(f))
  if (files.length > 5000) throw Error('源文件过多，请在具体模块内建立任务')
  const tests = [], methods = [], hashes = Object.create(null)
  let bytes = 0
  for (const file of files.sort()) {
    const absolute = localFile(root, file)
    const raw = fs.readFileSync(absolute)
    bytes += raw.length
    if (bytes > 64 * 1024 * 1024) throw Error('索引超过 64 MiB，请选择更小的模块')
    hashes[file] = hash(raw)
    const text = raw.toString('utf8')
    if (isTest(file) || declaresTests(text)) {
      tests.push({ file, names: testNames(file, text), text })
    } else {
      const pattern = /^(?:export\s+)?(?:async\s+)?(?:(?:def|function)\s+([a-zA-Z_]\w*)\s*\(([^)]*)\)|(?:const|let)\s+([a-zA-Z_]\w*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>)/gm
      for (const match of text.matchAll(pattern)) {
        const name = match[1] || match[3]
        // V8 使用原始字符串的 UTF-16 偏移；Python 使用定义行。名称本身不是函数身份。
        const start = match[1] ? (match[0].match(/^export\s+/)?.[0].length || 0)
          : match[0].indexOf('=') + 1 + (match[0].slice(match[0].indexOf('=') + 1).match(/^\s*/)[0].length)
        const definition = { line: text.slice(0, match.index).split('\n').length, offset: match.index + start }
        methods.push({ id: file + '#' + name, file, name, inputs: (match[2] ?? match[4]).trim(),
          digest: hashes[file], definition })
      }
    }
  }
  // 符号检索只产生复用候选。验收始终运行完整入口，不据此排除间接调用方。
  const refs = new Map()
  for (const t of tests) {
    for (const token of new Set(t.text.match(/[a-zA-Z_]\w*/g))) {
      if (!refs.has(token)) refs.set(token, [])
      refs.get(token).push(t.file)
    }
    delete t.text
  }
  for (const method of methods) method.callers = refs.get(method.name) || []
  return { tests, methods, hashes }
}

export function newTestFile(root, file) {
  return isTest(file) && /^(?:tests?|spec|__tests__)\//.test(file) && !fs.existsSync(localFile(root, file, true))
}

export function templateMethod(runner, entry) {
  return runner === 'node-test' ? /\.[cm]?js$/.test(entry.file)
    : runner === 'pytest' && /^(?:[a-zA-Z_]\w*\/)*[a-zA-Z_]\w*\.py$/.test(entry.file)
}

export function templateFile(runner, file, test) {
  if (runner === 'node-test') return file.endsWith('.test.mjs')
  return runner === 'pytest' && file.endsWith('.py') && test.startsWith(file + '::') &&
    /^test_\w+$/.test(test.slice(file.length + 2))
}

export function generateCase(root, runner, assets, check, example) {
  const { file, method } = example
  if (!newTestFile(root, file)) throw Error('仅可新增测试目录内的用例文件')
  const entry = assets.methods.find(m => m.id === method)
  if (!entry || !symbol.test(entry.name)) throw Error('方法不在当前索引中')
  if (assets.tests.some(t => t.names.includes(check.test))) throw Error('已有同名用例，请先复用')
  return renderCase(runner, entry, check.test, example)
}

export function renderCase(runner, entry, test, { file, args, expected }) {
  const content = render(runner, entry, test, file, args, expected)
  if (!isDeepStrictEqual(readExample(content), { args, expected })) throw Error('生成测试未能保留参数和预期值')
  return content
}

// 仅解析固定模板里的两个 JSON 字面量，不执行测试文件中的代码。
export function readExample(content) {
  const lines = content.split('\n')
  const read = (start, end) => {
    const line = lines.find(s => s.startsWith(start) && s.endsWith(end))
    if (!line) throw Error('无法识别生成模板')
    return JSON.parse(JSON.parse(line.slice(start.length, -end.length)))
  }
  return lines[0] === 'import json'
    ? { args: read('    actual = subject(*json.loads(', '))'), expected: read('    assert actual == json.loads(', ')') }
    : { args: read('  const actual = await subject(...JSON.parse(', '))'), expected: read('  assert.deepStrictEqual(actual, JSON.parse(', '))') }
}

function render(runner, entry, test, file, args, expected) {
  const literal = value => JSON.stringify(JSON.stringify(value))
  if (!templateMethod(runner, entry) || !templateFile(runner, file, test)) {
    throw Error('自动模板支持 Node 的 .test.mjs 或 pytest 文件::test_函数')
  }
  if (runner === 'node-test') {
    const rel = path.posix.relative(path.posix.dirname(file), entry.file)
    return [
      "import test from 'node:test'", "import assert from 'node:assert/strict'",
      'import { ' + entry.name + ' as subject } from ' + JSON.stringify(rel.startsWith('.') ? rel : './' + rel),
      '', 'test(' + JSON.stringify(test) + ', async () => {',
      '  const actual = await subject(...JSON.parse(' + literal(args) + '))',
      '  assert.deepStrictEqual(actual, JSON.parse(' + literal(expected) + '))', '})', '',
    ].join('\n')
  }
  const name = test.slice(file.length + 2)
  return [
    'import json', 'from ' + entry.file.slice(0, -3).replaceAll('/', '.') + ' import ' + entry.name + ' as subject',
    '', '', 'def ' + name + '():', '    actual = subject(*json.loads(' + literal(args) + '))',
    '    assert actual == json.loads(' + literal(expected) + ')', '',
  ].join('\n')
}
