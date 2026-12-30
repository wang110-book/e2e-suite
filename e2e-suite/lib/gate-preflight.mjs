import fs from 'node:fs'
import path from 'node:path'
import { isNonTriggerDoc, NS_ROOT, NS_EXEMPT, NS_TEST_JS, NS_TEST_PY, looksLikeTestContent, readSampleIfSource } from './gate-namespace.mjs'
import { explicitSuiteFiles } from './runner-detect.mjs'
import { gitChanges, pruneStaleMarker } from './gate-state.mjs'
import { getGitStatusSync } from './git-status-cache.mjs'
import { isIgnorableUntrackedFile } from './smart-schedule.mjs'
import { discoverTestFiles } from './test-cache.mjs'
import { checkTestCoupling, checkTestSmells, checkTestRedundancy } from './test-hygiene.mjs'

export function dirtyPaths(root, st, context) {
  const snap = context.gitSnap ?? (context.gitSnap = getGitStatusSync(root, { fresh: true, needPrefix: true }))
  pruneStaleMarker(root, st, snap)
  let marked = []
  try { marked = fs.readFileSync(st.markerPath, 'utf8').split('\n').filter(Boolean) } catch {}
  const merged = [...new Set([...marked, ...gitChanges(root, context, snap)])]
  // Also catch non-CODE_EXT config edits (tsconfig.json, root *.yaml, .env etc.) that are not pure docs or ignorable tool metadata.
  if (process.env.TEST_GATE_GIT_CHECK !== '0' && snap.isRepo && snap.ok && snap.entries.length) {
    for (const entry of snap.entries) {
      if (!entry.exactPrefixMatch) continue
      const rel = entry.relPath
      if (!rel || isNonTriggerDoc(rel)) continue
      if (entry.xy === '??' && isIgnorableUntrackedFile(rel)) continue
      merged.push(rel)
    }
  }
  return [...new Set(merged)]
}

export function expectedTests(root, files, runner) {
  if (!['node-test', 'pytest', 'unittest', 'vitest', 'jest'].includes(runner)) return []
  const explicit = explicitSuiteFiles(root)
  return files.filter(f => {
    const name = path.basename(f)
    if (!((runner === 'pytest' || runner === 'unittest') ? name.endsWith('.py') : /\.[cm]?[jt]sx?$/i.test(name))) return false
    if (NS_EXEMPT.test(f) || (!NS_ROOT.test(f) && !NS_TEST_PY.test(name) && !NS_TEST_JS.test(name))) return false
    if (!NS_TEST_JS.test(name) && !NS_TEST_PY.test(name) && explicit.has(f.replace(/\\/g, '/'))) return false
    const text = readSampleIfSource(path.join(root, f))
    return text !== null && looksLikeTestContent(text, name)
  })
}

// 只承认有 HEAD、工作树与暂存区均干净的显式准备。获取失败不能解释成干净。
export function cleanRevision(root, st) {
  const snap = getGitStatusSync(root, { fresh: true })
  pruneStaleMarker(root, st, snap)
  if (fs.existsSync(st.markerPath)) return null
  return snap.ok && snap.isRepo && snap.clean && snap.head ? snap.head : null
}

export function estimateExpectedTotal(projectRoot, workspace, protection, selection, expectedFiles) {
  if (!selection) {
    if (protection?.total > 0) return protection.total
    try {
      const archived = listProtectionHistory(workspace)?.[0]
      if (archived?.total > 0) return archived.total
    } catch {}
    try {
      const recent = listRuns(workspace, { limit: 10 }).items || []
      const lastFull = recent.find(r => r.scope === 'full')
      if (lastFull?.id) {
        const total = runDetail(workspace, lastFull.id)?.evidence?.total
        if (total > 0) return total
      }
    } catch {}
  }
  const files = selection?.targets?.length ? selection.targets : expectedFiles
  if (Array.isArray(files) && files.length) {
    let count = 0
    for (const rel of files.slice(0, 200)) {
      try {
        const content = fs.readFileSync(path.join(projectRoot, rel), 'utf8')
        count += testNames(rel, content).length
      } catch {}
    }
    if (count > 0) return count
  }
  return null
}


export function collectAdvisoryHygiene(projectRoot, dirtyFiles, plan, context, { ci = false } = {}) {
  if (!ci && !context.prepare && !context.feedbackOnly && process.env.TEST_GATE_HYGIENE !== '0' && dirtyFiles.length) {
    try {
      const dirtyTestFiles = dirtyFiles
        .filter(f => NS_TEST_JS.test(path.posix.basename(f)) || NS_TEST_PY.test(path.posix.basename(f)))
        .slice(0, 20)
      const hygieneList = []
      for (const rel of dirtyTestFiles) {
        if (hygieneList.length >= 10) break
        try {
          const abs = path.join(projectRoot, rel)
          const stFile = fs.statSync(abs)
          if (!stFile.isFile() || stFile.size > 256 * 1024) continue
          const content = fs.readFileSync(abs, 'utf8')
          for (const w of checkTestCoupling(projectRoot, rel, content)) {
            if (hygieneList.length >= 10) break
            hygieneList.push(w)
          }
          for (const w of checkTestSmells(projectRoot, rel, content)) {
            if (hygieneList.length >= 10) break
            hygieneList.push(w)
          }
        } catch {}
      }
      if (hygieneList.length) context.hygieneWarnings = hygieneList

      const untrackedSet = new Set(
        (context.gitSnap?.entries || [])
          .filter(e => typeof e.v1Row === 'string' && /^(?:\?\?|A |AM)/.test(e.v1Row))
          .map(e => e.relPath)
      )
      const addedTests = dirtyFiles.filter(f => untrackedSet.has(f) && (NS_TEST_JS.test(path.posix.basename(f)) || NS_TEST_PY.test(path.posix.basename(f))))
      if (addedTests.length) {
        const allTests = discoverTestFiles(projectRoot, plan.runner)
        const dupWarnings = checkTestRedundancy(projectRoot, addedTests, allTests)
        if (dupWarnings.length) context.redundancyWarnings = dupWarnings
      }
    } catch {}
  }
}
