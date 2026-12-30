import fs from 'node:fs'
import path from 'node:path'
import { git, hash, isTest, localFile } from './fs-utils.mjs'
import {analyzeJsFile,analyzePyFile} from './code-ast.mjs'

const tsTestFile = /\.(?:[cm]?ts|[jt]sx)$/
const isAssertionTest = file =>
  isTest(file) || /(?:^|\/)(?:test\.[cm]?[jt]sx?|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/.test(file)
function readAssertionFile(root, file) {
  if (!tsTestFile.test(file)) return fs.readFileSync(localFile(root, file))
  if (typeof file !== 'string' || /[\\:\0\r\n]/.test(file) ||
      file.split('/').some(part => !part || part.startsWith('.') || part === 'node_modules' || /[. ]$/.test(part))) {
    throw Error('需要项目内的相对测试文件路径')
  }
  let target = root
  const parts = file.split('/')
  for (const [i, part] of parts.entries()) {
    target = path.join(target, part)
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    const last = i === parts.length - 1
    if (!stat || stat.isSymbolicLink() || (last ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      throw Error('文件不可用或包含链接：' + file)
    }
    if (last && stat.size > 1024 * 1024) throw Error('源文件超过 1 MiB：' + file)
  }
  return fs.readFileSync(target)
}

function consumeBalanced(tokens, start) {
  let j = start, depth = 0
  for (; j < tokens.length; j++) {
    const c = tokens[j]
    if (['(','[','{'].includes(c)) depth++
    else if ([')',']','}'].includes(c)) {
      depth--
      if (!depth) return j + 1
    }
  }
  return j
}

// 仅识别常见的字面量测试名和直接断言。忽略空白和注释，保留字符串中的空白。
// 这是需要核对的线索，不能从文本变化直接判定行为是否等价。
function tokensFor(file,text) {
  const py=file.endsWith('.py')
  const lexer=py
    ? /#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\n|[a-zA-Z_]\w*|\S/g
    : /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60(?:\\.|[^\x60\\])*\x60|\n|[a-zA-Z_$][\w$]*|\S/g
  return (text.match(lexer)||[]).filter(t=>py?!t.startsWith('#'):!t.startsWith('//')&&!t.startsWith('/*'))
}
function signatures(file,text) {
  const py=file.endsWith('.py')
  if (py) {
    const ast=analyzePyFile(file,text)
    if (ast?.ok && ast.assertionsByTest) {
      const result=new Map()
      for (const [id,sigs] of Object.entries(ast.assertionsByTest)) {
        if (!sigs.length) continue
        result.set(id,[...sigs])
        // Also alias ClassName::test_foo -> file::test_foo if unique? Keep exact IDs for precision.
      }
      return result
    }
  } else {
    const ast=analyzeJsFile(file,text)
    if (ast?.ok && ast.assertionsByTest) {
      const result=new Map()
      for (const [name,sigs] of Object.entries(ast.assertionsByTest)) {
        if (sigs.length) result.set(name,[...sigs])
      }
      return result
    }
  }
  const tokens=tokensFor(file,text).filter(t=>py || t!=='\n')
  const result=new Map()
  let test
  for(let i=0;i<tokens.length;i++){
    const token=tokens[i]
    if(py && token==='def') test=tokens[i+1]?.startsWith('test_')?file+'::'+tokens[i+1]:test
    if(!py && (token==='test'||token==='it') && tokens[i-1]!=='.' && tokens[i+1]==='('){
      const name=tokens[i+2]
      test=/^['"\x60]/.test(name)?name.slice(1,-1):undefined
    }
    if(!test) continue
    if(!py && token==='expect' && (tokens[i+1]==='(' || tokens[i+1]==='.')){
      let j=i+1
      while(tokens[j]==='.' && /^[a-zA-Z_$][\w$]*$/.test(tokens[j+1]||'')) j+=2
      if(tokens[j]!=='(') continue
      j=consumeBalanced(tokens,j)
      let matched=false
      while(tokens[j]==='.' && /^[a-zA-Z_$][\w$]*$/.test(tokens[j+1]||'')){
        matched=true
        j+=2
        if(tokens[j]==='(') j=consumeBalanced(tokens,j)
      }
      if(!matched) continue
      if(!result.has(test)) result.set(test,[])
      result.get(test).push(hash(JSON.stringify(tokens.slice(i,j))))
      i=j-1
      continue
    }
    if(token!=='assert') continue
    let j=i+1, depth=0
    if(!py){
      while(tokens[j]==='.') j+=2
      if(tokens[j]!=='(') continue
    }
    for(;j<tokens.length;j++){
      const c=tokens[j]
      if(!depth && (c===';' || c==='\n')) break
      if(['(','[','{'].includes(c)) depth++
      if([')',']','}'].includes(c)) {
        depth--
        if(!py && !depth){j++;break}
      }
    }
    if(!result.has(test)) result.set(test,[])
    result.get(test).push(hash(JSON.stringify(tokens.slice(i,j).filter(t=>t!=='\n'))))
    i=j-1
  }
  return result
}

// 生成模板中，循环、调用入口和输入常在 assert 之外。只解析数据，不执行测试源码。
// 保存行摘要的多重集。大表与区间不展开成重复的源码，也不把原始输入写入记录。
const generated=text=>/\bas\s+subject\b/.test(text) && /(?:JSON\s*\.\s*parse|json\s*\.\s*loads)/.test(text)
function template(file,text) {
  if (!generated(text)) return
  const py=file.endsWith('.py')
  const tokens=tokensFor(file,text)
  const source=py?text.split('\n'):null
  const lines=[]
  let line=[],number=0
  tokens.push('\n')
  for (const token of tokens) {
    if (token!=='\n') {line.push(token);continue}
    if (line.length) lines.push({parts:line,indent:py?source[number].match(/^\s*/)[0]:''})
    number++
    line=[]
  }
  const frame=[],rows=[],ranges=[]
  let single=false,inside=false
  const levels=['']
  for (const {parts,indent} of lines) {
    const s=parts.join('')
    if (s.startsWith(py?'deftest_':'test(')) {
      if (inside) break
      inside=true
    }
    if (py) {
      while (levels.length>1 && !indent.startsWith(levels.at(-1))) levels.pop()
      if (indent!==levels.at(-1)) levels.push(indent)
    }
    if (s.startsWith(py?'actual=subject(*json.loads(':'constactual=awaitsubject(...JSON.parse(')) single=true
    if (s.startsWith(py?'forargs,expectedinjson.loads(':'for(const[args,expected]ofJSON.parse(')) {
      const index=parts.findIndex(t=>t.startsWith('"'))
      try {
        const table=JSON.parse(JSON.parse(parts[index]))
        if (!Array.isArray(table) || table.length>4096) return
        for (const row of table) rows.push(hash(JSON.stringify(row)))
      } catch {return}
      parts[index]='<rows>'
    } else if (s.startsWith(py?'assertjson.dumps(subject(*json.loads(':'{constactual=subject(...JSON.parse(')) {
      rows.push(hash(JSON.stringify([levels.length,parts])))
      continue
    } else if (s.startsWith(py?'forvalueinrange(':'for(letvalue=')) {
      const match=py ? /^forvalueinrange\((-?\d+),(-?\d+)\+1\):$/.exec(s)
        : /^for\(letvalue=(-?\d+);value<=(-?\d+);value\+\+\)\{$/.exec(s)
      if (!match || !match.slice(1).every(v=>Number.isSafeInteger(Number(v)))) return
      ranges.push([Number(match[1]),Number(match[2])])
      frame.push('<range>',levels.length)
      continue
    }
    if (py) frame.push(levels.length)
    for (const part of parts) frame.push(part)
  }
  if (!rows.length && !ranges.length && !single) return
  return {frame:hash(JSON.stringify(frame)),rows,ranges}
}

function containsAll(now,old) {
  const remaining=new Map()
  for (const key of now) remaining.set(key,(remaining.get(key)||0)+1)
  for (const key of old) {
    if (!remaining.get(key)) return false
    remaining.set(key,remaining.get(key)-1)
  }
  return true
}

function preserves(now,old) {
  return now?.frame===old.frame && containsAll(now.rows,old.rows) &&
    old.ranges.every(([lo,hi],i)=>now.ranges[i]?.[0]<=lo && now.ranges[i][1]>=hi)
}

export function fingerprint(file,raw,names,gitBacked=false) {
  const text=raw.toString('utf8')
  const baseNames=new Set()
  for (const n of names) {
    baseNames.add(n)
    if (typeof n==='string' && n.includes('[')) baseNames.add(n.slice(0,n.indexOf('[')))
  }
  const marks=[...signatures(file,text)].filter(([name])=>baseNames.has(name))
  // 已提交的矩阵按需从 Git 还原，不在每轮记录里复制数千条行摘要。
  if(marks.length) return {file,digest:hash(raw),marks,
    template:gitBacked && generated(text)?'git':template(file,text)??null}
}

export function baselineAssertions(root,passed,paths) {
  const names=new Set()
  for (const name of passed) {
    names.add(name)
    const sep = typeof name === 'string' ? name.lastIndexOf(' > ') : -1
    if (sep >= 0) names.add(name.slice(sep + 3).trim())
  }
  if(!names.size) return []
  const items=[]
  const files=paths ?? git(root,'ls-files','-z','--','.').split('\0').filter(isAssertionTest)
  for(const file of files){
    let raw
    try { raw=readAssertionFile(root,file) }
    catch { continue } // 与现有索引相同的安全路径与文件大小上限。
    const item=fingerprint(file,raw,names,paths===undefined)
    if(item) items.push(item)
  }
  return items
}

// 4.8 的基线只有断言摘要。仅在文件变化后按原提交或已核实的 blob 回读，
// 校验原文件摘要（含 Windows 换行转换），不以当前工作区内容重建旧证据。
function historicalTemplate(root,record,commit) {
  const {file,digest,sourceBlob,sourceCommit=commit}=record
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sourceBlob||sourceCommit)) throw Error('无法定位历史测试')
  const text=git(root,'--no-replace-objects','cat-file','blob',sourceBlob||sourceCommit+':./'+file)
  if (hash(text)!==digest && hash(text.replace(/\r?\n/g,'\r\n'))!==digest && hash(text.replace(/\r\n/g,'\n'))!==digest) throw Error('旧测试摘要不符')
  return template(file,text)
}

export function changedAssertions(root,records,commit,details=[]) {
  const inputs=new Map(), changes=new Set()
  const legacy=new Map()
  for(const record of records){
    const {file,digest,marks}=record
    if(!inputs.has(file)){
      try {
        const raw=readAssertionFile(root,file)
        inputs.set(file,{raw,digest:hash(raw)})
      } catch { inputs.set(file,{}) }
    }
    const input=inputs.get(file)
    if(input.digest===digest) continue
    if (!input.now) {
      const text=input.raw?.toString('utf8')??''
      input.now=signatures(file,text)
      input.template=template(file,text)
    }
    let prior=record.template
    if ((prior===undefined || prior==='git') && input.raw) {
      const key=file+'\0'+digest
      try {
        if (!legacy.has(key)) legacy.set(key,historicalTemplate(root,record,commit))
        prior=legacy.get(key)
      } catch {
        for (const [test] of marks) changes.add(test)
        continue
      }
    }
    const lost=prior && !preserves(input.template,prior)
    if (lost && details.length<12) {
      const current=input.template
      let reason='template'
      if (current?.frame===prior.frame) reason=containsAll(current.rows,prior.rows)?'range':'samples'
      details.push({file,reason,previous:prior.rows.length,current:current?.rows.length??null})
    }
    for(const [test,old] of marks){
      if(lost || !containsAll(input.now.get(test)||[],old)) changes.add(test)
    }
  }
  return [...changes]
}
