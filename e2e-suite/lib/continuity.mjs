import fs from 'node:fs'
import path from 'node:path'
import { createHash} from 'node:crypto'
import { git, hash, localFile } from './fs-utils.mjs'
import { runDetail, listRuns } from './project-store.mjs'
import { projectDir, publish, sessionKey } from './store-primitives.mjs'
import {baselineAssertions, fingerprint} from './assertion-history.mjs'
import {runtimeKey} from './smart-schedule.mjs'
import {methodWasCalled} from './method-evidence.mjs'

const directory=(root,baseline)=>path.join(projectDir(root),'coverage',baseline.id)
const revision=/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

// 仅在干净的开工提交上追加通过过的用例。保持初始基线的失败集合与计数不变。
export function rememberCoverage(root,baseline,head,run,hashes) {
  if (!baseline || !revision.test(head) || run.scope!=='full' || !run.policy?.strict ||
      run.pending || run.changedAssertions?.length || !run.passed?.length || !run.runId) return
  const initial=new Set(baseline.cases)
  // 基线同名用例也可能增加了新断言或样本。用开工索引筛选，未变文件不再读取。
  const expanded=new Set()
  for (const {file,digest,marks} of baseline.assertions||[]) {
    if (hashes?.[file] && hashes[file]!==digest) for (const [name] of marks) expanded.add(name)
  }
  const cases=[...new Set(run.passed.filter(n=>!initial.has(n)||expanded.has(n)))].sort()
  if (!cases.length) return
  const dir=directory(root,baseline)
  const file=head+'-'+hash(JSON.stringify(cases))+'.json'
  if (fs.existsSync(path.join(dir,file))) return
  if (git(root,'status','--porcelain=v1','-z','--untracked-files=all','--','.') ||
      git(root,'rev-parse','--verify','HEAD').trim()!==head) return
  try { publish(dir,file,{commit:head,runId:run.runId,cases,assertions:baselineAssertions(root,cases)}) }
  catch (e) { if (!fs.existsSync(path.join(dir,file))) throw e }
}

// 任务完成时文件可能尚未提交。仅保存已执行、可唯一定位的用例和 Git 对象摘要。
// 不把未提交的用例强加给同一提交上的其他分支。
export function stageCoverage(root,task,assets,passed,runId) {
  const dir=directory(root,{id:task.baselineId})
  const required=new Set([...task.checks.map(c=>c.test),...(task.supplemental||[]),...(task.boundaryChecks||[])])
  for (const name of task.protectedCases) required.delete(name)
  if (!required.size) return
  const paths=new Map()
  for (const test of assets.tests) for (const name of test.names) {
    if (required.has(name) && passed.has(name)) paths.set(name,paths.has(name)?null:test.file)
  }
  // 动态名称没有静态位置；只采纳已在副本确认、正式通过且仍冻结的文件。
  for (const h of task.history) for (const item of h.edit?.includedTests || []) {
    if (!item.dynamic || task.frozen[item.file]!==assets.hashes[item.file]) continue
    for (const name of item.names) {
      if (required.has(name) && passed.has(name) && !paths.has(name)) paths.set(name,item.file)
    }
  }
  const files=new Map()
  const staged=new Map()
  for (const [name,file] of paths) if (file) {
    if (!files.has(file)) files.set(file,[])
    files.get(file).push(name)
  }
  for (const [file,cases] of files) {
    const raw=fs.readFileSync(localFile(root,file))
    if (hash(raw)!==assets.hashes[file]) throw Error('测试文件在记录时发生变动')
    const blob=bytes=>createHash(task.commit.length===64?'sha256':'sha1')
      .update('blob '+bytes.length+'\0').update(bytes).digest('hex')
    const blobs=[blob(raw)]
    if (raw.includes('\r\n')) blobs.push(blob(Buffer.from(raw.toString('utf8').replaceAll('\r\n','\n'))))
    staged.set(file,blobs)
    const recovered=task.history.some(h=>!h.correction && h.related?.some(n=>cases.includes(n))) &&
      !task.history.some(h=>h.correction?.file===file)
    const data={commit:task.commit,file,cases,blobs,assertion:fingerprint(file,raw,new Set(cases),true),
      ...(recovered?{recovered:true}:{})}
    const name=task.commit+'-'+hash(JSON.stringify(data))+'.pending'
    const dest=path.join(dir,name)
    if (!fs.existsSync(dest)) {
      try { publish(dir,name,{...data,runId}) }
      catch(e) { if (!fs.existsSync(dest)) throw e }
    }
  }
  return staged
}

// 快路径子集（new-tests-only / file-cache-affected）验证通过的新用例也按 commit+blob 登记为待继承覆盖，
// 提交后自动并入 inheritedCoverage()，不必等 strict 全量 run 才受保护。
export function stageSubsetCoverage(root, baseline, commit, caseEvents, runId) {
  if (!baseline?.id || !revision.test(commit) || !Array.isArray(caseEvents) || !caseEvents.length || !runId) return 0
  let rootReal = path.resolve(root)
  try { rootReal = fs.realpathSync.native(rootReal) } catch {}
  const rootCmp = (process.platform === 'win32' ? rootReal.toLowerCase() : rootReal).replace(/[\\/]+$/, '')
  const existing = new Set(baseline.cases || [])
  const byFile = new Map()
  for (const ev of caseEvents) {
    if (!ev || ev.outcome !== 'passed' || typeof ev.name !== 'string' || !ev.name || !ev.file) continue
    if (existing.has(ev.name)) continue
    let abs = path.isAbsolute(ev.file) ? path.resolve(ev.file) : path.resolve(rootReal, ev.file)
    try { abs = fs.realpathSync.native(abs) } catch {}
    const absCmp = process.platform === 'win32' ? abs.toLowerCase() : abs
    if (!absCmp.startsWith(rootCmp + path.sep)) continue
    const rel = path.relative(rootReal, abs).replaceAll('\\', '/')
    if (!rel) continue
    let set = byFile.get(rel)
    if (!set) { set = new Set(); byFile.set(rel, set) }
    set.add(ev.name)
  }
  if (!byFile.size) return 0
  const dir = directory(root, baseline)
  let count = 0
  for (const [file, caseSet] of byFile) {
    let raw
    try { raw = fs.readFileSync(localFile(root, file)) } catch { continue }
    const cases = [...caseSet].sort()
    const blob = bytes => createHash(commit.length === 64 ? 'sha256' : 'sha1')
      .update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
    const blobs = [blob(raw)]
    if (raw.includes('\r\n')) blobs.push(blob(Buffer.from(raw.toString('utf8').replaceAll('\r\n', '\n'))))
    const assertion = fingerprint(file, raw, caseSet, true)
    const data = { commit, file, cases, blobs, ...(assertion !== undefined ? { assertion } : {}) }
    const name = commit + '-' + hash(JSON.stringify(data)) + '.pending'
    const dest = path.join(dir, name)
    if (!fs.existsSync(dest)) {
      // Supersede prior non-recovered draft .pending files for the same (commit, file)
      // to avoid unbounded zombie files triggering O(P) git rev-list calls.
      try {
        for (const oldFile of fs.readdirSync(dir)) {
          if (!oldFile.endsWith('.pending') || !oldFile.startsWith(commit + '-') || oldFile === name) continue
          try {
            const oldObj = JSON.parse(fs.readFileSync(path.join(dir, oldFile), 'utf8'))
            if (oldObj?.commit === commit && oldObj?.file === file && !oldObj?.recovered) {
              fs.rmSync(path.join(dir, oldFile), { force: true })
            }
          } catch {}
        }
      } catch {}
      try { publish(dir, name, { ...data, runId }); count += cases.length }
      catch (e) { if (!fs.existsSync(dest)) throw e }
    }
  }
  return count
}

// 仅继承当前提交的祖先，合并提交取并集。同目录切换到兄弟分支时不串用。
export function inheritedCoverage(root,baseline,head,assertions=[],recovered=undefined) {
  const dir=directory(root,baseline)
  if (!fs.existsSync(dir)) return []
  const files=fs.readdirSync(dir).filter(f=>f.endsWith('.json') || f.endsWith('.pending'))
  if (!files.length) return []
  if (!revision.test(head) || !revision.test(baseline.commit)) throw Error('无法核对提交')
  const lineage=new Set([head,baseline.commit])
  if (head!==baseline.commit && files.some(f=>!lineage.has(f.split('-')[0]))) {
    for (const id of git(root,'--no-replace-objects','rev-list',head,'^'+baseline.commit).trim().split('\n')) {
      lineage.add(id.trim())
    }
  }
  const names=new Set(), pending=[]
  for (const file of files) {
    const commit=file.split('-')[0]
    if (!revision.test(commit)) throw Error('跨轮用例记录名称异常')
    if (!lineage.has(commit)) continue
    if (file.endsWith('.pending')) {
      if (head!==commit) pending.push(file)
      continue
    }
    const data=JSON.parse(fs.readFileSync(path.join(dir,file),'utf8'))
    if (data.commit!==commit || !Array.isArray(data.cases) || !data.cases.every(n=>typeof n==='string') ||
        file!==commit+'-'+hash(JSON.stringify(data.cases))+'.json') throw Error('跨轮用例记录异常')
    for (const name of data.cases) names.add(name)
    for (const record of data.assertions||[]) assertions.push({...record,sourceCommit:commit})
  }
  // 已由干净开工记录覆盖的用例无需再查 Git。按 commit 批量检索整个区间以捕获先提交后删测。
  const pendingParsed = []
  const filesByCommit = new Map()
  for (const record of pending) {
    const {runId,...data}=JSON.parse(fs.readFileSync(path.join(dir,record),'utf8'))
    const {commit,file,cases,blobs}=data
    if (record!==commit+'-'+hash(JSON.stringify(data))+'.pending' || !revision.test(commit) ||
        typeof file!=='string' || !Array.isArray(cases) || !Array.isArray(blobs)) throw Error('跨轮候选异常')
    if (data.recovered && recovered && data.assertion && recovered.hashes[file]===data.assertion.digest &&
        cases.every(n=>names.has(n)) && assertions.some(a=>a.file===file && a.digest===data.assertion.digest)) {
      recovered.files.add(file)
    }
    const assertionAlreadyCovered = !data.assertion || assertions.some(a=>a.file===file && a.digest===data.assertion.digest)
    if (cases.every(n=>names.has(n)) && assertionAlreadyCovered) {
      if (!data.recovered) {
        try { fs.rmSync(path.join(dir, record), { force: true }) } catch {}
      }
      continue
    }
    pendingParsed.push({ record, data })
    if (!filesByCommit.has(commit)) filesByCommit.set(commit, new Set())
    filesByCommit.get(commit).add(file)
  }
  const objectsByCommit = new Map()
  for (const [commit, fileSet] of filesByCommit) {
    const ids = git(root,'--no-replace-objects','--literal-pathspecs','rev-list',
      '--objects','--no-object-names',head,'^'+commit,'--',...fileSet).trim().split(/\r?\n/).filter(Boolean)
    objectsByCommit.set(commit, new Set(ids))
  }
  for (const { data } of pendingParsed) {
    const {commit,file,cases,blobs}=data
    const objects = objectsByCommit.get(commit) || new Set()
    const sourceBlob=blobs.find(id=>objects.has(id))
    if (sourceBlob) {
      if (data.recovered && recovered && data.assertion && recovered.hashes[file]===data.assertion.digest) recovered.files.add(file)
      for (const name of cases) names.add(name)
      if (data.assertion) assertions.push({...data.assertion,sourceBlob})
    }
  }
  return [...names]
}

// 复用仅用于同一份已完成的运行记录。不能用收据声称重新执行或代替新验收。
export function matchingRun(root,session,task,id,baseline,config,current) {
  const last=task.history.at(-1)
  if (!session || task.state!=='verified' || last?.runId!==id || !last.inputsCovered || last.sourceDigest!==current.files ||
      task.snapshot.files!==current.files || !baseline || task.assessment?.runId!==id) return false
  try {
    const latest=listRuns(root,{limit:1})
    if (latest.unreadable || latest.items[0]?.id!==id) return false
    const run=runDetail(root,id)
    if (!run.runtime || run.runtime!==runtimeKey(root) || run.session!==sessionKey(session) || run.taskId!==task.id || run.commit!==current.head ||
        run.protection?.id!==baseline.id || run.runner!==task.runner || run.scope!=='full' ||
        run.policy?.revision!==config.revision || !run.policy.strict || run.decision!=='pass' ||
        run.testResult!=='passed' || run.pending || run.failing?.length || !run.passed?.length) return false
    const passed=new Set(run.passed)
    return [...task.protectedCases,...inheritedCoverage(root,baseline,current.head),
      ...task.checks.map(c=>c.test),...(task.supplemental||[]),...(task.boundaryChecks||[])].every(name=>passed.has(name)) &&
      task.methods.every(m=>(!m.cleanup || passed.has(m.cleanup)) && methodWasCalled(run.methodEvidence,m))
  } catch { return false }
}
