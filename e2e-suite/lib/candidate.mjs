import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {spawnSync} from 'node:child_process'
import {hash,localFile} from './task-assets.mjs'
import {passedNames} from './evidence.mjs'

// 只在修复时运行可信项目副本。未采用项目的依赖安装脚本或自定义加载器。
// 每份副本一次性使用。候选结果只作预检，不能签发正式通过。
export function candidateRunner(root,assets,budgetMs) {
  const deadline=performance.now()+Math.min(10000,budgetMs)
  const files=Object.entries(assets.hashes)
  if (files.length>1000) throw Error('候选文件过多')
  const copies=new Map()
  let bytes=0
  for (const [file,digest] of files) {
    const raw=fs.readFileSync(localFile(root,file))
    bytes+=raw.length
    if (bytes>8*1024*1024 || hash(raw)!==digest) throw Error('候选过大或工作区已变化')
    copies.set(file,raw)
  }
  const pkg=path.join(root,'package.json')
  if (fs.existsSync(pkg)) {
    const {type}=JSON.parse(fs.readFileSync(pkg,'utf8'))
    if (type==='module'||type==='commonjs') copies.set('package.json',JSON.stringify({type}))
  }
  return function run(file,changes=new Map(),allowFailure=false) {
    if (!copies.has(file)) throw Error('未登记测试文件')
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'e2e-candidate-'))
    try {
      for (const [relative,raw] of copies) {
        const dest=path.join(tmp,relative)
        fs.mkdirSync(path.dirname(dest),{recursive:true})
        fs.writeFileSync(dest,changes.get(relative)??raw,{flag:'wx'})
      }
      const timeout=Math.floor(deadline-performance.now())
      if (timeout<=0) throw Error('候选复核超时')
      const py=file.endsWith('.py')
      const env={HOME:tmp,USERPROFILE:tmp,TMP:tmp,TEMP:tmp,TMPDIR:tmp,NO_COLOR:'1',
        PYTEST_DISABLE_PLUGIN_AUTOLOAD:'1',PYTHONDONTWRITEBYTECODE:'1'}
      for (const key of ['PATH','SystemRoot','LANG','PYTHONPATH']) if (process.env[key]) env[key]=process.env[key]
      // 每个候选已在单独进程和新目录中执行。支持时省掉 Node 额外的工作进程。
      const single=process.allowedNodeEnvironmentFlags.has('--test-isolation') ? ['--test-isolation=none'] : []
      const p=spawnSync(py?'python':process.execPath,
        py?['-m','pytest','-vv','--no-header',file]:['--test',...single,'--test-reporter=tap',file],
        {cwd:tmp,timeout,env,encoding:'utf8',windowsHide:true,maxBuffer:512*1024,
          killSignal:'SIGKILL',stdio:['ignore','pipe','pipe']})
      if (p.error || p.signal || (p.status!==0 && !(allowFailure && p.status===1))) return
      const out=p.stdout
      if (py) return [...passedNames('pytest',out)]
      // 仅接受无嵌套、无跳过、无重复的完整清单。运行器错误不能当成用例。
      const entries=[...out.matchAll(/^(not ok|ok) \d+ - (.+)$/gm)]
      const names=entries.map(m=>m[2].trim())
      const count=Number(/^# tests (\d+)\s*$/m.exec(out)?.[1])
      const failures=entries.filter(m=>m[1]==='not ok').length
      if (!count || count!==names.length || count>32 || new Set(names).size!==count ||
          names.some(n=>!n || n.length>500 || /\s+# (?:TODO|SKIP)\b/i.test(n)) ||
          !/^# skipped 0\s*$/m.test(out) || !/^# todo 0\s*$/m.test(out) ||
          Number(/^# fail (\d+)\s*$/m.exec(out)?.[1])!==failures ||
          (failures>0)!==(p.status===1) || (failures && (out.match(/code: 'ERR_ASSERTION'/g)||[]).length!==failures)) return
      return names
    } finally { fs.rmSync(tmp,{recursive:true,force:true}) }
  }
}

export function confirmDynamic(root,assets,task,extra,writes,budgetMs) {
  const occupied=new Set([...task.protectedCases,...task.existing,...task.checks.map(c=>c.test),
    ...(task.supplemental||[]),...assets.tests.filter(t=>!extra.some(e=>e.dynamic && e.file===t.file)).flatMap(t=>t.names)])
  const run=candidateRunner(root,assets,budgetMs)
  const changes=new Map(writes.map(w=>[w.change.file,w.next]))
  for (const item of extra.filter(e=>e.dynamic)) {
    const names=run(item.file,new Map(),true)
    if (!names || item.names.some(n=>!names.includes(n)) || names.some(n=>occupied.has(n))) return false
    const after=run(item.file,changes)
    if (!after || names.length!==after.length || names.some(n=>!after.includes(n))) return false
    item.names=names
    for (const name of names) occupied.add(name)
  }
  return true
}
