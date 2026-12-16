import fs from 'node:fs'
import { git, hash, localFile, testNames } from './task-assets.mjs'

// 名称和文本差异只用于诊断。即使是末尾追加也可能注册钩子或修改共享状态。
function difference(from, to) {
  const counts = new Map()
  for (const name of to) counts.set(name, (counts.get(name) || 0) + 1)
  return from.filter(name => {
    if (!counts.get(name)) return true
    counts.set(name, counts.get(name)-1)
    return false
  })
}

export function compareTest(file, before, after) {
  const old = testNames(file, before), current = testNames(file, after)
  const missing = difference(old, current), added = difference(current, old)
  const kind = before === after ? 'unchanged'
    : before.replaceAll('\r\n','\n') === after.replaceAll('\r\n','\n') ? 'line-endings'
    : after.startsWith(before) ? 'appended'
    : missing.length ? 'missing-names' : 'modified'
  return {kind, missing:missing.slice(0,20), added:added.slice(0,20),
    truncated:missing.length > 20 || added.length > 20}
}

export function describeTestChange(root, task, file, observed) {
  try {
    const path = localFile(root, file)
    const after = fs.readFileSync(path,'utf8')
    if (!observed || hash(after) !== observed) return {kind:'unavailable'}
    const raw = git(root, 'show', task.commit + ':./' + file)
    const before = [raw,raw.replace(/\r?\n/g,'\r\n'),raw.replaceAll('\r\n','\n')]
      .find(text => hash(text) === task.frozen[file])
    if (before !== undefined) return compareTest(file, before, after)
  } catch { /* 未提交的特征测试、生成测试和链接不猜测内容。 */ }
  return {kind:'unavailable'}
}
