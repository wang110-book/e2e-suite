import fs from 'node:fs'
import path from 'node:path'
import { inventory } from './task-assets.mjs'
import { getGitStatusSync } from './git-status-cache.mjs'

// 仅供显式开发反馈。单模块、有明确直接调用方、独立测试文件时才缩小范围。
export function nodeTargets(root, dirty, gitSnap = null) {
  try {
    const {scripts} = JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'))
    if (scripts?.test?.trim() !== 'node --test' || scripts.pretest || scripts.posttest ||
        !dirty.length || process.env.TEST_GATE_GIT_CHECK === '0') return
    const snap = gitSnap || getGitStatusSync(root, { fresh: true, needPrefix: true })
    if (!snap.ok || !snap.isRepo) return
    if (snap.entries.some(e => !e.exactPrefixMatch || !dirty.includes(e.relPath))) return
    const graph = new Map()
    const {tests} = inventory(root, graph, snap)
    const testFiles = new Set(tests.map(t=>t.file))
    const targets = new Set()
    for (const [file,info] of graph) {
      if (info.uncertain || !/\.[cm]?js$/.test(file) || info.imports.some(f=>!graph.has(f))) return
    }
    for (const file of dirty) {
      if (!graph.has(file)) return
      const callers = [...graph].filter(([,info])=>info.imports.includes(file))
      if (testFiles.has(file)) {
        if (callers.length) return
        targets.add(file)
      } else {
        if (!callers.length || callers.some(([f])=>!testFiles.has(f))) return
        for (const [f] of callers) targets.add(f)
      }
    }
    if (targets.size >= tests.length || [...targets].some(f=>!/(^|\/)[\w.-]+\.test\.[cm]?js$/.test(f) || !/^[\w./-]+$/.test(f))) return
    return [...targets].sort()
  } catch { return undefined }
}

// 同一绑定的并发开发反馈共享一个短窗口。普通运行、配置覆盖、任务验证均不经过此队列。
export function batchFeedback(invoke, delay = 100) {
  const pending = new Map()
  return args => {
    const key = JSON.stringify(args)
    if (!pending.has(key)) pending.set(key,new Promise((resolve,reject)=>{
      setTimeout(()=>{
        pending.delete(key)
        try { resolve(invoke(args)) } catch(error) { reject(error) }
      },delay)
    }))
    return pending.get(key)
  }
}
