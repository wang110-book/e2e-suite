import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { inventory } from './task-assets.mjs'
import { git, hash, isTest, localFile } from './fs-utils.mjs'
import { methodTargets, methodWasCalled } from './method-evidence.mjs'
import { protectionFor } from './project-store.mjs'
import { getGitStatusSync, invalidateGitStatusCache } from './git-status-cache.mjs'
import { parseJsAst, analyzeJsFile, analyzePyFile } from './code-ast.mjs'

// 仅在自动交付时使用。只读当前 Git 模块，不运行项目脚本或写入测试文件。
const inTests = f => isTest(f) || /(^|\/)(tests?|spec|__tests__|fixtures|mocks|harness|testdata)\//i.test(f)
const isExemptTestSupport = f => /(^|\/)(tests?|spec|__tests__)\/(harness|fixtures|mocks|__mocks__|factories|testdata|__fixtures__)\//i.test(f)
const isProtectedTestFile = f => !isExemptTestSupport(f) && (isTest(f) || /(^|\/)(tests?|spec|__tests__)\//i.test(f))
const sensitive = /(^|[\/._-])(auth|permissions?|security|billing|payments?|migrations?|schema|shared|common|config|database|db|index)([\/._-]|$)/i
const split = s => s.split('\0').filter(Boolean)

// 只复用已固定提交的路径清单。始终重新检查工作树、基线和内容摘要。
const trees = new Map()
const additiveResults = new Map()
function pathsAt(root,commit) {
  if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(commit)) throw Error('无效提交')
  const key = JSON.stringify([root,commit])
  if (trees.has(key)) return trees.get(key)
  const paths = new Set(split(git(root,'--no-replace-objects','ls-tree','-r','--name-only','-z',commit,'--','.')))
  if (paths.size <= 20000) {
    if (trees.size >= 4) trees.delete(trees.keys().next().value)
    trees.set(key,paths)
  }
  return paths
}

function isApprovedFrozenFile(root, baseline, rel) {
  if (!baseline?.approvedFiles || typeof baseline.approvedFiles !== 'object') return false
  if (!Object.hasOwn(baseline.approvedFiles, rel)) return false
  try {
    return hash(fs.readFileSync(localFile(root, rel))) === baseline.approvedFiles[rel]
  } catch {
    return false
  }
}

const FORBIDDEN_ADDITIVE_TAIL_RE = /\.(?:only|skip|todo)\s*\(|\b(?:fit|fdescribe|xit|xdescribe|xtest|ftest)\s*\(|\b(?:before|after|beforeEach|afterEach|beforeAll|afterAll)\s*\(|\b(?:pytest\.mark\.skip|pytest\.mark\.xfail|unittest\.skip|skipTest)\b|\b(?:process\.exit|mock\.method)\s*\(/
const ALLOWED_TOP_TEST_CALLEES = new Set(['test', 'it', 'describe', 'suite'])
const JS_TEST_CALLEES = new Set(['test', 'it'])
const JS_SUITE_CALLEES = new Set(['describe', 'suite'])
const JS_EQ_ASSERT_METHODS = new Set(['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual'])
const JS_EQ_EXPECT_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual'])
const JS_TRUTH_EXPECT_MATCHERS = new Set(['toBeTruthy', 'toBeFalsy', 'toBeDefined', 'toBeNull'])

function isLiteralOrUnaryLiteral(node) {
  if (!node) return false
  if (node.type === 'Literal') return true
  if (node.type === 'UnaryExpression' && (node.operator === '-' || node.operator === '+' || node.operator === '!') && node.argument?.type === 'Literal') {
    return true
  }
  return false
}

function isSameIdentifier(a, b) {
  return Boolean(a && b && a.type === 'Identifier' && b.type === 'Identifier' && a.name === b.name)
}

function isTautologicalJsPair(a, b) {
  if (!a || !b) return true
  if (isLiteralOrUnaryLiteral(a) && isLiteralOrUnaryLiteral(b)) return true
  if (isSameIdentifier(a, b)) return true
  return false
}

function walkJsNode(node, visitor) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walkJsNode(item, visitor)
    return
  }
  if (typeof node.type !== 'string') return
  visitor(node)
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue
    const val = node[key]
    if (val && typeof val === 'object') walkJsNode(val, visitor)
  }
}

function hasNonTautologicalJsAssertion(fnBody) {
  let found = false
  walkJsNode(fnBody, node => {
    if (found || node.type !== 'CallExpression') return
    const callee = node.callee
    const args = node.arguments || []
    // assert(x)
    if (callee?.type === 'Identifier' && callee.name === 'assert') {
      if (args.length >= 1 && !isLiteralOrUnaryLiteral(args[0])) found = true
      return
    }
    // assert.<method>(...)
    if (callee?.type === 'MemberExpression' && !callee.computed &&
        callee.object?.type === 'Identifier' && callee.object.name === 'assert' &&
        callee.property?.type === 'Identifier') {
      const method = callee.property.name
      if (method === 'ok') {
        if (args.length >= 1 && !isLiteralOrUnaryLiteral(args[0])) found = true
        return
      }
      if (JS_EQ_ASSERT_METHODS.has(method)) {
        if (args.length >= 2 && !isTautologicalJsPair(args[0], args[1])) found = true
        return
      }
      found = true
      return
    }
    // expect(a)[.not|.resolves|.rejects].<matcher>(b?)
    if (callee?.type === 'MemberExpression' && !callee.computed && callee.property?.type === 'Identifier') {
      const matcher = callee.property.name
      let cur = callee.object
      while (cur?.type === 'MemberExpression' && !cur.computed &&
             cur.property?.type === 'Identifier' &&
             (cur.property.name === 'not' || cur.property.name === 'resolves' || cur.property.name === 'rejects')) {
        cur = cur.object
      }
      if (cur?.type === 'CallExpression' && cur.callee?.type === 'Identifier' && cur.callee.name === 'expect') {
        const subject = cur.arguments?.[0]
        if (JS_EQ_EXPECT_MATCHERS.has(matcher)) {
          if (subject && args.length >= 1 && !isTautologicalJsPair(subject, args[0])) found = true
        } else if (JS_TRUTH_EXPECT_MATCHERS.has(matcher)) {
          if (subject && !isLiteralOrUnaryLiteral(subject)) found = true
        } else {
          found = true
        }
      }
    }
  })
  return found
}

function validateTailStatements(stmts, stats) {
  for (const stmt of stmts) {
    if (stmt.type !== 'ExpressionStatement' || stmt.expression?.type !== 'CallExpression') return false
    const call = stmt.expression
    if (call.callee?.type !== 'Identifier' || !ALLOWED_TOP_TEST_CALLEES.has(call.callee.name)) return false
    const kind = call.callee.name
    const fn = [...(call.arguments || [])].reverse().find(a => a && (a.type === 'ArrowFunctionExpression' || a.type === 'FunctionExpression'))
    if (!fn || !fn.body) return false
    if (JS_SUITE_CALLEES.has(kind)) {
      if (fn.body.type !== 'BlockStatement' || !Array.isArray(fn.body.body) || fn.body.body.length === 0) return false
      if (!validateTailStatements(fn.body.body, stats)) return false
    } else if (JS_TEST_CALLEES.has(kind)) {
      stats.testCount += 1
      if (!hasNonTautologicalJsAssertion(fn.body)) return false
    }
  }
  return true
}

function sameAssertionArrays(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function isTautologicalPyAssertionLine(line) {
  const s = line.trim()
  if (/^assert\s+(?:True|1|\d+|"[^"]+"|'[^']+')\s*(?:,.*)?$/.test(s)) return true
  const eq = /^assert\s+([^,=]+?)\s*==\s*([^,=]+?)\s*(?:,.*)?$/.exec(s)
  if (eq) {
    const l = eq[1].trim(), r = eq[2].trim()
    if (l === r) return true
    const litRe = /^(?:-?\d+(?:\.\d+)?|True|False|None|"[^"]*"|'[^']*')$/
    if (litRe.test(l) && litRe.test(r)) return true
  }
  const ue = /^self\.assert(?:Equal|Is)\s*\(\s*([^,]+?)\s*,\s*([^,)]+?)\s*(?:,.*)?\)/.exec(s)
  if (ue) {
    const l = ue[1].trim(), r = ue[2].trim()
    if (l === r) return true
    const litRe = /^(?:-?\d+(?:\.\d+)?|True|False|None|"[^"]*"|'[^']*')$/
    if (litRe.test(l) && litRe.test(r)) return true
  }
  if (/^self\.assertTrue\s*\(\s*(?:True|-?[1-9]\d*|"[^"]+"|'[^']+')\s*(?:,.*)?\)/.test(s)) return true
  return false
}

export function isPureAdditiveTestEdit(root, baseline, rel) {
  try {
    if (!baseline?.commit || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(baseline.commit)) return false
    if (typeof rel !== 'string' || !/\.(?:[cm]?[jt]sx?|py)$/i.test(rel)) return false
    const abs = localFile(root, rel)
    const stat = fs.statSync(abs, { throwIfNoEntry: false })
    if (!stat || !stat.isFile() || stat.size > 1024 * 1024) return false
    const raw = fs.readFileSync(abs)
    const cacheKey = JSON.stringify([root, baseline.commit, baseline.id || hash(JSON.stringify(baseline.cases || [])), rel, hash(raw)])
    if (additiveResults.has(cacheKey)) return additiveResults.get(cacheKey)
    const remember = v => {
      if (additiveResults.size >= 64) additiveResults.delete(additiveResults.keys().next().value)
      additiveResults.set(cacheKey, v)
      return v
    }
    const show = spawnSync('git', ['--no-optional-locks', 'show', `${baseline.commit}:${rel}`], {
      cwd: root, encoding: 'utf8', timeout: 5000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
    })
    if (show.status !== 0 || !show.stdout) return remember(false)
    const oldNorm = show.stdout.replace(/\r\n/g, '\n')
    const newNorm = raw.toString('utf8').replace(/\r\n/g, '\n')
    const oldTrimmed = oldNorm.trimEnd()
    if (!oldTrimmed || !newNorm.startsWith(oldTrimmed)) return remember(false)
    const tail = newNorm.slice(oldTrimmed.length).trim()
    if (!tail) return remember(false)
    if (FORBIDDEN_ADDITIVE_TAIL_RE.test(tail)) return remember(false)

    const baselineCaseSet = new Set(Array.isArray(baseline.cases) ? baseline.cases : [])
    if (/\.py$/i.test(rel)) {
      const tailLines = tail.split('\n')
      const addedBlocks = []
      let current = null
      for (const line of tailLines) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const isZeroIndent = /^[^\s]/.test(line)
        if (isZeroIndent) {
          if (!/^(?:async\s+)?def\s+test_\w+\s*\(/.test(trimmed)) return remember(false)
          current = []
          addedBlocks.push(current)
        } else if (current) {
          current.push(trimmed)
        } else {
          return remember(false)
        }
      }
      if (!addedBlocks.length) return remember(false)
      for (const block of addedBlocks) {
        const asserts = block.filter(l => /^assert\b|^self\.assert\w+\s*\(/.test(l))
        if (!asserts.length || !asserts.some(l => !isTautologicalPyAssertionLine(l))) return remember(false)
      }
      const oldAst = analyzePyFile(rel, oldNorm)
      const newAst = analyzePyFile(rel, newNorm)
      if (!oldAst?.ok || !newAst?.ok) return remember(false)
      const pyTestIds = ast => Array.isArray(ast?.testNames)
        ? ast.testNames
        : (Array.isArray(ast?.tests) ? ast.tests.map(t => t?.id || t?.name).filter(Boolean) : [])
      const oldSet = new Set(pyTestIds(oldAst))
      const newList = pyTestIds(newAst)
      const newSet = new Set(newList)
      for (const name of oldSet) {
        if (!newSet.has(name)) return remember(false)
        if (!sameAssertionArrays(oldAst.assertionsByTest?.[name] || [], newAst.assertionsByTest?.[name] || [])) return remember(false)
      }
      const addedNames = newList.filter(n => !oldSet.has(n))
      if (!addedNames.length || new Set(addedNames).size !== addedNames.length) return remember(false)
      for (const name of addedNames) {
        if (baselineCaseSet.has(name)) return remember(false)
        if ((newAst.assertionsByTest?.[name] || []).length < 1) return remember(false)
      }
      return remember(true)
    }

    let tailAst = null
    try { tailAst = parseJsAst(tail, { filename: rel }) } catch { return remember(false) }
    if (!tailAst || !Array.isArray(tailAst.body) || tailAst.body.length === 0) return remember(false)
    const stats = { testCount: 0 }
    if (!validateTailStatements(tailAst.body, stats) || stats.testCount < 1) return remember(false)

    const oldAst = analyzeJsFile(rel, oldNorm)
    const newAst = analyzeJsFile(rel, newNorm)
    if (!oldAst?.ok || !newAst?.ok) return remember(false)
    const oldSet = new Set(oldAst.testNames || [])
    const newList = newAst.testNames || []
    const newSet = new Set(newList)
    for (const name of oldSet) {
      if (!newSet.has(name)) return remember(false)
      if (!sameAssertionArrays(oldAst.assertionsByTest?.[name] || [], newAst.assertionsByTest?.[name] || [])) return remember(false)
    }
    const addedNames = newList.filter(n => !oldSet.has(n))
    if (!addedNames.length || new Set(addedNames).size !== addedNames.length) return remember(false)
    for (const name of addedNames) {
      if (baselineCaseSet.has(name)) return remember(false)
      if ((newAst.assertionsByTest?.[name] || []).length < 1) return remember(false)
    }
    return remember(true)
  } catch {
    return false
  }
}

export function clearDeliveryCache() { trees.clear(); additiveResults.clear(); invalidateGitStatusCache() }

function snapshot(root, baseline, head, risk, gitSnap = null) {
  if (!head) return {issue:'missing-revision'}
  const snap = gitSnap || getGitStatusSync(root, { fresh: true, needPrefix: true })
  if (!snap.ok || !snap.isRepo || snap.unparsed) throw Error('无法读取工作树状态')
  if (!snap.entries.length) return { issue:'no-current-delta' }
  if (snap.entries.some(e => !e.exactPrefixMatch)) throw Error('模块路径已变化')
  const entries = snap.entries.map(e => e.v1Row)
  const changed = snap.entries.map(e => e.relPath)
  if (changed.every(f=>/^(?:(?:README|CHANGELOG|CONTRIBUTING)(?:\.[\w-]+)?|docs\/.+)\.md$/i.test(f))) {
    return {issue:'docs-only'}
  }
  if (!baseline || baseline.runner !== 'node-test') return { issue:'baseline-required' }
  if (baseline.failing.length || baseline.skipped) return { issue:'historical-evidence' }
  const tracked = pathsAt(root,head)
  const original = baseline.commit === head
    ? changed
    : split(git(root,'diff','--name-only','--relative','--no-renames','-z',baseline.commit,'--','.'))
  const originalFiles = baseline.commit === head ? tracked : pathsAt(root,baseline.commit)
  const additiveCache = new Map()
  const isAdditiveMemo = f => {
    if (!additiveCache.has(f)) additiveCache.set(f, isPureAdditiveTestEdit(root, baseline, f))
    return additiveCache.get(f)
  }
  const isExemptFrozen = f => isApprovedFrozenFile(root, baseline, f) || isAdditiveMemo(f)
  const frozenFiles = [...new Set([
    ...changed.filter(f => isProtectedTestFile(f) && tracked.has(f) && !isExemptFrozen(f)),
    ...original.filter(f => isProtectedTestFile(f) && originalFiles.has(f) && !isExemptFrozen(f)),
  ])]
  if (frozenFiles.length) return { issue:'frozen-test', file:frozenFiles[0], frozenFiles }
  const additiveFrozenFiles = changed.filter(f =>
    isProtectedTestFile(f) && tracked.has(f) && !isApprovedFrozenFile(root, baseline, f) && isAdditiveMemo(f)
  )
  if (additiveFrozenFiles.length > 0 && changed.every(f => additiveFrozenFiles.includes(f) || (isTest(f) && !tracked.has(f)))) {
    return { issue: 'additive-tests-only', additiveFiles: additiveFrozenFiles }
  }
  if (risk || entries.some(s=>!/^(\?\?| M|M |MM|A |AM)/.test(s)) ||
      changed.some(f=>!/\.[cm]?js$/.test(f) || sensitive.test(f))) return { issue:risk || 'sensitive-change' }
  const graph = new Map()
  const assets = inventory(root, graph, snap)
  const tests = new Set(assets.tests.map(t=>t.file))
  if (changed.some(f=>!graph.has(f) || graph.get(f).uncertain || graph.get(f).imports.some(p=>!graph.has(p)))) return { issue:'unknown-dependency' }
  const frozenTracked = changed.filter(f=>tests.has(f) && tracked.has(f) && !isExemptFrozen(f))
  if (frozenTracked.length) return {issue:'frozen-test', file:frozenTracked[0], frozenFiles:frozenTracked}
  const implementation = changed.filter(f=>!tests.has(f))
  if (implementation.length !== 1 || inTests(implementation[0])) return { issue:'complex-scope' }
  const file = implementation[0]
  if ([...graph].some(([f,v])=>!tests.has(f) && (v.uncertain || v.imports.includes(file)))) return { issue:'shared-dependency' }
  const added = assets.tests.filter(t=>changed.includes(t.file) && !tracked.has(t.file) && isTest(t.file))
  const linked = added.filter(t=>graph.get(t.file).imports.includes(file))
  if (!linked.length || added.some(t=>!t.names.length)) return { issue:'new-test-required' }
  const names = added.flatMap(t=>t.names)
  if (names.some(n=>baseline.cases.includes(n)) || new Set(names).size !== names.length) return { issue:'ambiguous-new-test' }
  const methods = assets.methods.filter(m=>m.file===file)
  if (!methods.length || methods.length>50) return {issue:'complex-scope'}
  const targets = methodTargets(root,assets,methods)
  if (targets.length!==methods.length) return {issue:'ambiguous-method'}
  const testFiles = new Set(linked.map(t => fs.realpathSync.native(localFile(root, t.file))))
  const digest = hash(JSON.stringify([baseline.id,head,entries.sort(),assets.hashes]))
  return { digest, file, files:added.map(t=>t.file), names, methods, targets, testFiles }
}

export function inspectDelivery(root, baseline, head, risk, gitSnap = null) {
  try { return snapshot(root,baseline,head,risk,gitSnap) }
  catch { return { issue:'inventory-unavailable' } }
}

export function deliveryResult(root, before, passed, observed, methodEvidence) {
  if (before.issue) return before.issue
  if (observed.skipped || before.names.some(n=>!passed.has(n))) return 'new-test-unverified'
  if (!before.methods.some(m=>methodWasCalled(methodEvidence,m))) return 'missing-call-evidence'
  try {
    const head = git(root,'rev-parse','--verify','HEAD').trim()
    const after = snapshot(root,protectionFor(root),head)
    if (before.digest !== after.digest) return 'workspace-changed'
  } catch { return 'workspace-changed' }
  return null
}
