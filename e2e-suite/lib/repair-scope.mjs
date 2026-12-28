import fs from 'node:fs'
import path from 'node:path'
import { git, ignoredFiles, isTest, localFile } from './task-assets.mjs'

export function changedFiles(task, current) {
  const previous = task.snapshot.hashes
  if (!previous) return null
  return [...new Set([...Object.keys(previous), ...Object.keys(current.hashes)])]
    .filter(file => previous[file] !== current.hashes[file]).sort()
}

// 相邻验证的净变化按批次计算。不能从文件摘要推断修改者，也不按保存次数扣费。
export function changeBatch(task, current, edit, correction, limit, used) {
  const previous = task.snapshot
  if (!previous.hashes) {
    if (task.attempts || edit) task.hasImplementation = true
    return { kind: 'untracked', charged: false }
  }
  const changed = changedFiles(task, current)
  const tests = new Set([...previous.tests, ...current.tests])
  const patches = edit?.edits ?? (edit ? [edit] : [])
  const external = changed.filter(f => !patches.some(p => f === p.file && current.hashes[f] === p.after) &&
    !(f === correction?.file && (!correction?.after || current.hashes[f] === correction.after)) &&
    !task.added.some(t => t.file === f && t.digest === current.hashes[f]))
  const implementation = external.filter(f => task.files.includes(f))
  const outside = external.filter(f => !task.files.includes(f) && !tests.has(f))
  const testFiles = external.filter(f => !task.files.includes(f) && tests.has(f))
  let kind = 'none'
  if (implementation.length) {
    task.externalBatches = (task.externalBatches || 0) + 1
    if (!task.hasImplementation) kind = 'initial'
    else if (!task.openFailures?.length) kind = 'development'
    else if (used(task) >= limit || task.stalled >= 2) kind = 'after-stop'
    else kind = 'external-repair'
  }
  if (implementation.length || edit) task.hasImplementation = true
  if (kind === 'external-repair') task.externalAttempts = (task.externalAttempts || 0) + 1
  return { kind, implementation, outside, testFiles, charged: kind === 'external-repair' }
}

// 仅允许已经检查过的源码、原有测试全部不变，且新增内容是可识别的独立用例。
export function inspectIndependentTests(root, task, current, assets) {
  const files = changedFiles(task, current)
  if (!files?.length) return { extra: null }
  if (files.length > 8) {
    return { extra: null, diagnostic: { issue: 'too-many-files', count: files.length,
      detail: '新增或变更了 ' + files.length + ' 个文件，超出单次修复附带上限（8 个），请先调用 task_verify。' } }
  }
  const names = new Set([...task.protectedCases, ...task.existing, ...task.checks.map(c => c.test),
    ...(task.supplemental || []), ...assets.tests.filter(t => !files.includes(t.file)).flatMap(t => t.names)])
  const extra = []
  for (const file of files) {
    if (Object.hasOwn(task.snapshot.hashes, file)) {
      return { extra: null, diagnostic: { issue: 'modified-existing-file', file,
        detail: '已验证快照中的文件 ' + file + ' 发生变更，请先调用 task_verify 重新验证。' } }
    }
    const isPyRunner = task.runner === 'pytest' || task.runner === 'unittest'
    if (!/^(?:tests?|spec|__tests__)\//.test(file) || !isTest(file) || isPyRunner !== file.endsWith('.py')) {
      return { extra: null, diagnostic: { issue: 'invalid-test-path', file,
        detail: '变更文件 ' + file + ' 不是当前运行器可识别的独立测试文件，请先调用 task_verify。' } }
    }
    const found = assets.tests.find(t => t.file === file)?.names
    const dynamic = task.runner === 'node-test' && /\b(?:test|it)\s*\(\s*(?![\s'"])/.test(fs.readFileSync(localFile(root, file), 'utf8'))
    if (!found || (!dynamic && !found.length)) {
      return { extra: null, diagnostic: { issue: 'unregistered-test-file', file,
        detail: '新增测试文件 ' + file + ' 未注册正式测试用例（JS 需使用 test()/it()，Python 需使用 def test_...），不会作为用例执行。' } }
    }
    if (found.length > 32) {
      return { extra: null, diagnostic: { issue: 'too-many-cases', file, count: found.length,
        detail: '新增测试文件 ' + file + ' 包含超过 32 条用例，请先调用 task_verify。' } }
    }
    for (const name of found) {
      if (!name || name.length > 500 || names.has(name)) {
        return { extra: null, diagnostic: { issue: 'duplicate-test-name', file, test: name || null,
          detail: '新增测试文件 ' + file + ' 的用例名“' + (name || '') + '”与已有用例冲突或无效。' } }
      }
      names.add(name)
    }
    extra.push({ file, names: found, ...(dynamic ? { dynamic: true } : {}) })
  }
  // 配置、夹具和其他未进入源码快照的改动需要先复验。
  const prefix = fs.existsSync(path.join(root, '.git')) && !process.env.GIT_DIR && !process.env.GIT_WORK_TREE
    ? '' : git(root, 'rev-parse', '--show-prefix').replace(/\r?\n$/, '')
  const dirty = git(root, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', '.').split('\0').filter(Boolean)
  // 未跟踪且受忽略规则隐藏的新文件不能成为下一轮的持久保护。
  const ignored = ignoredFiles(root, files)
  if (ignored.size) {
    const file = [...ignored][0]
    return { extra: null, diagnostic: { issue: 'ignored-test-file', file,
      detail: '新增测试文件 ' + file + ' 被 .gitignore 忽略，无法作为持久测试资产。' } }
  }
  const prefixMatches = (rel, pref) => process.platform === 'win32'
    ? rel.toLowerCase().startsWith(pref.toLowerCase())
    : rel.startsWith(pref)
  const nonTestRow = dirty.find(row => !prefixMatches(row.slice(3), prefix) ||
    !Object.hasOwn(current.hashes, row.slice(3 + prefix.length)))
  if (nonTestRow) {
    const file = nonTestRow.slice(3)
    return { extra: null, diagnostic: { issue: 'non-test-dirty-file', file,
      detail: '检测到未纳入测试验证的工作区改动 ' + file + '，请先调用 task_verify。' } }
  }
  return { extra }
}
