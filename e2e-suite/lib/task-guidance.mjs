import path from 'node:path'
import { newTestFile, templateFile, templateMethod } from './task-assets.mjs'
import { hash, ignoredFiles } from './fs-utils.mjs'

export function refuse(code, message, action, tool, fields = {}, retryable = true) {
  const error = Error(message)
  error.details = { code, retryable, recovery: { action, tool, ...fields } }
  throw error
}

export function missingCheck(task, assets, test) {
  return task.checks.find(c => c.test === test && c.status !== 'passed' &&
    !task.protectedCases.includes(test) && !task.existing.includes(test) &&
    !task.added.some(a => a.test === test) && !assets.tests.some(t => t.names.includes(test)))
}

function candidates(assets, runner, checks) {
  const py = runner === 'pytest'
  const folders = assets.tests.filter(t => py === t.file.endsWith('.py'))
    .map(t => path.posix.dirname(t.file)).filter(d => /^(tests?|spec|__tests__)(\/|$)/.test(d))
  const dirs = new Set([...new Set(folders)].slice(0, 2))
  dirs.add('tests')
  dirs.add('tests/unit')
  return checks.map(test => {
    // pytest 的用例标识已经包含文件名，不能替它选择另一条路径。
    if (py && test) return { test, paths: [test.split('::')[0]] }
    const slug = (test || 'example').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48).replace(/^-|-$/g, '')
    const stem = !slug || /^(con|prn|aux|nul|com\d|lpt\d)$/.test(slug) ? 'case-' + hash(test).slice(0, 10) : slug
    const names = py ? ['test_example.py','test_example_2.py'] :
      [stem, stem + '-2', stem + '-3', stem + '-' + hash(test || stem).slice(0, 10)].map(n => n + '.test.mjs')
    return { test, paths: [...dirs].flatMap(dir => names.map(name => dir + '/' + name)) }
  })
}

export function recommend(root, assets, runner, checks) {
  if (!checks.length || !['node-test', 'pytest'].includes(runner)) return []
  const groups = candidates(assets, runner, checks)
  const paths = new Set(groups.flatMap(g => g.paths))
  const available = [...paths].filter(file => {
    try { return newTestFile(root, file) }
    catch { return false } // 链接、不可读目录等均不推荐
  })
  const ignored = ignoredFiles(root, available)
  const targets = new Set(available.filter(file => !ignored.has(file)))
  const used = new Set()
  const result = []
  for (const {test, paths} of groups) {
    const file = paths.find(p => targets.has(p) && (!test || templateFile(runner, p, test)) && !used.has(p.toLowerCase()))
    if (!file) continue
    used.add(file.toLowerCase())
    result.push({test, file})
  }
  return result
}

export function projectHints(root, assets, runner) {
  const testFiles = assets.tests.map(t => t.file)
  try { return {testFiles, recommendedTestFile: recommend(root, assets, runner, [null])[0]?.file ?? null} }
  catch { return {testFiles, recommendedTestFile: null, reason: 'guidance-unavailable'} }
}

export function guidance(root, task, assets, reason) {
  const protectedFiles = Object.keys(task.frozen)
  if (reason) return { protectedFiles, methodIds: [], eligibleChecks: [], recommendations: [], canBackfill: false, reason }
  const methodIds = task.methods.filter(m => m.sideEffects === false &&
    assets.methods.some(entry => entry.id === m.id && templateMethod(task.runner, entry))).map(m => m.id)
  const checks = !methodIds.length ? [] : task.checks.map(c => c.test).filter(test => missingCheck(task, assets, test))
  const recommendations = recommend(root, assets, task.runner, checks)
  const eligibleChecks = recommendations.map(item => item.test)
  const blocked = !methodIds.length ? 'no-pure-method' : !checks.length ? 'no-missing-check'
    : !eligibleChecks.length ? 'no-target' : null
  const boundaryTargets = []
  if (task.assessment?.boundaryGaps?.length && ['node-test', 'pytest'].includes(task.runner)) {
    const usedFiles = new Set(recommendations.map(r => r.file.toLowerCase()))
    const seenMethods = new Set()
    for (const gap of task.assessment.boundaryGaps) {
      if (seenMethods.has(gap.method)) continue
      const entries = assets.methods.filter(m => m.id === gap.method)
      if (entries.length !== 1 || !task.files.includes(entries[0].file) || !templateMethod(task.runner, entries[0])) continue
      seenMethods.add(gap.method)
      const slug = entries[0].name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'method'
      const pySlug = entries[0].name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'method'
      const probeLabel = task.runner === 'pytest'
        ? `tests/test_boundary_${pySlug}.py::test_boundary_${pySlug}`
        : `boundary-${slug}`
      const rec = recommend(root, assets, task.runner, [probeLabel]).find(r => !usedFiles.has(r.file.toLowerCase()))
      if (rec) usedFiles.add(rec.file.toLowerCase())
      boundaryTargets.push({
        method: gap.method,
        file: gap.file,
        kind: gap.kind,
        severity: gap.severity,
        suggestedTestFile: rec?.file ?? null,
      })
    }
  }
  return {
    protectedFiles, methodIds, eligibleChecks, recommendations, canBackfill: !blocked, reason: blocked,
    ...(boundaryTargets.length ? { boundaryTargets } : {}),
  }
}
