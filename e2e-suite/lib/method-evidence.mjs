import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { localFile } from './task-assets.mjs'

const probeDir = path.dirname(fileURLToPath(import.meta.url))
// v1 的整文件时间窗口和惰性函数恢复记录不能作为当前测试执行证明。
const evidenceVersion = 2

export function methodTargets(root, assets, declared) {
  return declared.flatMap(method => {
    const entries = assets.methods.filter(m => m.id === method.id)
    if (entries.length !== 1) return [] // 重复声明不能按名称任选一个定义。
    const m = entries[0]
    return [{ id: m.id, name: m.name, file: fs.realpathSync(localFile(root, m.file)),
      digest: m.digest, ...m.definition }]
  })
}

// 复用一次全量执行。轻量交付仍核对每份报告，但仅累计独立补测进程内的调用。
export function observeMethods(runner, methods, execute, testFiles) {
  if (!methods?.length || !['node-test', 'pytest'].includes(runner)) return execute()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-methods-'))
  const spec = { version: 1, nonce: randomUUID(), methods }
  const specFile = path.join(dir, 'spec.json')
  const traces = path.join(dir, 'traces')
  fs.mkdirSync(traces)
  fs.writeFileSync(specFile, JSON.stringify(spec), { mode: 0o600 })
  const env = { E2E_GATE_METHOD_SPEC: specFile }
  if (runner === 'node-test') env.E2E_GATE_METHOD_DIR = traces
  else {
    env.E2E_GATE_METHOD_TRACE = path.join(traces, 'pytest.json')
    // `python -m pytest` puts the project root ahead of PYTHONPATH. A project
    // e2e_method_probe.py could otherwise shadow our collector and forge calls.
    // Give each run a private, unguessable import name before pytest starts.
    const plugin = 'e2e_method_probe_' + randomUUID().replaceAll('-', '')
    fs.copyFileSync(path.join(probeDir, 'e2e_method_probe.py'), path.join(dir, plugin + '.py'))
    env.PYTEST_PLUGINS = [process.env.PYTEST_PLUGINS, plugin].filter(Boolean).join(',')
    env.PYTHONPATH = [dir, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter)
  }
  try {
    const result = execute(env)
    let methodEvidence
    try {
      const files = fs.readdirSync(traces).filter(f => f.endsWith('.json'))
      const records = files.map(f => JSON.parse(fs.readFileSync(path.join(traces, f), 'utf8')))
      let complete = records.length > 0 && records.every(r => r.version === 1 && r.nonce === spec.nonce &&
        r.complete === true && Array.isArray(r.methods))
      const canon = p => {
        if (!p || typeof p !== 'string') return ''
        let r = path.resolve(p)
        try { r = fs.realpathSync.native(r) } catch {}
        return process.platform === 'win32' ? r.toLowerCase() : r
      }
      if (runner === 'node-test') {
        const seen = new Set(records.map(r => canon(r.testFile)))
        const resultFiles = new Set((result.files || []).map(canon))
        complete &&= resultFiles.size > 0 && [...resultFiles].every(f => seen.has(f)) &&
          records.every(r => resultFiles.has(canon(r.testFile)))
        if (testFiles) complete &&= testFiles.size > 0 && [...testFiles].every(f => seen.has(canon(f)))
      } else complete &&= records.length === 1
      const testFileSet = testFiles && new Set([...testFiles].map(canon))
      const recordMethodMaps = records.map(r => {
        const byId = new Map()
        for (const e of r.methods || []) {
          if (!byId.has(e.id)) byId.set(e.id, [])
          byId.get(e.id).push(e)
        }
        return { r, byId }
      })
      const observed = methods.map(m => {
        let calls = 0
        const callers = new Set()
        for (const { r, byId } of recordMethodMaps) {
          const matches = (byId.get(m.id) || []).filter(e => e.file === m.file &&
            e.name === m.name && e.digest === m.digest && e.line === m.line &&
            (runner !== 'node-test' || e.offset === m.offset))
          if (matches.length !== 1 || !Number.isSafeInteger(matches[0].calls) || matches[0].calls < 0) complete = false
          else if (!testFileSet || (typeof r.testFile === 'string' && r.testFile.length > 0
            ? testFileSet.has(canon(r.testFile))
            : (runner === 'pytest' && (!Array.isArray(matches[0].callers) || matches[0].callers.some(cf => testFileSet.has(canon(cf))))))) {
            if (matches[0].calls > 0 && m.traceCallers) {
              let base = m.traceCallers
              try { base = fs.realpathSync.native(base) } catch {}
              for (const file of runner === 'node-test' ? [r.testFile] : matches[0].callers || []) {
                let target = file
                try { target = fs.realpathSync.native(file) } catch {}
                callers.add(path.relative(base, target).replaceAll('\\','/'))
              }
            }
            calls += matches[0].calls
            if (!Number.isSafeInteger(calls)) complete = false
          }
        }
        return { id: m.id, digest: m.digest, definition: { line: m.line, offset: m.offset }, calls, ...(m.traceCallers ? {callers:[...callers]} : {}) }
      })
      const issues = [...new Set(records.map(r => r.issue).filter(i => typeof i === 'string'))]
      methodEvidence = { version: evidenceVersion, kind: 'runtime-call', runner, complete, methods: complete ? observed : [],
        ...(!complete ? { issues: issues.length ? issues : ['incomplete-method-probe'] } : {}) }
    } catch {
      methodEvidence = { version: evidenceVersion, kind: 'runtime-call', runner, complete: false, methods: [], issues: ['invalid-method-probe'] }
    }
    return { ...result, methodEvidence }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

export function methodWasCalled(evidence, method) {
  return evidence?.version === evidenceVersion && evidence.kind === 'runtime-call' && evidence.complete === true &&
    ['node-test', 'pytest'].includes(evidence.runner) && Array.isArray(evidence.methods) &&
    evidence.methods.some(m => m.id === method.id && m.digest === method.digest &&
      m.definition?.line === method.definition?.line && m.definition?.offset === method.definition?.offset &&
      Number.isSafeInteger(m.calls) && m.calls > 0)
}
