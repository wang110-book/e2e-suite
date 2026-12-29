import fs from 'node:fs'
import { count, measure } from './task-cost.mjs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { readGitIndexSignature } from './git-status-cache.mjs'
import { analyzeJsFile } from './code-ast.mjs'

export const hash = value => createHash('sha256').update(value).digest('hex')
export const isTest = file => /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|test\.[cm]?js|[^/]+\.(test|spec)\.[cm]?js)$/.test(file)
const declaresTests = text => /(?:^|\n)\s*(?:(?:async\s+)?def\s+test_\w+|(?:it|test|describe)(?:\.\w+)?)\s*\(/.test(text)
const source = /\.(?:[cm]?js|py)$/
const symbol = /^[a-zA-Z_]\w*$/
export function git(root, ...args) {
  return measure('gitMs', () => execFileSync('git', args, { cwd: root, windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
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
const WIN_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i
function localFileChecked(root, file, create = false, verifiedDirs = null) {
  if (typeof file !== 'string' || !source.test(file) || /[\\:\0\r\n]/.test(file) ||
      file.split('/').some(part => !part || part.startsWith('.') || part === 'node_modules' || /[. ]$/.test(part) || WIN_RESERVED.test(part))) {
    throw Error('需要项目内的相对源文件路径')
  }
  let target = root
  const parts = file.split('/')
  for (const [i, part] of parts.entries()) {
    target = path.join(target, part)
    const last = i === parts.length - 1
    if (!last && verifiedDirs?.has(target)) continue
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    if (!stat && create) continue
    if (!stat || stat.isSymbolicLink() || (last ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      throw Error('文件不可用或包含链接：' + file)
    }
    if (!last && verifiedDirs) verifiedDirs.add(target)
    if (last && stat.size > 1024 * 1024) throw Error('源文件超过 1 MiB：' + file)
  }
  return target
}

export function localFile(root, file, create = false) {
  return localFileChecked(root, file, create, null)
}

export function testNames(file, text) {
  return file.endsWith('.py')
    ? [...text.matchAll(/^\s*(?:async\s+)?def\s+(test_\w+)\s*\(/gm)].map(m => file + '::' + m[1])
    : [...text.matchAll(/\b(?:test|it)\s*\(\s*(['"])(.*?)\1/g)].map(m => m[2])
}

// 单进程、单项目的内容索引。每次仍重新枚举、验证路径并读取字节，不依赖 mtime。
let cache = new Map(), cachedRoot
const trackedFilesCache = new Map()
const MAX_TRACKED_CACHE = 16
export function clearAssetCache() {
  cache.clear()
  trackedFilesCache.clear()
  cachedRoot = undefined
}
function trackedFilesCached(root, indexSig) {
  const normRoot = process.platform === 'win32' ? path.resolve(root).toLowerCase().replaceAll('\\', '/') : path.resolve(root)
  const key = `${normRoot}|${indexSig}`
  if (trackedFilesCache.has(key)) return trackedFilesCache.get(key)
  const tracked = git(root, '--no-optional-locks', 'ls-files', '-z', '--cached', '--', '.')
    .split('\0').filter(Boolean)
  if (trackedFilesCache.size >= MAX_TRACKED_CACHE) {
    trackedFilesCache.delete(trackedFilesCache.keys().next().value)
  }
  trackedFilesCache.set(key, tracked)
  return tracked
}
function parseFile(file, raw, digest) {
  count('parsedFiles')
  const text = raw.toString('utf8')
  if (/\.[cm]?js$/.test(file)) {
    const ast = analyzeJsFile(file, text)
    if (ast.ok) {
      const links = { imports: ast.imports, uncertain: ast.uncertain }
      const test = isTest(file) || declaresTests(text) || ast.testNames.length > 0
      if (test) return { digest, links, names: ast.testNames, tokens: ast.tokens }
      const methods = ast.functions
        .filter(fn => !fn.className) // Preserve top-level method registry shape for V8 probes
        .map(fn => ({ id: fn.id, file: fn.file, name: fn.name, inputs: fn.inputs, digest, definition: fn.definition }))
      return { digest, links, methods }
    }
  }
  const test = isTest(file) || declaresTests(text)
  const imports = []
  let uncertain = false
  if (/\.[cm]?js$/.test(file)) {
    const rest = text.replace(/\b(?:from\s*|import\s*|require\s*\(\s*)['"]([^'"]+)['"]/g, (_, spec) => {
      if (spec.startsWith('node:')) return ''
      if (!/^\.\.?\//.test(spec) || !/\.[cm]?js$/.test(spec)) uncertain = true
      else imports.push(path.posix.join(path.posix.dirname(file),spec))
      return ''
    })
    uncertain ||= /\b(?:import\s*\(|require\b|eval\s*\(|module\.require|createRequire|from\s*["'])/.test(rest)
  }
  const links = { imports, uncertain }
  if (test) return { digest, links, names:testNames(file,text), tokens:[...new Set(text.match(/[a-zA-Z_]\w*/g))] }
  const methods = []
  const pattern = /^(?:export\s+)?(?:async\s+)?(?:(?:def|function)\s+([a-zA-Z_]\w*)\s*\(([^)]*)\)|(?:const|let)\s+([a-zA-Z_]\w*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>)/gm
  for (const match of text.matchAll(pattern)) {
    const name = match[1] || match[3]
    // V8 使用原始字符串的 UTF-16 偏移；Python 使用定义行。名称本身不是函数身份。
    const start = match[1] ? (match[0].match(/^export\s+/)?.[0].length || 0)
      : match[0].indexOf('=') + 1 + (match[0].slice(match[0].indexOf('=') + 1).match(/^\s*/)[0].length)
    const definition = { line: text.slice(0, match.index).split('\n').length, offset: match.index + start }
    methods.push({ id: file + '#' + name, file, name, inputs: (match[2] ?? match[4]).trim(),
      digest: digest, definition })
  }

  return { digest, links, methods }
}

const indexed = f => source.test(f) && !/(^|\/)(?:\.|node_modules\/)/.test(f)

// 仅供读取未通过的任务。用首次干净提交的清单加上 Git 报告的新路径。
// 子目录、删除、冲突、特殊 Git 环境等均退回完整清单。仍逐文件检查链接和实际内容。
export function handoffStatus(root) {
  if (!fs.existsSync(path.join(root,'.git')) || process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE) return
  try {
    const rows=git(root,'--no-optional-locks','status','--porcelain=v2','--branch','--no-ahead-behind',
      '-z','--no-renames','--untracked-files=all','--','.').split('\0')
    const head=/^# branch\.oid ([0-9a-f]{40}|[0-9a-f]{64})$/.exec(rows[0])?.[1]
    if (!head) return
    const paths=[]
    for (const row of rows) {
      if (!row || row.startsWith('# ')) continue
      const file=row.startsWith('? ') ? row.slice(2)
        : /^1 [AMT.]{2} N\.\.\. (?:[^ ]+ ){5}(.+)$/.exec(row)?.[1]
      if (!file) return
      if (indexed(file)) paths.push(file)
    }
    return {head,paths}
  } catch { return undefined }
}

export function handoffInventory(root, initial, paths) {
  return indexFiles(root,[...new Set([...Object.keys(initial), ...paths])],undefined,true)
}

export const taskEntries=['package.json','pytest.ini','pyproject.toml','setup.cfg','tox.ini']

export function inventory(root, graph, gitSnap = null, { skipMissing = false } = {}) {
  let files
  const canReuseSnap = Boolean(
    gitSnap?.ok && gitSnap.isRepo && !gitSnap.unparsed && gitSnap.hasPrefix &&
    gitSnap.entries.every(e => e.xy !== '??' || e.exactPrefixMatch)
  )
  const indexSig = canReuseSnap ? readGitIndexSignature(root) : null
  if (canReuseSnap && indexSig) {
    const tracked = trackedFilesCached(root, indexSig)
    const untracked = gitSnap.entries.filter(e => e.xy === '??').map(e => e.relPath)
    files = [...new Set([...tracked, ...untracked])]
  } else {
    files = [...new Set(git(root, '--no-optional-locks', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.')
      .split('\0').filter(Boolean))]
  }
  const sources = files.filter(f => indexed(f) && (!skipMissing || fs.existsSync(path.join(root, f))))
  const assets = indexFiles(root, sources, graph)
  // 复用旧证据前，旧运行与本次核对均不得存在未纳入快照的 Git 输入。
  assets.inputsCovered = files.length === sources.length + files.filter(f => taskEntries.includes(f)).length
  return assets
}

function indexFiles(root, files, graph, testsOnly=false) {
  if (files.length > 5000) throw Error('源文件过多，请在具体模块内建立任务')
  return measure('indexMs', () => {
    const tests = [], methods = [], hashes = Object.create(null)
    const refs = new Map(), next = new Map(), verifiedDirs = new Set()
    let bytes = 0
    for (const file of files.sort()) {
      const raw = fs.readFileSync(localFileChecked(root, file, false, verifiedDirs))
      bytes += raw.length
      if (bytes > 64 * 1024 * 1024) throw Error('索引超过 64 MiB，请选择更小的模块')
      const digest = hashes[file] = hash(raw)
      let entry = cachedRoot === root && cache.get(file)
      if (testsOnly) {
        if (entry?.digest===digest) {
          if (entry.names) tests.push({file,names:[...entry.names]})
          count('reusedFiles')
        } else {
          const text=raw.toString('utf8')
          if (isTest(file) || declaresTests(text)) tests.push({file,names:testNames(file,text)})
        }
        continue
      }
      if (entry?.digest === digest) count('reusedFiles')
      else entry = parseFile(file, raw, digest)
      if (bytes <= 8 * 1024 * 1024) next.set(file,entry)
      if (graph) graph.set(file,{imports:[...entry.links.imports],uncertain:entry.links.uncertain})
      if (entry.names) {
        tests.push({file,names:[...entry.names]})
        for (const token of entry.tokens) {
          if (!refs.has(token)) refs.set(token, [])
          refs.get(token).push(file)
        }
      } else {
        for (const m of entry.methods) methods.push({...m,definition:{...m.definition}})
      }
    }
    // 每次重建跨文件关系，改名和删除测试不能沿用旧调用方。
    // 优先用导入图过滤 JS 词元碰撞，避免常见名（total/parse）把真实模板挤出上限。
    const fileImports = new Map()
    if (graph) {
      for (const [f, info] of graph) fileImports.set(f, info)
    }
    const reachesMethod = (testFile, methodFile) => {
      if (!testFile.endsWith('.js') && !testFile.endsWith('.mjs') && !testFile.endsWith('.cjs')) return true
      const rootInfo = fileImports.get(testFile)
      if (!rootInfo || rootInfo.uncertain) return true
      const seen = new Set([testFile])
      const stack = [testFile]
      while (stack.length) {
        const cur = stack.pop()
        if (cur === methodFile) return true
        const info = fileImports.get(cur)
        if (!info || info.uncertain) return true
        for (const dep of info.imports || []) {
          if (!seen.has(dep)) { seen.add(dep); stack.push(dep) }
        }
      }
      return false
    }
    for (const method of methods) {
      const candidates = refs.get(method.name) || []
      method.callers = fileImports.size
        ? candidates.filter(tf => reachesMethod(tf, method.file))
        : candidates
    }
    if (!testsOnly) {
      cachedRoot = root
      cache = next
    }
    return { tests, methods, hashes }
  })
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
  if (!newTestFile(root, example.file)) throw Error('仅可新增测试目录内的用例文件')
  return renderGenerated(root,runner,assets,check,example)
}

// 自动计划只沿用唯一且无执行逻辑的同名转出入口。混合模块仍需显式 via。
export function publicEntry(root,files,assets,entry) {
  const candidates=files.filter(file=>{
    if (file===entry.file || !/\.m?js$/.test(file) || !assets.hashes[file] ||
        assets.tests.some(t=>t.file===file)) return false
    const source=fs.readFileSync(localFile(root,file),'utf8')
    if (hash(source)!==assets.hashes[file]) return false
    let found=false
    for (const line of source.split(/\r?\n/)) {
      const text=line.trim()
      if (!text || text.startsWith('//') || /^export\s+const\s+\w+\s*=\s*\d+\s*;?$/.test(text)) continue
      const direct=/^export\s*\{([\w,\s]+)\}\s*from\s*(['"])(\.\.?\/[./\w-]+)\2\s*;?$/.exec(text)
      if (!direct) return false
      const target=path.posix.join(path.posix.dirname(file),direct[3])
      if (target===entry.file && direct[1].split(',').some(name=>name.trim()===entry.name)) found=true
    }
    return found
  })
  return candidates.length===1 ? candidates[0] : undefined
}

export function renderGenerated(root,runner,assets,check,example) {
  const {file,method}=example
  const entry = assets.methods.find(m => m.id === method)
  if (!entry || !symbol.test(entry.name)) throw Error('方法不在当前索引中')
  if (assets.tests.some(t => t.names.includes(check.test))) throw Error('已有同名用例，请先复用')
  if (example.samples || example.spans) {
    let subject=entry
    // 可选公开入口只允许同名直接再导出，不从任意路径导入另一个实现。
    if (example.via!==undefined) {
      const via=example.via
      if (runner!=='node-test' || !assets.hashes[via] || assets.tests.some(t=>t.file===via)) throw Error('请核对公开入口')
      const source=fs.readFileSync(localFile(root,via),'utf8')
      const direct=[...source.matchAll(/^\s*export\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/gm)]
      if (hash(source)!==assets.hashes[via] || !direct.some(m=>m[1].split(',').some(n=>n.trim()===entry.name) &&
          path.posix.join(path.posix.dirname(via),m[2])===entry.file)) throw Error('需要同名直接再导出')
      subject={...entry,file:via}
    }
    const lines=renderCase(runner,subject,check.test,{file,...(example.samples || example.spans)[0]}).split('\n')
    const literal=value=>JSON.stringify(JSON.stringify(value))
    const packed=example.samples?.length>64 && literal(example.samples.map(s=>[s.args,s.expected]))
    const assertions=packed ? (runner==='node-test'
      ? ['  for (const [args, expected] of JSON.parse('+packed+')) {',
        '    const actual = subject(...args)',
        '    assert.deepStrictEqual(typeof actual?.then === "function" ? await actual : actual, expected, "e2e-input=" + JSON.stringify(args))',
        '  }']
      : ['    for args, expected in json.loads('+packed+'):',
        '        assert json.dumps(subject(*args), sort_keys=True) == json.dumps(expected, sort_keys=True), "e2e-input=" + json.dumps(args)'])
      : example.spans ? example.spans.flatMap(({args,index,lo,hi,expected})=>runner==='node-test'
      ? ['  for (let value = '+lo+'; value <= '+hi+'; value++) {',
        '    const args = JSON.parse('+literal(args)+')',
        '    args['+index+'] = value',
        '    const actual = subject(...args)',
        '    assert.deepStrictEqual(typeof actual?.then === "function" ? await actual : actual, JSON.parse('+literal(expected)+'), "e2e-input=" + JSON.stringify(args))',
        '  }']
      : ['    for value in range('+lo+', '+hi+' + 1):',
        '        args = json.loads('+literal(args)+')',
        '        args['+index+'] = value',
        '        assert json.dumps(subject(*args), sort_keys=True) == json.dumps(json.loads('+literal(expected)+'), sort_keys=True), "e2e-input=" + json.dumps(args)'])
      : example.samples.map(({args,expected})=>runner==='node-test'
      ? '  { const actual = subject(...JSON.parse('+literal(args)+')); assert.deepStrictEqual(typeof actual?.then === "function" ? await actual : actual, JSON.parse('+literal(expected)+'), "e2e-input=" + '+literal(args)+') }'
      : '    assert json.dumps(subject(*json.loads('+literal(args)+')), sort_keys=True) == json.dumps(json.loads('+literal(expected)+'), sort_keys=True), "e2e-input=" + '+literal(args))
    const body=lines.findIndex(line=>/^\s+(?:const )?actual = /.test(line))
    if (body<0) throw Error('无法生成多样本断言')
    lines.splice(body,2,...assertions)
    return lines.join('\n')
  }
  return renderCase(runner, entry, check.test, example)
}

export function renderCase(runner, entry, test, { file, args, expected }) {
  const content = render(runner, entry, test, file, args, expected)
  if (!isDeepStrictEqual(readExample(content), { args, expected })) throw Error('生成测试未能保留参数和预期值')
  return content
}

// 仅解析固定模板里的两个 JSON 字面量，不执行测试文件中的代码。
export function readExample(content) {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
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
