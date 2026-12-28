import fs from 'node:fs'
import path from 'node:path'
import {localFile} from './task-assets.mjs'
import {analyzeJsFile,analyzePyFiles} from './code-ast.mjs'

// Historical tests have just been replayed by the full gate. Do not execute
// extracted source or invent expected values. A possible dependency requires review.
function stripParam(name) {
  const idx = typeof name === 'string' ? name.indexOf('[') : -1
  return idx >= 0 ? name.slice(0, idx) : name
}

function resolvePyImportFile(fromFile, imp, fileSet) {
  const dir = path.posix.dirname(fromFile)
  let baseDir = dir
  if (imp.level > 0) {
    for (let i = 1; i < imp.level; i++) baseDir = path.posix.dirname(baseDir)
  }
  const modPath = imp.module ? imp.module.replace(/\./g, '/') : ''
  const prefix = imp.level > 0 ? (baseDir === '.' ? modPath : modPath ? `${baseDir}/${modPath}` : baseDir) : modPath
  const candidates = []
  if (prefix) {
    candidates.push(`${prefix}.py`, `${prefix}/__init__.py`)
  }
  if (imp.name && imp.name !== '*') {
    const sub = prefix ? `${prefix}/${imp.name}` : imp.name
    candidates.push(`${sub}.py`, `${sub}/__init__.py`)
  }
  for (const c of candidates) {
    const norm = path.posix.normalize(c)
    if (fileSet.has(norm)) return norm
  }
  return null
}

function fileInfoMap(root, files) {
  const map = new Map()
  const pyEntries = []
  for (const file of files) {
    let source
    try { source = fs.readFileSync(localFile(root, file), 'utf8') }
    catch { continue }
    if (file.endsWith('.py')) pyEntries.push({ file, source })
    else {
      const ast = analyzeJsFile(file, source)
      map.set(file, { file, ast, py: false })
    }
  }
  if (pyEntries.length) {
    const pyRes = analyzePyFiles(pyEntries)
    for (const { file } of pyEntries) {
      map.set(file, { file, ast: pyRes[file], py: true })
    }
  }
  return map
}

export function historicalImpact(root, assets, task, failing) {
  if (!failing.length) return []
  const failed = new Set(failing)
  const failedBases = new Set(failing.map(stripParam))
  const checks = new Set(task.checks.map(c => c.test))
  const checkBases = new Set([...checks].map(stripParam))

  const methodById = new Map()
  const methodsByFile = new Map()
  const methodsByName = new Map()
  const allFiles = new Set()
  for (const m of assets.methods || []) {
    methodById.set(m.id, m)
    allFiles.add(m.file)
    if (!methodsByFile.has(m.file)) methodsByFile.set(m.file, [])
    methodsByFile.get(m.file).push(m)
    if (!methodsByName.has(m.name)) methodsByName.set(m.name, [])
    methodsByName.get(m.name).push(m)
  }
  const relevantTestFiles = []
  for (const { file, names } of assets.tests || []) {
    allFiles.add(file)
    if (names.some(n => failed.has(n) || failedBases.has(stripParam(n)) || checks.has(n) || checkBases.has(stripParam(n)))) {
      relevantTestFiles.push(file)
    }
  }

  const infoByFile = fileInfoMap(root, [...new Set([...methodsByFile.keys(), ...relevantTestFiles])])

  // Resolve callee name within a file using imported files first, then same-file definitions.
  const resolveTargets = (fromFile, callName, info) => {
    const leaf = callName.includes('.') ? callName.slice(callName.lastIndexOf('.') + 1) : callName
    const hits = new Set()
    const importedFiles = new Set()
    if (info?.ast?.ok) {
      if (info.py) {
        for (const imp of info.ast.imports || []) {
          const target = resolvePyImportFile(fromFile, imp, allFiles)
          if (target) importedFiles.add(target)
        }
      } else {
        for (const target of info.ast.imports || []) {
          if (allFiles.has(target)) importedFiles.add(target)
        }
      }
    }
    for (const m of methodsByFile.get(fromFile) || []) {
      if (m.name === leaf || m.name === callName) hits.add(m.id)
    }
    for (const impFile of importedFiles) {
      for (const m of methodsByFile.get(impFile) || []) {
        if (m.name === leaf || m.name === callName) hits.add(m.id)
      }
    }
    // If file had dynamic/uncertain imports and no exact hit, fall back cautiously to same-name methods.
    if (!hits.size && (!info?.ast?.ok || info.ast.uncertain)) {
      for (const m of methodsByName.get(leaf) || []) hits.add(m.id)
    }
    return hits
  }

  // Build BOTH reverse (callersOf) and forward (calleesOf) call graphs:
  // - reverse finds callers S of a modified helper H that failing tests call;
  // - forward finds shared callees (e.g. stock) reached from a modified caller (e.g. report) or task check.
  const callersOf = new Map()
  const calleesOf = new Map()
  const addEdge = (calleeId, callerId) => {
    if (calleeId === callerId) return
    if (!callersOf.has(calleeId)) callersOf.set(calleeId, new Set())
    callersOf.get(calleeId).add(callerId)
    if (!calleesOf.has(callerId)) calleesOf.set(callerId, new Set())
    calleesOf.get(callerId).add(calleeId)
  }
  for (const [file, defs] of methodsByFile) {
    const info = infoByFile.get(file)
    if (!info?.ast?.ok) continue
    for (const fn of info.ast.functions || []) {
      const caller = defs.find(m => m.name === fn.name && m.definition?.line === fn.line) ||
        defs.find(m => m.name === fn.name)
      if (!caller) continue
      for (const callName of fn.calls || []) {
        for (const calleeId of resolveTargets(file, callName, info)) {
          addEdge(calleeId, caller.id)
        }
      }
    }
  }

  // Map method ID -> failing tests that call it (directly).
  const origins = new Map()
  const checkCallees = new Set()
  for (const file of relevantTestFiles) {
    const info = infoByFile.get(file)
    if (!info?.ast?.ok) continue
    for (const t of info.ast.tests || []) {
      const testId = info.py ? t.id : t.name
      const isFailed = failed.has(testId) || failedBases.has(stripParam(testId))
      const isCheck = checks.has(testId) || checkBases.has(stripParam(testId))
      if (!isFailed && !isCheck) continue
      const matchedFailing = isFailed
        ? failing.filter(n => n === testId || stripParam(n) === stripParam(testId))
        : []
      for (const callName of t.calls || []) {
        for (const calleeId of resolveTargets(file, callName, info)) {
          if (isCheck) checkCallees.add(calleeId)
          for (const fnName of matchedFailing) {
            if (!origins.has(calleeId)) origins.set(calleeId, new Set())
            origins.get(calleeId).add(fnName)
          }
        }
      }
    }
  }

  // Bidirectional BFS from task methods & check callees (forward callees + reverse callers).
  const queue = []
  const visited = new Set()
  const enqueue = id => {
    if (!id || visited.has(id)) return
    visited.add(id)
    queue.push(id)
  }
  for (const m of task.methods || []) {
    if (m.id && methodById.has(m.id)) enqueue(m.id)
    else for (const match of methodsByName.get(m.name) || []) enqueue(match.id)
  }
  for (const id of checkCallees) enqueue(id)

  const affected = new Set()
  while (queue.length) {
    const id = queue.shift()
    for (const test of origins.get(id) || []) affected.add(test)
    for (const callerId of callersOf.get(id) || []) enqueue(callerId)
    for (const calleeId of calleesOf.get(id) || []) enqueue(calleeId)
  }
  return [...affected].sort()
}

// Display-only observations within one baseline. A missing test or incomplete
// run is not a recovery. Callers supply the newest records first.
export function recentFailures(records, baselineId) {
  if (!baselineId) return []
  const cases = new Map()
  const ordered = records.slice().reverse()
  for (let idx = 0; idx < ordered.length; idx++) {
    const run = ordered[idx]
    if (run.protection?.id !== baselineId || run.scope !== 'full' || run.pending ||
        !run.policy?.strict || !Array.isArray(run.passed) ||
        !['strict-failures', 'green'].includes(run.reason)) continue
    const failingList = run.failing || []
    const failingSet = new Set(failingList)
    const order = Number.isFinite(Date.parse(run.at)) ? Date.parse(run.at) : idx
    for (const name of run.passed) {
      if (failingSet.has(name)) continue
      const item = cases.get(name)
      if (item && item.state !== 'recovered') {
        item.state = 'recovered'
        item.recoveredAt = run.at
      }
    }
    for (const name of failingList) {
      const item = cases.get(name) || { name, firstAt: run.at, firstCommit: run.commit, failures: 0, recurrences: 0 }
      if (item.state === 'recovered') item.recurrences++
      item.state = item.recurrences ? 'recurring' : 'failing'
      item.failures++
      item.lastRun = run.id
      item.lastOrder = order
      cases.set(name, item)
    }
  }
  return [...cases.values()]
    .sort((a, b) => Number(a.state === 'recovered') - Number(b.state === 'recovered') ||
      (b.lastOrder || 0) - (a.lastOrder || 0) ||
      String(b.lastRun).localeCompare(String(a.lastRun)))
    .slice(0, 20)
    .map(({ lastOrder: _drop, ...rest }) => rest)
}
