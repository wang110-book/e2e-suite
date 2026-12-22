import fs from 'node:fs'
import {localFile} from './task-assets.mjs'

// Historical tests have just been replayed by the full gate. Do not execute
// extracted source or invent expected values. A possible dependency requires review.
function aliases(text) {
  // Includes the "as subject" imports used in generated Node and pytest cases.
  const names = new Map()
  for (const match of text.matchAll(/^\s*(?:from\s+[\w.]+\s+)?import\s+(\{[^}]*\}|[^\n;]+)/gm)) {
    for (const [,original,local] of match[1].matchAll(/\b(\w+)\s+as\s+(\w+)\b/g)) names.set(local,original)
  }
  return names
}

function calls(source, python, imports) {
  const code = source.replace(python
    ? /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#[^\n]*/g
    : /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ' ')
  return new Set([...code.matchAll(/\b([a-zA-Z_]\w*)\s*\(/g)].map(m=>imports.get(m[1]) || m[1]))
}

export function historicalImpact(root, assets, task, failing) {
  if (!failing.length) return []
  const failed = new Set(failing)
  const origins = new Map(), methods = new Map(), byFile = new Map()
  const source = file => fs.readFileSync(localFile(root,file),'utf8')
  for (const m of assets.methods) {
    if (!methods.has(m.name)) methods.set(m.name,[])
    methods.get(m.name).push(m)
    if (!byFile.has(m.file)) byFile.set(m.file,[])
    byFile.get(m.file).push(m)
  }
  const checks = new Set(task.checks.map(c=>c.test))
  const queue = new Set(task.methods.map(m=>m.name))
  for (const {file,names} of assets.tests) {
    if (!names.some(n=>failed.has(n)||checks.has(n))) continue
    const py=file.endsWith('.py'), text=source(file)
    const imports=aliases(text)
    const headers=[...text.matchAll(py ? /^[ \t]*(?:async\s+)?def\s+(test_\w+)\s*\(/gm
      : /\b(?:test|it)\s*\(\s*(['"])(.*?)\1/g)]
    for (const [i,h] of headers.entries()) {
      const name=py ? file+'::'+h[1] : h[2]
      if (!failed.has(name) && !checks.has(name)) continue
      const code=text.slice(h.index+h[0].length,headers[i+1]?.index)
      for (const fn of calls(code,py,imports)) {
        if (!methods.has(fn)) continue
        if (checks.has(name)) queue.add(fn)
        if (failed.has(name)) {
          if (!origins.has(fn)) origins.set(fn,new Set())
          origins.get(fn).add(name)
        }
      }
    }
  }
  const affected = new Set(), parsed = new Map()
  // Each method name is visited once. Duplicate definitions are potential matches only.
  for (const fn of queue) {
    for (const test of origins.get(fn)||[]) affected.add(test)
    for (const m of methods.get(fn)||[]) {
      if (!parsed.has(m.file)) {
        const text=source(m.file), lines=text.split('\n'), imports=aliases(text)
        const definitions=byFile.get(m.file)
        const bodies=new Map()
        for (const [i,item] of definitions.entries()) {
          const start=item.definition.line-1, end=definitions[i+1]?.definition.line
          const body=lines.slice(start,end ? end-1 : undefined).join('\n')
          bodies.set(item,calls(body,m.file.endsWith('.py'),imports))
        }
        parsed.set(m.file,bodies)
      }
      for (const next of parsed.get(m.file).get(m)) if(methods.has(next)) queue.add(next)
    }
  }
  return [...affected].sort()
}

// Display-only observations within one baseline. A missing test or incomplete
// run is not a recovery. Callers supply the newest records first.
export function recentFailures(records, baselineId) {
  if (!baselineId) return []
  const cases=new Map()
  for (const run of records.slice().reverse()) {
    if (run.protection?.id!==baselineId || run.scope!=='full' || run.pending ||
        !run.policy?.strict || !Array.isArray(run.passed) ||
        !['strict-failures','green'].includes(run.reason)) continue
    for (const name of run.passed) {
      const item=cases.get(name)
      if (item && item.state!=='recovered') {
        item.state='recovered'
        item.recoveredAt=run.at
      }
    }
    for (const name of run.failing||[]) {
      const item=cases.get(name) || {name,firstAt:run.at,firstCommit:run.commit,failures:0,recurrences:0}
      if (item.state==='recovered') item.recurrences++
      item.state=item.recurrences ? 'recurring' : 'failing'
      item.failures++
      item.lastRun=run.id
      cases.set(name,item)
    }
  }
  return [...cases.values()].sort((a,b)=>Number(a.state==='recovered')-Number(b.state==='recovered') ||
    b.lastRun.localeCompare(a.lastRun)).slice(0,20)
}
