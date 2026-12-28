/**
 * Unified AST parser & code analyzer backed by:
 *   - Vendored Acorn 8.19.2 (MIT, zero transitive deps) for JS/MJS/CJS/JSX/TS
 *   - Python stdlib `ast` + `tokenize` (e2e_py_ast.py) for Python
 *
 * All results are LRU-cached by sha256(file + '\0' + source).
 */
import fs from 'node:fs'
import path from 'node:path'
import module from 'node:module'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as acorn from './vendor/acorn.mjs'

const PY_AST_SCRIPT = fileURLToPath(new URL('./e2e_py_ast.py', import.meta.url))
const MAX_CACHE = 512
const jsCache = new Map()
const pyCache = new Map()
const sha = s => createHash('sha256').update(s).digest('hex')

function lruGet(map, key) {
  if (!map.has(key)) return undefined
  const val = map.get(key)
  map.delete(key)
  map.set(key, val)
  return val
}

function lruSet(map, key, val) {
  if (map.has(key)) map.delete(key)
  else if (map.size >= MAX_CACHE) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, val)
}

function stripTsIfNeeded(source, filename = '') {
  if (!/\.[cm]?tsx?$/i.test(filename)) return source
  if (typeof module.stripTypeScriptTypes === 'function') {
    try {
      return module.stripTypeScriptTypes(source, { mode: 'strip', sourceUrl: filename })
    } catch {
      return source
    }
  }
  return source
}

export function parseJsAst(source, { filename = '' } = {}) {
  const code = stripTsIfNeeded(source, filename)
  const opts = {
    ecmaVersion: 'latest',
    allowHashBang: true,
    allowReturnOutsideFunction: true,
    allowImportExportEverywhere: true,
    locations: true,
    ranges: true,
  }
  try {
    return acorn.parse(code, { ...opts, sourceType: 'module' })
  } catch {
    return acorn.parse(code, { ...opts, sourceType: 'script' })
  }
}

function blankSpan(chars, start, end) {
  for (let i = Math.max(0, start); i < Math.min(chars.length, end); i++) {
    if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' '
  }
}

/**
 * Mask comments and string/template-quasi literal text with spaces, preserving
 * exact UTF-16 offsets, line breaks, regex literals, and `${...}` template expressions.
 */
export function maskJsCode(source, { filename = '' } = {}) {
  if (typeof source !== 'string' || !source) return source
  const code = stripTsIfNeeded(source, filename)
  const chars = code.split('')
  const comments = []
  try {
    const tok = acorn.tokenizer(code, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowHashBang: true,
      onComment: (_isBlock, _text, start, end) => comments.push([start, end]),
    })
    for (const token of tok) {
      if (token.type.label === 'string') {
        // Keep quotes replaced too to match maskNonCode contract.
        blankSpan(chars, token.start, token.end)
      } else if (token.type.label === 'template') {
        blankSpan(chars, token.start, token.end)
      }
    }
    for (const [s, e] of comments) blankSpan(chars, s, e)
    return chars.join('')
  } catch {
    // Fallback for partial/TS snippets (Node 20) that Acorn cannot fully tokenize.
    return maskJsLineFallback(code)
  }
}

function maskJsLineFallback(code) {
  const out = code.split('')
  let inBlock = false
  let quote = ''
  let prevNonSpace = ''
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]
    const next = code[i + 1]
    if (inBlock) {
      if (ch !== '\n' && ch !== '\r') out[i] = ' '
      if (ch === '*' && next === '/') {
        out[++i] = ' '
        inBlock = false
      }
      continue
    }
    if (quote) {
      if (ch === '\n' && quote !== '`') {
        quote = ''
        prevNonSpace = ''
        continue
      }
      if (ch !== '\n' && ch !== '\r') out[i] = ' '
      if (ch === '\\' && i + 1 < code.length) {
        if (code[i + 1] !== '\n' && code[i + 1] !== '\r') out[++i] = ' '
        continue
      }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '/' && next === '*') {
      out[i] = ' '
      out[++i] = ' '
      inBlock = true
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') out[i++] = ' '
      prevNonSpace = ''
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      out[i] = ' '
      continue
    }
    if (ch === '/' && (!prevNonSpace || '(=,[!:;&|?{}+-*%^~<>'.includes(prevNonSpace))) {
      // Skip regex literal safely so /\/\*/ or /'/ cannot start a comment/quote.
      i++
      let inClass = false
      while (i < code.length && code[i] !== '\n') {
        const rc = code[i]
        if (rc === '\\' && i + 1 < code.length) { i += 2; continue }
        if (rc === '[') inClass = true
        else if (rc === ']') inClass = false
        else if (rc === '/' && !inClass) break
        i++
      }
      prevNonSpace = '/'
      continue
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') prevNonSpace = ch
  }
  return out.join('')
}

function isAstNode(v) {
  return Boolean(v && typeof v === 'object' && typeof v.type === 'string')
}

function walkAst(node, visitor, parent = null) {
  if (!isAstNode(node)) return
  if (visitor(node, parent) === false) return
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue
    const val = node[key]
    if (Array.isArray(val)) {
      for (const item of val) {
        if (isAstNode(item)) walkAst(item, visitor, node)
      }
    } else if (isAstNode(val)) {
      walkAst(val, visitor, node)
    }
  }
}

function normalizeAstSlice(node, source) {
  // Hash structural AST JSON without offset noise so formatting changes don't look like weakened assertions.
  const clean = n => {
    if (!n || typeof n !== 'object') return n
    if (Array.isArray(n)) return n.map(clean)
    const out = {}
    for (const k of Object.keys(n)) {
      if (k === 'start' || k === 'end' || k === 'loc' || k === 'range' || k === 'raw') continue
      out[k] = clean(n[k])
    }
    return out
  }
  try {
    return sha(JSON.stringify(clean(node)))
  } catch {
    return sha(source.slice(node.start, node.end))
  }
}

function memberRootInfo(node) {
  const parts = []
  let cur = node
  while (cur) {
    if (cur.type === 'MemberExpression') {
      if (cur.computed) parts.unshift('[?]')
      else if (cur.property?.type === 'Identifier') parts.unshift(cur.property.name)
      else return null
      cur = cur.object
    } else if (cur.type === 'CallExpression') {
      cur = cur.callee
    } else if (cur.type === 'Identifier') {
      return { root: cur.name, parts }
    } else {
      return null
    }
  }
  return null
}

function memberChainName(callee) {
  const parts = []
  let cur = callee
  while (cur) {
    if (cur.type === 'Identifier') {
      parts.unshift(cur.name)
      return parts.join('.')
    }
    if (cur.type === 'MemberExpression' && !cur.computed && cur.property?.type === 'Identifier') {
      parts.unshift(cur.property.name)
      cur = cur.object
    } else {
      return null
    }
  }
  return null
}

function staticStringValue(node) {
  if (!node) return null
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw
  }
  return null
}

function isTestRegistrationCall(callNode) {
  if (callNode?.type !== 'CallExpression') return false
  const c = callNode.callee
  if (c.type === 'Identifier' && (c.name === 'test' || c.name === 'it')) return true
  if (c.type === 'MemberExpression' && !c.computed && c.property?.type === 'Identifier') {
    // Allow test.only/test.skip/test.todo/it.only/it.skip/t.test, NEVER regex.test(x).
    if (c.object.type === 'Identifier' && (c.object.name === 'test' || c.object.name === 'it')) {
      return ['only', 'skip', 'todo', 'concurrent', 'each'].includes(c.property.name)
    }
    if (c.object.type === 'Identifier' && c.object.name === 't' && c.property.name === 'test') {
      return true
    }
  }
  return false
}

function isAssertOrExpectCall(callNode) {
  if (callNode?.type !== 'CallExpression') return false
  const c = callNode.callee
  if (c.type === 'Identifier' && c.name === 'assert') return true
  if (c.type === 'MemberExpression') {
    const info = memberRootInfo(c)
    if (!info) return false
    if (info.root === 'assert') return true
    if (info.root === 'expect' && info.parts.length >= 1) {
      // Only treat the outermost expect(...).matcher(...) call, not the inner expect(x).
      return true
    }
  }
  return false
}

function collectCallsInNode(node, aliasMap) {
  const calls = new Set()
  walkAst(node, n => {
    if (n.type !== 'CallExpression') return
    const name = memberChainName(n.callee)
    if (!name) return
    if (aliasMap?.has(name)) calls.add(aliasMap.get(name))
    calls.add(name)
    if (name.includes('.')) {
      const leaf = name.slice(name.lastIndexOf('.') + 1)
      calls.add(leaf)
    }
  })
  return [...calls].sort()
}

function extractParamsRaw(fnNode, source) {
  if (!fnNode.params?.length) return ''
  const first = fnNode.params[0]
  const last = fnNode.params[fnNode.params.length - 1]
  return source.slice(first.start, last.end).trim()
}

function resolveImportSpec(file, spec, imports, markUncertain) {
  if (!spec || typeof spec !== 'string') { markUncertain(); return }
  if (spec.startsWith('node:')) return
  if (!/^\.\.?\//.test(spec) || !/\.[cm]?js$/i.test(spec)) {
    markUncertain()
    return
  }
  imports.push(path.posix.join(path.posix.dirname(file), spec))
}

export function analyzeJsFile(file, source) {
  const cacheKey = sha(file + '\0' + source)
  const hit = lruGet(jsCache, cacheKey)
  if (hit) return hit

  let ast
  try {
    ast = parseJsAst(source, { filename: file })
  } catch (err) {
    const fallback = {
      ok: false,
      error: err?.message || String(err),
      imports: [],
      importSpecs: [],
      uncertain: true,
      tests: [],
      testNames: [],
      hasDynamicTest: false,
      assertionsByTest: Object.create(null),
      functions: [],
      tokens: [...new Set(source.match(/[a-zA-Z_]\w*/g) || [])],
    }
    lruSet(jsCache, cacheKey, fallback)
    return fallback
  }

  const imports = []
  const importSpecs = []
  const aliasMap = new Map()
  let uncertain = false
  const markUncertain = () => { uncertain = true }

  for (const stmt of ast.body) {
    if (stmt.type === 'ImportDeclaration') {
      const spec = stmt.source?.value
      resolveImportSpec(file, spec, imports, markUncertain)
      importSpecs.push({ spec, names: stmt.specifiers.map(s => ({ local: s.local?.name, imported: s.imported?.name || (s.type === 'ImportDefaultSpecifier' ? 'default' : '*') })) })
      for (const s of stmt.specifiers) {
        if (s.local?.name && s.imported?.name) aliasMap.set(s.local.name, s.imported.name)
      }
    } else if ((stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportAllDeclaration') && stmt.source) {
      const spec = stmt.source.value
      resolveImportSpec(file, spec, imports, markUncertain)
      importSpecs.push({
        spec,
        isReexport: true,
        all: stmt.type === 'ExportAllDeclaration',
        names: stmt.specifiers?.map(s => ({ local: s.local?.name, exported: s.exported?.name })) || [],
      })
    }
  }

  const functions = []
  const tests = []
  const testNames = []
  const assertionsByTest = Object.create(null)
  let hasDynamicTest = false

  const recordFn = (name, fnNode, qualname = name, className = null) => {
    if (!name || !fnNode) return
    const definition = {
      line: fnNode.loc?.start?.line || 1,
      offset: fnNode.start,
    }
    const endLine = fnNode.loc?.end?.line || definition.line
    const params = fnNode.params.map(p => (p.type === 'Identifier' ? p.name : p.type === 'AssignmentPattern' && p.left?.type === 'Identifier' ? p.left.name : null))
    functions.push({
      id: `${file}#${qualname}`,
      file,
      name,
      qualname,
      className,
      inputs: extractParamsRaw(fnNode, source),
      params,
      isAsync: Boolean(fnNode.async),
      definition,
      endLine,
      calls: collectCallsInNode(fnNode, aliasMap),
    })
  }

  // Extract top-level declarations & class methods (preserving V8 offset compatibility).
  const handleTopDecl = decl => {
    if (!decl) return
    if (decl.type === 'FunctionDeclaration' && decl.id?.name) {
      recordFn(decl.id.name, decl)
    } else if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        if (d.id?.type === 'Identifier' && d.init) {
          if (d.init.type === 'ArrowFunctionExpression' || d.init.type === 'FunctionExpression') {
            recordFn(d.id.name, d.init)
          } else if (d.init.type === 'CallExpression' && memberChainName(d.init.callee) === 'require') {
            const spec = staticStringValue(d.init.arguments?.[0])
            if (spec) resolveImportSpec(file, spec, imports, markUncertain)
            else markUncertain()
            if (d.id.type === 'Identifier') aliasMap.set(d.id.name, spec || '')
          }
        } else if (d.id?.type === 'ObjectPattern' && d.init?.type === 'CallExpression' && memberChainName(d.init.callee) === 'require') {
          const spec = staticStringValue(d.init.arguments?.[0])
          if (spec) resolveImportSpec(file, spec, imports, markUncertain)
          else markUncertain()
          for (const prop of d.id.properties) {
            if (prop.type === 'Property' && prop.key?.type === 'Identifier' && prop.value?.type === 'Identifier') {
              aliasMap.set(prop.value.name, prop.key.name)
            }
          }
        }
      }
    } else if (decl.type === 'ClassDeclaration' && decl.id?.name) {
      for (const member of decl.body?.body || []) {
        if (member.type === 'MethodDefinition' && member.key?.type === 'Identifier' && member.value) {
          recordFn(member.key.name, member.value, `${decl.id.name}.${member.key.name}`, decl.id.name)
        }
      }
    }
  }

  for (const stmt of ast.body) {
    if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration) handleTopDecl(stmt.declaration)
    else if (stmt.type === 'ExportDefaultDeclaration' && stmt.declaration) handleTopDecl(stmt.declaration)
    else handleTopDecl(stmt)
  }

  // Walk entire AST for dynamic imports/requires/eval and test()/it() + assertion signatures.
  const activeTests = []
  const walkWithTests = (node, parent) => {
    if (!isAstNode(node)) return
    if (node.type === 'ImportExpression') markUncertain()
    if (node.type === 'CallExpression') {
      const callee = node.callee
      if (callee.type === 'Identifier' && callee.name === 'require') {
        const spec = staticStringValue(node.arguments?.[0])
        // Avoid double-counting top-level require already resolved above
        if (!spec) markUncertain()
        else if (parent?.type !== 'VariableDeclarator') resolveImportSpec(file, spec, imports, markUncertain)
      } else if (callee.type === 'Identifier' && (callee.name === 'eval' || callee.name === 'createRequire')) {
        markUncertain()
      } else if (callee.type === 'MemberExpression' && callee.property?.type === 'Identifier' &&
                 (callee.property.name === 'require' || callee.property.name === 'createRequire')) {
        markUncertain()
      }
    }
    if (node.type === 'NewExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'Function') {
      markUncertain()
    }

    if (isTestRegistrationCall(node)) {
      const arg0 = node.arguments?.[0]
      const name = staticStringValue(arg0)
      const isStatic = typeof name === 'string'
      if (!isStatic && node.arguments?.length >= 1) {
        hasDynamicTest = true
      }
      if (isStatic && name.length > 0) {
        testNames.push(name)
        const callback = node.arguments.find((a, i) => i > 0 && (a.type === 'ArrowFunctionExpression' || a.type === 'FunctionExpression'))
        const calls = callback ? collectCallsInNode(callback, aliasMap) : []
        tests.push({
          name,
          line: node.loc?.start?.line || 1,
          endLine: node.loc?.end?.line || 1,
          calls,
        })
        if (!assertionsByTest[name]) assertionsByTest[name] = []
        activeTests.push(name)
        if (callback) walkWithTests(callback.body, callback)
        activeTests.pop()
        return
      }
    }

    if (activeTests.length > 0 && isAssertOrExpectCall(node)) {
      const curTest = activeTests[activeTests.length - 1]
      // Skip inner expect(x) when parent is expect(x).toBe(...)
      const isInnerExpect = node.callee?.type === 'Identifier' && node.callee.name === 'expect'
      if (!isInnerExpect) {
        assertionsByTest[curTest].push(normalizeAstSlice(node, source))
        // Do not recurse into chained expect(...).matcher(...) inner expect calls as separate assertions.
        const root = node.callee?.type === 'MemberExpression' ? memberRootInfo(node.callee) : null
        if (root?.root === 'expect') return
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue
      const val = node[key]
      if (Array.isArray(val)) {
        for (const item of val) {
          if (isAstNode(item)) walkWithTests(item, node)
        }
      } else if (isAstNode(val)) {
        walkWithTests(val, node)
      }
    }
  }
  walkWithTests(ast, null)

  // Check if file is a pure re-export barrel (allows multi-file barrel exports).
  const isPureBarrel = ast.body.length > 0 && ast.body.every(stmt =>
    (stmt.type === 'ExportNamedDeclaration' && Boolean(stmt.source) && !stmt.declaration) ||
    stmt.type === 'ExportAllDeclaration'
  )

  const uniqueImports = [...new Set(imports)]
  const result = {
    ok: true,
    imports: uniqueImports,
    importSpecs,
    uncertain,
    tests,
    testNames,
    hasDynamicTest,
    assertionsByTest,
    functions,
    isPureBarrel,
    tokens: [...new Set(source.match(/[a-zA-Z_]\w*/g) || [])],
  }
  lruSet(jsCache, cacheKey, result)
  return result
}

let cachedPythonBin = undefined
function findPythonBin() {
  if (cachedPythonBin !== undefined) return cachedPythonBin
  const candidates = process.platform === 'win32'
    ? ['python', 'py', 'python3']
    : ['python3', 'python']
  for (const bin of candidates) {
    const r = spawnSync(bin, ['--version'], { windowsHide: true, timeout: 3000, stdio: 'ignore' })
    if (r.status === 0) {
      cachedPythonBin = bin
      return bin
    }
  }
  cachedPythonBin = null
  return null
}

/**
 * Batch-analyze Python files using stdlib `ast` + `tokenize` in ONE subprocess.
 */
export function analyzePyFiles(entries) {
  const out = Object.create(null)
  const missing = []
  for (const { file, source } of entries) {
    const key = sha(file + '\0' + source)
    const hit = lruGet(pyCache, key)
    if (hit) out[file] = hit
    else missing.push({ file, source, key })
  }
  if (!missing.length) return out

  const py = findPythonBin()
  if (!py) {
    for (const m of missing) out[m.file] = { ok: false, error: 'python-unavailable', unavailable: true }
    return out
  }
  const payload = JSON.stringify({ files: missing.map(m => ({ file: m.file, source: m.source })) })
  const res = spawnSync(py, ['-X', 'utf8', PY_AST_SCRIPT], {
    input: payload,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (res.status !== 0 || !res.stdout) {
    for (const m of missing) out[m.file] = { ok: false, error: res.error?.message || res.stderr || 'py-ast-failed' }
    return out
  }
  try {
    const parsed = JSON.parse(res.stdout)
    const results = parsed?.results || {}
    for (const m of missing) {
      const r = results[m.file] || { ok: false, error: 'missing-result' }
      lruSet(pyCache, m.key, r)
      out[m.file] = r
    }
  } catch (e) {
    for (const m of missing) out[m.file] = { ok: false, error: e?.message || 'py-ast-bad-json' }
  }
  return out
}

export function analyzePyFile(file, source) {
  return analyzePyFiles([{ file, source }])[file]
}

export function clearAstCache() {
  jsCache.clear()
  pyCache.clear()
}
