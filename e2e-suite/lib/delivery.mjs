import fs from 'node:fs'
import { inventory } from './task-assets.mjs'
import { git, hash, isTest, localFile } from './fs-utils.mjs'
import { methodTargets, methodWasCalled } from './method-evidence.mjs'
import { protectionFor } from './project-store.mjs'
import { getGitStatusSync, invalidateGitStatusCache } from './git-status-cache.mjs'

// 仅在自动交付时使用。只读当前 Git 模块，不运行项目脚本或写入测试文件。
const inTests = f => isTest(f) || /(^|\/)(tests?|spec|__tests__|fixtures|mocks|harness|testdata)\//i.test(f)
const isExemptTestSupport = f => /(^|\/)(tests?|spec|__tests__)\/(harness|fixtures|mocks|__mocks__|factories|testdata|__fixtures__)\//i.test(f)
const isProtectedTestFile = f => !isExemptTestSupport(f) && (isTest(f) || /(^|\/)(tests?|spec|__tests__)\//i.test(f))
const sensitive = /(^|[\/._-])(auth|permissions?|security|billing|payments?|migrations?|schema|shared|common|config|database|db|index)([\/._-]|$)/i
const split = s => s.split('\0').filter(Boolean)

// 只复用已固定提交的路径清单。始终重新检查工作树、基线和内容摘要。
const trees = new Map()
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

export function clearDeliveryCache() { trees.clear(); invalidateGitStatusCache() }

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
  const original = split(git(root,'diff','--name-only','--relative','--no-renames','-z',baseline.commit,'--','.'))
  const originalFiles = pathsAt(root,baseline.commit)
  const frozenFiles = [...new Set([
    ...changed.filter(f => isProtectedTestFile(f) && tracked.has(f) && !isApprovedFrozenFile(root, baseline, f)),
    ...original.filter(f => isProtectedTestFile(f) && originalFiles.has(f) && !isApprovedFrozenFile(root, baseline, f)),
  ])]
  if (frozenFiles.length) return { issue:'frozen-test', file:frozenFiles[0], frozenFiles }
  if (risk || entries.some(s=>!/^(\?\?| M|M |MM|A |AM)/.test(s)) ||
      changed.some(f=>!/\.[cm]?js$/.test(f) || sensitive.test(f))) return { issue:risk || 'sensitive-change' }
  const graph = new Map()
  const assets = inventory(root, graph, snap)
  const tests = new Set(assets.tests.map(t=>t.file))
  if (changed.some(f=>!graph.has(f) || graph.get(f).uncertain || graph.get(f).imports.some(p=>!graph.has(p)))) return { issue:'unknown-dependency' }
  const frozenTracked = changed.filter(f=>tests.has(f) && tracked.has(f) && !isApprovedFrozenFile(root, baseline, f))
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
