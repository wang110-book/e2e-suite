import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { measure } from './task-cost.mjs'

export const hash = value => createHash('sha256').update(value).digest('hex')
export const isTest = file => /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|test\.[cm]?js|[^/]+\.(test|spec)\.[cm]?js)$/.test(file)
export const source = /\.(?:[cm]?js|py)$/
const symbol = /^[a-zA-Z_]\w*$/
export function git(root, ...args) {
  return measure('gitMs', () => execFileSync('git', args, { cwd: root, windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
}

// 一次检查整批路径。退出码 1 表示没有匹配的忽略规则。
export function ignoredFiles(root, paths) {
  if (!paths.length) return new Set()
  try {
    const out = execFileSync('git', ['check-ignore', '-z', '--stdin'], {
      cwd: root, windowsHide: true, timeout: 8000, encoding: 'utf8', stdio: 'pipe',
      input: paths.join('\0') + '\0'
    })
    return new Set(out.split('\0').filter(Boolean))
  } catch (e) {
    if (e.status === 1) return new Set()
    throw e
  }
}

// 所有写入限定在项目真实目录内，不跟随链接，不原地改写硬链接。
const WIN_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i
export function localFileChecked(root, file, create = false, verifiedDirs = null) {
  if (typeof file !== 'string' || !source.test(file) || /[\\:\0\r\n]/.test(file) ||
      file.split('/').some(part => !part || part.startsWith('.') || part === 'node_modules' || /[. ]$/.test(part) || WIN_RESERVED.test(part))) {
    throw Error('需要项目内的相对源文件路径')
  }
  let target = root
  const parts = file.split('/')
  for (const [i, part] of parts.entries()) {
    target = path.join(target, part)
    const last = i === parts.length - 1
    if (!last && verifiedDirs?.has(target)) continue
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    if (!stat && create) continue
    if (!stat || stat.isSymbolicLink() || (last ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      throw Error('文件不可用或包含链接：' + file)
    }
    if (!last && verifiedDirs) verifiedDirs.add(target)
    if (last && stat.size > 1024 * 1024) throw Error('源文件超过 1 MiB：' + file)
  }
  return target
}

export function localFile(root, file, create = false) {
  return localFileChecked(root, file, create, null)
}

export function testNames(file, text) {
  return file.endsWith('.py')
    ? [...text.matchAll(/^\s*(?:async\s+)?def\s+(test_\w+)\s*\(/gm)].map(m => file + '::' + m[1])
    : [...text.matchAll(/\b(?:test|it)\s*\(\s*(['"])(.*?)\1/g)].map(m => m[2])
}
