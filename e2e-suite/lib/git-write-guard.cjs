// Defence against accidental mutations in Node tests, not a sandbox for untrusted code.
const fs = require('node:fs')
const path = require('node:path')
const {fileURLToPath} = require('node:url')
const root = process.env.E2E_GUARD_ROOT
if (root) {
  const origReal = fs.realpathSync.native
  const origLstatSync = fs.lstatSync
  const origReadFileSync = fs.readFileSync
  const norm = p => {
    let s = path.resolve(p).replaceAll('\\', '/')
    if (s.length > 1 && !/^[a-zA-Z]:\/$/.test(s)) s = s.replace(/\/+$/, '')
    return process.platform === 'win32' ? s.toLowerCase() : s
  }
  const isWithin = (child, parent) => child === parent || child.startsWith(parent.endsWith('/') ? parent : parent + '/')

  const roots = new Set([norm(root)])
  try { roots.add(norm(origReal(root))) } catch {}
  const gitDirs = new Set()
  const addGitDir = p => {
    gitDirs.add(norm(p))
    try { gitDirs.add(norm(origReal(p))) } catch {}
  }
  for (const r of roots) {
    gitDirs.add(norm(path.join(r, '.git')))
    let cur = r
    for (;;) {
      const dotGit = path.join(cur, '.git')
      let stat = null
      try { stat = origLstatSync(dotGit) } catch {}
      if (stat) {
        addGitDir(dotGit)
        if (stat.isFile()) {
          try {
            const text = origReadFileSync(dotGit, 'utf8')
            const m = text.match(/^gitdir:\s*(.+)$/mi)
            if (m) {
              const gitdir = path.resolve(cur, m[1].trim())
              addGitDir(gitdir)
              const commonFile = path.join(gitdir, 'commondir')
              try {
                const commonRel = origReadFileSync(commonFile, 'utf8').trim()
                if (commonRel) addGitDir(path.resolve(gitdir, commonRel))
              } catch {}
            }
          } catch {}
        }
        break
      }
      const parent = path.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }

  function isGuarded(candidatePath) {
    const np = norm(candidatePath)
    for (const gd of gitDirs) {
      if (isWithin(np, gd)) return true
    }
    for (const r of roots) {
      if (isWithin(np, r)) {
        const rel = np.slice(r.length).replace(/^\/+/, '')
        if (/(?:^|\/)\.git(?:\/|$)/i.test(rel)) return true
      }
    }
    return false
  }

  function check(value) {
    if (typeof value==='number' || !value) return
    if (value instanceof URL) value=fileURLToPath(value)
    if (Buffer.isBuffer(value)) value=value.toString()
    if (typeof value!=='string') return
    const p = path.resolve(value)
    if (isGuarded(p)) throw Error('e2e-suite: 测试禁止写入 Git 内部目录')
    let cur = p
    const tail = []
    for (;;) {
      try {
        const realP = origReal(cur)
        const resolved = tail.length ? path.join(realP, ...tail.reverse()) : realP
        if (isGuarded(resolved)) throw Error('e2e-suite: 测试禁止写入 Git 内部目录')
        return
      } catch (e) {
        if (e?.message === 'e2e-suite: 测试禁止写入 Git 内部目录') throw e
        const parent = path.dirname(cur)
        if (parent === cur) return
        tail.push(path.basename(cur))
        cur = parent
      }
    }
  }
  const flagged = f => typeof f==='number' ? f & (fs.constants.O_WRONLY|fs.constants.O_RDWR|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_APPEND) : /[wa+]/.test(f||'')
  for (const api of [fs,fs.promises]) {
    for (const name of ['writeFile','appendFile','truncate','unlink','rm','rmdir','mkdir','rename','copyFile','cp','link','symlink','open','createWriteStream','chmod','chown','utimes']) {
      for (const key of [name,name+'Sync']) {
        const original=api[key]
        if (typeof original!=='function') continue
        api[key]=function(...args) {
          if (name==='open') { if (flagged(args[1])) check(args[0]) }
          else if (['copyFile','cp','symlink'].includes(name)) check(args[1])
          else { check(args[0]); if (name==='rename'||name==='link') check(args[1]) }
          return Reflect.apply(original,this,args)
        }
      }
    }
  }
  require('node:module').syncBuiltinESMExports()
}
