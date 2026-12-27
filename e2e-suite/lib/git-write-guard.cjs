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
  const repoRoots = new Set([norm(root)])
  try { roots.add(norm(origReal(root))); repoRoots.add(norm(origReal(root))) } catch {}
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
        repoRoots.add(norm(cur))
        try { repoRoots.add(norm(origReal(cur))) } catch {}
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
  // Block mutating git subcommands issued from tests against the guarded repository (native git bypasses fs hooks).
  const GIT_READ_ONLY = new Set([
    'status','log','show','diff','rev-parse','rev-list','ls-files','ls-tree','cat-file',
    'merge-base','branch','describe','shortlog','show-ref','for-each-ref','count-objects',
    'check-ignore','name-rev','ls-remote','archive','blame','grep',
  ])
  function gitArgsBlocked(argv) {
    if (!Array.isArray(argv)) return false
    for (let i = 0; i < argv.length; i++) {
      const a = String(argv[i] || '')
      if (a === '--') break
      if (a === '-C' || a === '-c') { i++; continue }
      if (a.startsWith('-')) continue
      // Found subcommand
      const cmd = a.toLowerCase()
      if (GIT_READ_ONLY.has(cmd)) {
        if (cmd === 'branch') {
          const rest = argv.slice(i + 1).map(String).filter(x => !x.startsWith('-'))
          if (rest.length) return true
          if (argv.slice(i + 1).some(x => /^-(?:d|D|m|M|c|C)$/.test(String(x)))) return true
        }
        return false
      }
      return ['init','tag','add','commit','reset','checkout','switch','restore','clean','rm',
        'merge','rebase','cherry-pick','revert','push','pull','fetch','clone','gc','prune',
        'update-ref','write-tree','read-tree','commit-tree','hash-object','apply','am','stash'].includes(cmd)
    }
    return false
  }

  const cp = require('node:child_process')
  const origSpawnSync = cp.spawnSync
  const origExecFileSync = cp.execFileSync
  const origExecSync = cp.execSync
  const origSpawn = cp.spawn
  const origExecFile = cp.execFile

  function deny(message) {
    const err = new Error(message)
    err.code = 'E2E_GIT_WRITE_GUARD'
    return err
  }
  const isGitBin = bin => /(?:^|[\\/])git(?:\.exe)?$/i.test(String(bin || '')) || String(bin) === 'git'

  // 只拦截针对「被保护仓库」的写命令；测试在系统临时目录等外部位置自建夹具 git 仓库（init/add/commit）应正常放行。
  function inProtectedRoots(p) {
    if (!p || typeof p !== 'string') return false
    const np = norm(p)
    for (const r of repoRoots) if (isWithin(np, r)) return true
    try {
      const realP = norm(origReal(p))
      for (const r of repoRoots) if (isWithin(realP, r)) return true
    } catch {}
    return false
  }
  const origExec = cp.exec
  function targetsProtectedRepo(argv, cwd, env) {
    let dir = cwd && typeof cwd === 'string' ? path.resolve(cwd) : process.cwd()
    const effEnv = env && typeof env === 'object' ? env : process.env
    const explicitPaths = []
    if (effEnv.GIT_DIR) explicitPaths.push(path.resolve(dir, String(effEnv.GIT_DIR)))
    if (effEnv.GIT_WORK_TREE) explicitPaths.push(path.resolve(dir, String(effEnv.GIT_WORK_TREE)))
    if (Array.isArray(argv)) {
      for (let i = 0; i < argv.length; i++) {
        const a = String(argv[i] || '')
        if (a === '--') break
        if (a === '-C') {
          dir = path.resolve(dir, String(argv[i + 1] || ''))
          i++
          continue
        }
        if (a.startsWith('-C') && a.length > 2) { dir = path.resolve(dir, a.slice(2)); continue }
        if (a === '--git-dir' && argv[i + 1] !== undefined) { explicitPaths.push(path.resolve(dir, String(argv[++i]))); continue }
        if (a.startsWith('--git-dir=')) { explicitPaths.push(path.resolve(dir, a.slice(10))); continue }
        if (a === '--work-tree' && argv[i + 1] !== undefined) { explicitPaths.push(path.resolve(dir, String(argv[++i]))); continue }
        if (a.startsWith('--work-tree=')) { explicitPaths.push(path.resolve(dir, a.slice(12))); continue }
        if (a === '-c') { i++; continue }
        if (a.startsWith('-')) continue
        break
      }
    }
    for (const p of explicitPaths) {
      if (inProtectedRoots(p) || isGuarded(p)) return true
    }
    if (!Array.isArray(argv)) return inProtectedRoots(dir)
    // git clone / init <dir> 指定外部目标目录时，若显式给出了非 - 开头的位置参数目标目录，则按目标目录判断
    const posArgs = []
    for (let i = 0; i < argv.length; i++) {
      const a = String(argv[i] || '')
      if (a === '--') { posArgs.push(...argv.slice(i + 1).map(String)); break }
      if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree') { i++; continue }
      if (a.startsWith('-')) continue
      posArgs.push(a)
    }
    if (posArgs[0] && ['clone', 'init'].includes(String(posArgs[0]).toLowerCase()) && !explicitPaths.length) {
      const targetArg = posArgs.slice(1).filter(x => !x.startsWith('-')).slice(-1)[0]
      // 若 clone 仅有一个源地址参数，则不改变本地目标目录为远端
      if (targetArg && !(posArgs[0].toLowerCase() === 'clone' && posArgs.filter(x => !x.startsWith('-')).length < 3)) {
        const tdir = path.resolve(dir, targetArg)
        if (!inProtectedRoots(tdir)) return false
      }
    }
    return inProtectedRoots(dir)
  }

  cp.spawnSync = function(file, args, opts) {
    if (isGitBin(file) && gitArgsBlocked(args) && targetsProtectedRepo(args, opts?.cwd, opts?.env)) throw deny('e2e-suite: 测试禁止执行修改 Git 仓库的命令')
    return origSpawnSync.apply(this, arguments)
  }
  cp.execFileSync = function(file, args, opts) {
    if (isGitBin(file) && gitArgsBlocked(args) && targetsProtectedRepo(args, opts?.cwd, opts?.env)) throw deny('e2e-suite: 测试禁止执行修改 Git 仓库的命令')
    return origExecFileSync.apply(this, arguments)
  }
  cp.execSync = function(cmd, opts) {
    const s = String(cmd || '').trim()
    if (/^git(?:\.exe)?\s+/i.test(s)) {
      const tokens = s.split(/\s+/).slice(1)
      if (gitArgsBlocked(tokens) && targetsProtectedRepo(tokens, opts?.cwd, opts?.env)) throw deny('e2e-suite: 测试禁止执行修改 Git 仓库的命令')
    }
    return origExecSync.apply(this, arguments)
  }
  cp.exec = function(cmd, opts, cb) {
    const s = String(cmd || '').trim()
    const optionsObj = typeof opts === 'object' ? opts : undefined
    const callback = typeof opts === 'function' ? opts : cb
    if (/^git(?:\.exe)?\s+/i.test(s)) {
      const tokens = s.split(/\s+/).slice(1)
      if (gitArgsBlocked(tokens) && targetsProtectedRepo(tokens, optionsObj?.cwd, optionsObj?.env)) {
        const err = deny('e2e-suite: 测试禁止执行修改 Git 仓库的命令')
        if (callback) process.nextTick(() => callback(err))
        return null
      }
    }
    return origExec.apply(this, arguments)
  }
  cp.spawn = function(file, args, opts) {
    if (isGitBin(file) && gitArgsBlocked(args) && targetsProtectedRepo(args, opts?.cwd, opts?.env)) throw deny('e2e-suite: 测试禁止执行修改 Git 仓库的命令')
    return origSpawn.apply(this, arguments)
  }
  cp.execFile = function(file, args, opts, cb) {
    const optionsObj = typeof opts === 'object' ? opts : undefined
    if (isGitBin(file) && gitArgsBlocked(args) && targetsProtectedRepo(args, optionsObj?.cwd, optionsObj?.env)) {
      const err = deny('e2e-suite: 测试禁止执行修改 Git 仓库的命令')
      const callback = typeof opts === 'function' ? opts : cb
      if (callback) process.nextTick(() => callback(err))
      return null
    }
    return origExecFile.apply(this, arguments)
  }
  require('node:module').syncBuiltinESMExports()
}
