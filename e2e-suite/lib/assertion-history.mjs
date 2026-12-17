import fs from 'node:fs'
import {git,hash,isTest,localFile} from './task-assets.mjs'

// 仅识别常见的字面量测试名和直接断言。忽略空白和注释，保留字符串中的空白。
// 这是需要核对的线索，不能从文本变化直接判定行为是否等价。
function signatures(file,text) {
  const py=file.endsWith('.py')
  const lexer=py
    ? /#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\n|[a-zA-Z_]\w*|\S/g
    : /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60(?:\\.|[^\x60\\])*\x60|[a-zA-Z_$][\w$]*|\S/g
  const tokens=(text.match(lexer)||[]).filter(t=>py?!t.startsWith('#'):!t.startsWith('//')&&!t.startsWith('/*'))
  const result=new Map()
  let test
  for(let i=0;i<tokens.length;i++){
    const token=tokens[i]
    if(py && token==='def') test=tokens[i+1]?.startsWith('test_')?file+'::'+tokens[i+1]:undefined
    if(!py && (token==='test'||token==='it') && tokens[i+1]==='('){
      const name=tokens[i+2]
      test=/^['"\x60]/.test(name)?name.slice(1,-1):undefined
    }
    if(!test || token!=='assert') continue
    let j=i+1, depth=0
    if(!py){
      if(tokens[j]==='.') j+=2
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

export function fingerprint(file,raw,names) {
  const marks=[...signatures(file,raw.toString('utf8'))].filter(([name])=>names.has(name))
  if(marks.length) return {file,digest:hash(raw),marks}
}

export function baselineAssertions(root,passed,paths) {
  const names=new Set(passed)
  if(!names.size) return []
  const items=[]
  const files=paths ?? git(root,'ls-files','-z','--','.').split('\0').filter(isTest)
  for(const file of files){
    let raw
    try { raw=fs.readFileSync(localFile(root,file)) }
    catch { continue } // 与现有索引相同的安全路径与文件大小上限。
    const item=fingerprint(file,raw,names)
    if(item) items.push(item)
  }
  return items
}

export function changedAssertions(root,records) {
  const inputs=new Map(), changes=new Set()
  for(const {file,digest,marks} of records){
    if(!inputs.has(file)){
      try {
        const raw=fs.readFileSync(localFile(root,file))
        inputs.set(file,{raw,digest:hash(raw)})
      } catch { inputs.set(file,{}) }
    }
    const input=inputs.get(file)
    if(input.digest===digest) continue
    input.now ??= input.raw ? signatures(file,input.raw.toString('utf8')) : new Map()
    for(const [test,old] of marks){
      const remaining=new Map()
      for(const key of input.now.get(test)||[]) remaining.set(key,(remaining.get(key)||0)+1)
      for(const key of old){
        if(!remaining.get(key)){changes.add(test);break}
        remaining.set(key,remaining.get(key)-1)
      }
    }
  }
  return [...changes]
}
