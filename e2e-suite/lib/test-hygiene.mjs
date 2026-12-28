/**
 * Lightweight advisory test hygiene & coupling analysis.
 *
 * Strictly advisory: never alters gate pass/block/unevaluated verdicts and
 * never spawns test runners or external processes. Opt-out: TEST_GATE_HYGIENE=0.
 */
import fs from 'node:fs'
import path from 'node:path'
import { parseJsAst } from './code-ast.mjs'

const JS_EXT_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i
const PY_EXT_RE = /\.py$/i
const TEST_FILE_RE = /(?:^|\/)(?:test\.[cm]?[jt]sx?|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|test_[^/]+\.py|[^/]+_test\.py)$/i
const EXEMPT_DIR_RE = /(?:^|\/)(?:node_modules|\.git|dist|build|coverage|vendor|__pycache__|fixtures|mocks|__mocks__|factories|testdata|__fixtures__|harness)\//i
const INTERNAL_IMPORT_RE = /(?:^|\/)(?:internal|_internal|private|vendor)\//i
const MAX_FILE_BYTES = 256 * 1024
const DEFAULT_MAX_EXISTING = 150
const DEFAULT_MAX_MS = 150
const MAX_WARNINGS = 3

const BOILERPLATE_SYMBOLS = new Set([
  'test', 'describe', 'it', 'before', 'after', 'beforeEach', 'afterEach', 'suite',
  'assert', 'expect', 'equal', 'strictEqual', 'notEqual', 'deepEqual', 'deepStrictEqual',
  'ok', 'match', 'doesNotMatch', 'throws', 'doesNotThrow', 'rejects', 'doesNotReject', 'fail',
  'toBe', 'toEqual', 'toStrictEqual', 'toContain', 'toMatch', 'toThrow', 'toHaveLength',
  'log', 'warn', 'error', 'info', 'debug', 'join', 'resolve', 'relative', 'dirname', 'basename', 'extname',
  'readFileSync', 'writeFileSync', 'appendFileSync', 'mkdtempSync', 'rmSync', 'mkdirSync', 'existsSync',
  'readdirSync', 'statSync', 'lstatSync', 'unlinkSync', 'copyFileSync', 'renameSync',
  'stringify', 'parse', 'push', 'pop', 'shift', 'unshift', 'map', 'filter', 'reduce', 'forEach',
  'find', 'findIndex', 'slice', 'splice', 'concat', 'includes', 'some', 'every', 'sort', 'reverse',
  'keys', 'values', 'entries', 'from', 'isArray', 'assign', 'hasOwn', 'has', 'get', 'set', 'add', 'delete',
  'trim', 'split', 'replace', 'replaceAll', 'startsWith', 'endsWith', 'toLowerCase', 'toUpperCase',
  'matchAll', 'exec', 'length', 'now', 'min', 'max', 'floor', 'ceil', 'round', 'abs', 'random',
  'Promise', 'Error', 'TypeError', 'Set', 'Map', 'Object', 'Array', 'String', 'Number', 'Boolean', 'JSON', 'Date', 'Math', 'RegExp',
  'self', 'len', 'str', 'int', 'float', 'bool', 'dict', 'list', 'set', 'tuple', 'range', 'print', 'open',
  'assertEqual', 'assertNotEqual', 'assertTrue', 'assertFalse', 'assertIsNone', 'assertIsNotNone',
  'assertIn', 'assertNotIn', 'assertRaises', 'subTest', 'skipTest', 'raises', 'parametrize', 'fixture',
  'require', 'module', 'exports', 'process', 'Buffer', 'console', 'tmpdir', 'setTimeout', 'clearTimeout',
])

const GENERIC_STEMS = new Set([
  'index', 'main', 'app', 'util', 'utils', 'helper', 'helpers', 'common', 'shared',
  'config', 'types', 'constants', 'lib', 'test', 'tests', 'setup', 'spec',
])

function hygieneDisabled() {
  return process.env.TEST_GATE_HYGIENE === '0'
}

function normRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '')
}

export function detectTestLayer(relPath) {
  const r = normRel(relPath).toLowerCase()
  if (/(?:^|\/)unit\//.test(r)) return 'unit'
  if (/(?:^|\/)api\//.test(r)) return 'api'
  if (/(?:^|\/)integration\//.test(r)) return 'integration'
  if (/(?:^|\/)e2e\//.test(r)) return 'e2e'
  if (/(?:^|\/)ui\//.test(r)) return 'ui'
  return 'other'
}

export function isHygieneTestFile(relPath, _content = null) {
  const r = normRel(relPath)
  if (!r || EXEMPT_DIR_RE.test(r)) return false
  return TEST_FILE_RE.test(r)
}

function resolveRelativeImport(fromRel, spec) {
  if (!spec || typeof spec !== 'string') return ''
  const clean = spec.split(/[?#]/, 1)[0]
  if (!clean.startsWith('./') && !clean.startsWith('../')) return ''
  const dir = path.posix.dirname(normRel(fromRel))
  const joined = path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, clean))
  return joined.replace(/^\.\//, '').replace(/\.(?:[cm]?js|jsx|[cm]?ts|tsx|py)$/i, '')
}

function fileStem(relPath) {
  const base = path.posix.basename(normRel(relPath))
  return base
    .replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/i, '')
    .replace(/^test_|\.py$|_test\.py$/gi, '')
    .toLowerCase()
}

function isMeaningfulSymbol(name) {
  return typeof name === 'string' && name.length >= 3 && !BOILERPLATE_SYMBOLS.has(name) && !/^[A-Z0-9_]+$/.test(name)
}

function walkEstree(node, visitor) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walkEstree(item, visitor)
    return
  }
  if (typeof node.type !== 'string') return
  visitor(node)
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'parent') continue
    const val = node[key]
    if (val && typeof val === 'object') walkEstree(val, visitor)
  }
}

function stripPyCommentsAndStrings(source) {
  return String(source || '')
    .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, ' ')
    .replace(/#[^\n\r]*/g, '')
}

function extractPyProfile(relPath, content) {
  const localImports = new Set()
  const rawRelativeImports = []
  const importedSymbols = new Set()
  const calledSymbols = new Set()
  const stripped = stripPyCommentsAndStrings(content)
  const dir = path.posix.dirname(normRel(relPath))

  for (const line of stripped.split(/\r?\n/)) {
    const fromM = line.match(/^\s*from\s+(\.*[\w.]*)\s+import\s+(.+)$/)
    if (fromM) {
      const mod = fromM[1]
      const syms = fromM[2].split(',').map(s => s.trim().split(/\s+as\s+/i)[0].trim())
      for (const s of syms) {
        if (s && s !== '*' && isMeaningfulSymbol(s)) importedSymbols.add(s)
      }
      if (mod.startsWith('.')) {
        const dots = (mod.match(/^\.+/) || [''])[0].length
        const rest = mod.slice(dots).replace(/\./g, '/')
        const prefix = dots > 1 ? '../'.repeat(dots - 1) : './'
        const rawSpec = prefix + rest
        rawRelativeImports.push(rawSpec)
        const resolved = path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, rawSpec)).replace(/^\.\//, '')
        if (resolved) localImports.add(resolved)
      } else if (mod) {
        const parts = mod.split('.')
        if (INTERNAL_IMPORT_RE.test(parts.join('/') + '/')) {
          rawRelativeImports.push(parts.join('/'))
        }
        // Only treat non-stdlib multi-segment or local-looking names cautiously; record top-level module for matching.
        const modPath = mod.replace(/\./g, '/')
        if (mod.includes('.') || !['os', 'sys', 're', 'json', 'math', 'time', 'pathlib', 'unittest', 'pytest', 'typing', 'dataclasses', 'collections', 'itertools', 'functools', 'subprocess', 'tempfile', 'shutil', 'io', 'copy', 'random', 'hashlib', 'datetime', 'contextlib', 'asyncio'].includes(parts[0])) {
          localImports.add(modPath)
        }
      }
      continue
    }
    const impM = line.match(/^\s*import\s+(.+)$/)
    if (impM) {
      for (const part of impM[1].split(',')) {
        const mod = part.trim().split(/\s+as\s+/i)[0].trim()
        if (!mod) continue
        if (INTERNAL_IMPORT_RE.test(mod.replace(/\./g, '/') + '/')) {
          rawRelativeImports.push(mod.replace(/\./g, '/'))
        }
        if (!['os', 'sys', 're', 'json', 'math', 'time', 'pathlib', 'unittest', 'pytest', 'typing', 'dataclasses', 'collections', 'itertools', 'functools', 'subprocess', 'tempfile', 'shutil', 'io', 'copy', 'random', 'hashlib', 'datetime', 'contextlib', 'asyncio'].includes(mod.split('.')[0])) {
          localImports.add(mod.replace(/\./g, '/'))
        }
      }
    }
  }

  for (const m of stripped.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
    const name = m[1]
    if (isMeaningfulSymbol(name)) calledSymbols.add(name)
  }

  const features = new Set()
  for (const imp of localImports) features.add('imp:' + imp)
  for (const sym of importedSymbols) features.add('sym:' + sym)
  for (const sym of calledSymbols) {
    if (importedSymbols.has(sym)) features.add('sym:' + sym)
  }

  return {
    file: normRel(relPath),
    layer: detectTestLayer(relPath),
    stem: fileStem(relPath),
    localImports: [...localImports],
    rawRelativeImports,
    importedSymbols: [...importedSymbols],
    calledSymbols: [...calledSymbols],
    features,
  }
}

export function extractTestProfile(_projectRoot, relPath, content) {
  const r = normRel(relPath)
  const text = typeof content === 'string' ? content : ''
  if (PY_EXT_RE.test(r)) return extractPyProfile(r, text)

  const localImports = new Set()
  const rawRelativeImports = []
  const importedSymbols = new Set()
  const calledSymbols = new Set()

  if (JS_EXT_RE.test(r) && text.length > 0 && text.length <= MAX_FILE_BYTES) {
    let ast = null
    try { ast = parseJsAst(text, { filename: r }) } catch { ast = null }
    if (ast) {
      walkEstree(ast, node => {
        if (node.type === 'ImportDeclaration' && typeof node.source?.value === 'string') {
          const spec = node.source.value
          if (spec.startsWith('./') || spec.startsWith('../')) {
            rawRelativeImports.push(spec)
            const resolved = resolveRelativeImport(r, spec)
            if (resolved) localImports.add(resolved)
          }
          for (const s of node.specifiers || []) {
            if (s.type === 'ImportSpecifier' && s.imported) {
              const name = s.imported.name || s.imported.value
              if (isMeaningfulSymbol(name)) importedSymbols.add(name)
            } else if (s.type === 'ImportDefaultSpecifier' && s.local?.name) {
              if (isMeaningfulSymbol(s.local.name)) importedSymbols.add(s.local.name)
            }
          }
          return
        }
        if (node.type === 'VariableDeclarator' && node.init?.type === 'CallExpression' &&
            node.init.callee?.type === 'Identifier' && node.init.callee.name === 'require' &&
            node.init.arguments?.[0]?.type === 'Literal' && typeof node.init.arguments[0].value === 'string') {
          const spec = node.init.arguments[0].value
          if (spec.startsWith('./') || spec.startsWith('../')) {
            rawRelativeImports.push(spec)
            const resolved = resolveRelativeImport(r, spec)
            if (resolved) localImports.add(resolved)
          }
          if (node.id?.type === 'ObjectPattern') {
            for (const prop of node.id.properties || []) {
              const key = prop.key?.name || prop.key?.value
              if (isMeaningfulSymbol(key)) importedSymbols.add(key)
            }
          }
          return
        }
        if (node.type === 'CallExpression') {
          const callee = node.callee
          if (callee?.type === 'Identifier') {
            if (callee.name === 'require' && node.arguments?.[0]?.type === 'Literal' && typeof node.arguments[0].value === 'string') {
              const spec = node.arguments[0].value
              if (spec.startsWith('./') || spec.startsWith('../')) {
                rawRelativeImports.push(spec)
                const resolved = resolveRelativeImport(r, spec)
                if (resolved) localImports.add(resolved)
              }
            } else if (isMeaningfulSymbol(callee.name)) {
              calledSymbols.add(callee.name)
            }
          } else if (callee?.type === 'MemberExpression' && !callee.computed && callee.property?.type === 'Identifier') {
            if (isMeaningfulSymbol(callee.property.name)) calledSymbols.add(callee.property.name)
          }
        }
      })
    }
  }

  const features = new Set()
  for (const imp of localImports) features.add('imp:' + imp)
  for (const sym of importedSymbols) features.add('sym:' + sym)
  for (const sym of calledSymbols) features.add('sym:' + sym)

  return {
    file: r,
    layer: detectTestLayer(r),
    stem: fileStem(r),
    localImports: [...localImports],
    rawRelativeImports,
    importedSymbols: [...importedSymbols],
    calledSymbols: [...calledSymbols],
    features,
  }
}

export function checkTestCoupling(projectRoot, relPath, content, profile = null) {
  if (hygieneDisabled()) return []
  const r = normRel(relPath)
  if (!isHygieneTestFile(r, content)) return []
  const prof = profile || extractTestProfile(projectRoot, r, content)
  const warnings = []

  const maxImports = prof.layer === 'unit' ? 4 : 8
  if (prof.localImports.length > maxImports) {
    warnings.push({
      code: 'high-import-fanout',
      file: r,
      layer: prof.layer,
      importCount: prof.localImports.length,
      threshold: maxImports,
      msg: `测试文件本地依赖过多：${r} 导入了 ${prof.localImports.length} 个本地模块（${prof.layer} 建议 ≤ ${maxImports}）`,
      fix: '只测目标模块公开行为，将无关模块依赖移出或拆分到独立测试文件。',
    })
  }

  const internalHits = prof.rawRelativeImports.filter(spec => {
    const norm = spec.replace(/\\/g, '/')
    if (INTERNAL_IMPORT_RE.test(norm)) return true
    if (prof.layer === 'unit') {
      const hops = (norm.match(/^\.\.\//g) || []).length
      const leading = norm.match(/^(?:\.\.\/)+/)?.[0] || ''
      const hopCount = leading ? leading.length / 3 : hops
      if (hopCount >= 3) return true
    }
    return false
  })
  if (internalHits.length > 0) {
    warnings.push({
      code: 'deep-internal-import',
      file: r,
      targets: internalHits.slice(0, 4),
      msg: `测试文件存在深层/内部路径依赖：${r} 引用了 ${internalHits.slice(0, 3).join('、')}`,
      fix: '优先通过公开入口引用目标模块，避免深层相对路径或直接耦合 internal/private/vendor 目录。',
    })
  }

  return warnings
}

function readSmallFile(projectRoot, relPath) {
  try {
    const abs = path.join(projectRoot, relPath)
    const st = fs.statSync(abs)
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null
    return fs.readFileSync(abs, 'utf8')
  } catch {
    return null
  }
}

export function checkTestRedundancy(projectRoot, targetFiles, allTestFiles = [], opts = {}) {
  if (hygieneDisabled()) return []
  const targets = Array.isArray(targetFiles) ? targetFiles.map(normRel).filter(f => isHygieneTestFile(f)) : []
  if (!targets.length) return []
  const maxExisting = Number.isInteger(opts.maxExisting) && opts.maxExisting > 0 ? opts.maxExisting : DEFAULT_MAX_EXISTING
  const maxMs = Number.isFinite(opts.maxMs) && opts.maxMs > 0 ? opts.maxMs : DEFAULT_MAX_MS
  const deadline = Date.now() + maxMs

  const targetProfiles = []
  for (const rel of targets) {
    const content = (opts.targetContents && typeof opts.targetContents[rel] === 'string')
      ? opts.targetContents[rel]
      : readSmallFile(projectRoot, rel)
    if (content === null) continue
    const prof = extractTestProfile(projectRoot, rel, content)
    if (prof.localImports.length >= 1 && prof.features.size >= 2) {
      targetProfiles.push(prof)
    }
  }
  if (!targetProfiles.length) return []

  const existingList = Array.isArray(allTestFiles)
    ? allTestFiles.map(normRel).filter(f => isHygieneTestFile(f)).slice(0, maxExisting)
    : []
  if (!existingList.length) return []

  const targetSet = new Set(targetProfiles.map(p => p.file))
  const existingProfiles = []
  for (const rel of existingList) {
    if (Date.now() > deadline) break
    if (targetSet.has(rel)) continue
    const content = readSmallFile(projectRoot, rel)
    if (content === null) continue
    const prof = extractTestProfile(projectRoot, rel, content)
    if (prof.localImports.length >= 1 && prof.features.size >= 2) {
      existingProfiles.push(prof)
    }
  }

  const warnings = []
  for (const tp of targetProfiles) {
    if (Date.now() > deadline) break
    const tpImpSet = new Set(tp.localImports)
    const matches = []
    for (const ep of existingProfiles) {
      if (ep.file === tp.file) continue
      const sharedImports = ep.localImports.filter(imp => tpImpSet.has(imp))
      const sameStem = Boolean(tp.stem && ep.stem && tp.stem === ep.stem && !GENERIC_STEMS.has(tp.stem))
      if (!sharedImports.length && !sameStem) continue
      let sharedFeatures = 0
      for (const feat of tp.features) {
        if (ep.features.has(feat)) sharedFeatures += 1
      }
      const overlapRatio = sharedFeatures / tp.features.size
      const sameLayer = tp.layer === ep.layer
      const threshold = sameLayer ? 0.75 : 0.90
      if (overlapRatio >= threshold) {
        matches.push({
          file: tp.file,
          overlapsWith: ep.file,
          overlapRatio: Number(overlapRatio.toFixed(2)),
          sameLayer,
          sharedTargets: sharedImports.slice(0, 4),
        })
      }
    }
    matches.sort((a, b) => b.overlapRatio - a.overlapRatio)
    for (const m of matches.slice(0, 2)) {
      warnings.push({
        code: 'duplicate-test-overlap',
        ...m,
        msg: `疑似重复测试：${m.file} 与已有测试 ${m.overlapsWith} 覆盖目标重叠 ${Math.round(m.overlapRatio * 100)}%（${m.sameLayer ? '同层' : '跨层'}）`,
        fix: '先核对已有用例是否已覆盖该行为；若确有新增分支/边界请保留并说明新增价值，否则合并到既有测试文件。',
      })
    }
  }
  return warnings
}

function listCandidateTestsFallback(projectRoot, limit = DEFAULT_MAX_EXISTING) {
  const out = []
  const skip = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', 'vendor', '__pycache__', '.venv', 'venv'])
  const walk = (dir, depth) => {
    if (depth > 4 || out.length >= limit) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (out.length >= limit) return
      if (skip.has(e.name)) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (depth === 0 && !/^(?:tests?|spec|__tests__)$/i.test(e.name)) continue
        walk(full, depth + 1)
      } else {
        const rel = normRel(path.relative(projectRoot, full))
        if (isHygieneTestFile(rel)) out.push(rel)
      }
    }
  }
  walk(projectRoot, 0)
  return out
}

export function inspectTestHygiene(projectRoot, relPath, content, opts = {}) {
  if (hygieneDisabled()) return []
  const r = normRel(relPath)
  if (!isHygieneTestFile(r, content)) return []
  const profile = extractTestProfile(projectRoot, r, content)
  const warnings = checkTestCoupling(projectRoot, r, content, profile)
  if (opts.checkRedundancy !== false && warnings.length < MAX_WARNINGS) {
    const existing = Array.isArray(opts.allTestFiles) && opts.allTestFiles.length
      ? opts.allTestFiles
      : listCandidateTestsFallback(projectRoot, 100)
    const dup = checkTestRedundancy(projectRoot, [r], existing, {
      maxMs: opts.maxMs ?? 100,
      maxExisting: 100,
      targetContents: { [r]: content },
    })
    for (const w of dup) {
      if (warnings.length >= MAX_WARNINGS) break
      warnings.push(w)
    }
  }
  return warnings.slice(0, MAX_WARNINGS)
}

export function computeCouplingMetrics(projectRoot, { dirtyFiles = [], fileDeps = null, cacheFiles = null, allTestFiles = [] } = {}) {
  if (hygieneDisabled()) return null
  const merged = Object.create(null)
  if (cacheFiles && typeof cacheFiles === 'object') {
    for (const [k, entry] of Object.entries(cacheFiles)) {
      if (Array.isArray(entry?.deps)) merged[normRel(k)] = entry.deps.map(normRel)
    }
  }
  if (fileDeps && typeof fileDeps === 'object') {
    for (const [k, list] of Object.entries(fileDeps)) {
      if (Array.isArray(list)) merged[normRel(k)] = list.map(normRel)
    }
  }
  const graphEntries = Object.entries(merged)
  if (!graphEntries.length) return null

  const totalTests = Math.max(graphEntries.length, Array.isArray(allTestFiles) ? allTestFiles.length : 0)
  const dirtyNorm = [...new Set((dirtyFiles || []).map(normRel).filter(Boolean))]
  const testSet = new Set(Array.isArray(allTestFiles) ? allTestFiles.map(normRel) : [])

  const testFanIn = []
  const sourceTargets = []
  for (const rel of dirtyNorm) {
    if (Object.hasOwn(merged, rel) || isHygieneTestFile(rel) || testSet.has(rel)) {
      if (Object.hasOwn(merged, rel)) {
        const depCount = merged[rel].length
        const layer = detectTestLayer(rel)
        const high = (layer === 'unit' && depCount > 15) || depCount > 30
        testFanIn.push({ file: rel, depCount, layer, high })
      }
    } else if (JS_EXT_RE.test(rel) || PY_EXT_RE.test(rel)) {
      sourceTargets.push(rel)
    }
  }

  const sourceBlast = []
  if (sourceTargets.length > 0 && totalTests > 0) {
    const depSets = graphEntries.map(([, deps]) => new Set(deps))
    for (const src of sourceTargets) {
      let affectedTests = 0
      for (const ds of depSets) {
        if (ds.has(src)) affectedTests += 1
      }
      if (affectedTests > 0) {
        const blastRatio = Number((affectedTests / totalTests).toFixed(2))
        const high = totalTests >= 4 && blastRatio >= 0.5
        sourceBlast.push({ file: src, affectedTests, totalTests, blastRatio, high })
      }
    }
  }

  testFanIn.sort((a, b) => b.depCount - a.depCount)
  sourceBlast.sort((a, b) => b.affectedTests - a.affectedTests)

  const topFanIn = testFanIn.slice(0, 5)
  const topBlast = sourceBlast.slice(0, 5)
  if (!topFanIn.length && !topBlast.length) return null
  return { testFanIn: topFanIn, sourceBlast: topBlast }
}
