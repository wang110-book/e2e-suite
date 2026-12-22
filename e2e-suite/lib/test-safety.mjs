import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { localFile } from './task-assets.mjs'

const isTest = /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:^|\/)(?:test_|[^/]+(?:_test\.py|\.(?:test|spec)\.))/i
const probe = /^(?:_+tmp|tmp_|_?r\d+[_-].*(?:probe|diag|dump)|_+probe|_+scratch)/i
const skipped = new Set(['node_modules','.git','.venv','__pycache__','.e2e-suite','.pytest_cache'])
const guard = fileURLToPath(new URL('./git-write-guard.cjs',import.meta.url)).replaceAll('\\','/')

// Inspect committed tests too. A clean worktree is not evidence that a test is portable.
export function inspectTests(root) {
  const findings = []
  function walk(folder) {
    for (const e of fs.readdirSync(folder,{withFileTypes:true})) {
      if (skipped.has(e.name) || e.isSymbolicLink()) continue
      const file=path.join(folder,e.name)
      if (e.isDirectory()) { walk(file); continue }
      const rel=path.relative(root,file).replaceAll('\\','/')
      if (!e.isFile() || !/\.(?:[cm]?[jt]sx?|py)$/i.test(rel) || !isTest.test(rel)) continue
      if (fs.statSync(file).size > 2*1024*1024) continue
      const text=fs.readFileSync(file,'utf8')
      const internal=/(?:^|[/'"\x60\\])\.git(?:[/\\]|['"\x60]\s*[,)+])/im.test(text)
      const io=/\b(?:node:fs|fs|open|pathlib|shutil|readFile|writeFile|read_bytes|write_bytes|Path)\b/.test(text)
      const temporary=probe.test(e.name) && /(?:\.test\.|\.spec\.|^test_|_test\.py)/i.test(e.name)
      if ((internal && io) || temporary) findings.push({file:rel,kind:internal && io?'git-internal':'temporary-probe'})
      if (findings.length >= 8) return
    }
  }
  walk(root)
  return findings
}

export function guardEnvironment(root,runner,env) {
  if (runner==='pytest') {
    const folder=fileURLToPath(new URL('./git_guard',import.meta.url))
    return {...env,E2E_GUARD_ROOT:root,PYTHONDONTWRITEBYTECODE:'1',
      PYTHONPATH:[folder,env?.PYTHONPATH ?? process.env.PYTHONPATH].filter(Boolean).join(path.delimiter)}
  }
  if (!['node-test','jest','vitest','mocha','generic'].includes(runner)) return env
  return {...env,E2E_GUARD_ROOT:root,NODE_OPTIONS:((env?.NODE_OPTIONS ?? process.env.NODE_OPTIONS ?? '')+
    ' --require '+JSON.stringify(guard)).trim()}
}

// Diagnostics run against a private copy. No original .git, package scripts or local configuration.
export function diagnose(root, source) {
  if (!source.trim() || Buffer.byteLength(source)>32768) throw Error('请从标准输入提供不超过 32 KiB 的 Node 诊断代码')
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'e2e-diagnostic-'))
  try {
    let bytes=0
    function copy(folder) {
      for (const e of fs.readdirSync(folder,{withFileTypes:true})) {
        if (skipped.has(e.name)||e.name.startsWith('.')||e.isSymbolicLink()) continue
        const full=path.join(folder,e.name),rel=path.relative(root,full).replaceAll('\\','/')
        if (e.isDirectory()) { if (!isTest.test(rel+'/')) copy(full); continue }
        if (!e.isFile()||!/\.[cm]?js$/.test(rel)||isTest.test(rel)) continue
        const data=fs.readFileSync(localFile(root,rel))
        if ((bytes+=data.length)>32*1024*1024) throw Error('诊断副本超过 32 MiB，请选择子模块')
        fs.mkdirSync(path.dirname(path.join(dir,rel)),{recursive:true})
        fs.writeFileSync(path.join(dir,rel),data,{flag:'wx'})
      }
    }
    copy(root)
    fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({type:'module'}))
    const flag=Number(process.versions.node.split('.')[0])>=23?'--permission':'--experimental-permission'
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(systemroot|windir)$/i.test(k)))
    const r=spawnSync(process.execPath,[flag,'--allow-fs-read='+dir,'--input-type=module','-'],{
      cwd:dir,env,input:source,encoding:'utf8',timeout:10000,maxBuffer:65536,windowsHide:true})
    return {diagnostic:true,executed:r.status===0,output:(r.stdout || '').slice(-2500),error:(r.error?.message||r.stderr||'').slice(-800)}
  } finally {fs.rmSync(dir,{force:true,recursive:true,maxRetries:3})}
}
