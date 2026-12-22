// Defence against accidental mutations in Node tests, not a sandbox for untrusted code.
const fs = require('node:fs')
const path = require('node:path')
const {fileURLToPath} = require('node:url')
const root = process.env.E2E_GUARD_ROOT
if (root) {
  const real = fs.realpathSync.native
  const inside = p => /(?:^|[\\/])\.git(?:[\\/]|$)/i.test(p)
  function check(value) {
    if (typeof value==='number' || !value) return
    if (value instanceof URL) value=fileURLToPath(value)
    if (Buffer.isBuffer(value)) value=value.toString()
    if (typeof value!=='string') return
    let p=path.resolve(value)
    for (;;) {
      if (inside(p)) throw Error('e2e-suite: 测试禁止写入 Git 内部目录')
      try { p=real(p); break } catch { const parent=path.dirname(p); if (parent===p) return; p=parent }
    }
    if (inside(p)) throw Error('e2e-suite: 测试禁止写入 Git 内部目录')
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
