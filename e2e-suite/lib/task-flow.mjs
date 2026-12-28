import fs from 'node:fs'
import path from 'node:path'
import { projectDir, sessionKey, atomicWriteFile } from './project-store.mjs'
import { hash } from './task-assets.mjs'
import { profile } from './task-cost.mjs'

const operations = new Set(['task_start','task_characterize','task_backfill','task_correct_test','task_verify','task_repair'])
const file = root => path.join(projectDir(root), 'task-flow.jsonl')

// 只在宿主绑定的项目中记录写操作。观察失败不能改变工具结果或导致写入重试。
export function trackTask(project, session, name, args, invoke) {
  if (!project || !operations.has(name) || (name === 'task_backfill' && args.previewOnly === true)) return invoke()
  const start = performance.now()
  let code = null
  let duplicate = false
  const cost = {}
  try {
    const result = profile(cost,invoke)
    duplicate = !!result?.duplicate
    return result
  } catch (error) {
    const rawCode = error.details?.code
    code = typeof rawCode === 'string' && /^[a-z][a-z0-9-]{0,60}$/.test(rawCode) ? rawCode : 'other'
    throw error
  } finally {
    if (!duplicate) try {
      const ms = Math.round(performance.now() - start)
      const target = name === 'task_start' ? args.title : [args.id, args.test, args.failure, name === 'task_correct_test' ? args.file : null]
      const key = hash(JSON.stringify([sessionKey(session),name,target]))
      const dest = file(project.root)
      fs.mkdirSync(path.dirname(dest), {recursive:true})
      if (fs.existsSync(dest) && fs.statSync(dest).size > 262144) {
        const buf = fs.readFileSync(dest)
        const tail = buf.subarray(Math.max(0, buf.length - 65536)).toString('utf8')
        const firstNl = tail.indexOf('\n')
        atomicWriteFile(dest, firstNl >= 0 ? tail.slice(firstNl + 1) : '')
      }
      fs.appendFileSync(dest, JSON.stringify({at:Date.now(), name, key, code, ms, cost}) + '\n', {mode:0o600})
    } catch { /* 统计不可用时继续执行原任务 */ }
  }
}

export function summarizeFlow(events) {
  const pending = new Map()
  const reasons = {}
  const totals = {}
  let rejected = 0, repeated = 0, recovered = 0, durationMs = 0
  for (const {key, code, ms, cost} of events) {
    for (const [k,v] of Object.entries(cost || {})) {
      if (/^[a-z]+(?:Ms|Files|Runs)$/.test(k) && Number.isFinite(v) && v >= 0) totals[k] = (totals[k] || 0) + v
    }
    durationMs += ms
    if (code) {
      rejected++
      if (pending.get(key) === code) repeated++
      pending.set(key, code)
      reasons[code] = (reasons[code] || 0) + 1
    } else if (pending.delete(key)) recovered++
  }
  return { calls:events.length, rejected, repeated, recovered, pending:pending.size, durationMs, reasons,
    ...(Object.keys(totals).length ? {cost:totals} : {}) }
}

export function flowTrend(events) {
  if (!events.length) return { avgMs: 0, p95Ms: 0, byTool: {} }
  const times = []
  const byTool = {}
  let total = 0
  for (const { name, ms } of events) {
    if (name) byTool[name] = (byTool[name] || 0) + 1
    const v = Number.isFinite(ms) && ms >= 0 ? ms : 0
    times.push(v)
    total += v
  }
  times.sort((a, b) => a - b)
  const p95Ms = times[Math.min(times.length - 1, Math.ceil(0.95 * times.length) - 1)]
  return { avgMs: Math.round(total / events.length), p95Ms, byTool }
}

// 只读取末尾的有限窗口。不把同一任务不同会话的重试或不同用例合并。
export function taskFlow(root) {
  let fd
  try {
    fd = fs.openSync(file(root),'r')
    const size = fs.fstatSync(fd).size
    const bytes = Buffer.alloc(Math.min(size,65536))
    const n = fs.readSync(fd,bytes,0,bytes.length,size-bytes.length)
    const rows = bytes.toString('utf8',0,n).split('\n')
    if (size > bytes.length) rows.shift()
    const events = rows.filter(Boolean).slice(-100).map(line => JSON.parse(line))
    if (events.some(e => !operations.has(e.name) || !Number.isFinite(e.ms) || !/^[a-f0-9]{64}$/.test(e.key) ||
        !(e.code === null || /^[a-z][a-z0-9-]{0,60}$/.test(e.code)))) return null
    return { ...summarizeFlow(events), ...(events.length ? { trend: flowTrend(events) } : {}) }
  } catch (e) {
    return e.code === 'ENOENT' ? summarizeFlow([]) : null
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}
