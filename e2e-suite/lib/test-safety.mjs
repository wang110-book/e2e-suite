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

const GIT_PATH_RE = /(?:^|[\\/])\.git(?:[\\/]|$)/i
const JS_UNSAFE_IO = new Set([
  'readFile','readFileSync','writeFile','writeFileSync','appendFile','appendFileSync',
  'open','openSync','readdir','readdirSync','unlink','unlinkSync','rm','rmSync',
  'rmdir','rmdirSync','mkdir','mkdirSync','rename','renameSync','copyFile','copyFileSync',
  'cp','cpSync','truncate','truncateSync','link','linkSync','symlink','symlinkSync',
  'createReadStream','createWriteStream','chmod','chmodSync','chown','chownSync',
  'utimes','utimesSync',
])
const PY_UNSAFE_IO = new Set([
  'open','read_text','read_bytes','write_text','write_bytes','replace','iterdir','glob','rglob',
  'rmtree','copy','copy2','copyfile','copytree','move','remove','removedirs','makedirs',
  'unlink','rmdir','mkdir','rename','listdir','walk','scandir',
])
const UNSAFE_IO = new Set([...JS_UNSAFE_IO, ...PY_UNSAFE_IO])
const JS_IO_SIGNALS = new Set([
  'fs','readFile','readFileSync','writeFile','writeFileSync','appendFile','appendFileSync',
  'open','openSync','readdir','readdirSync','unlink','unlinkSync','rm','rmSync',
  'rmdir','rmdirSync','mkdir','mkdirSync','rename','renameSync','copyFile','copyFileSync',
  'cp','cpSync','truncate','truncateSync','link','linkSync','symlink','symlinkSync',
  'createReadStream','createWriteStream','chmod','chmodSync','chown','chownSync',
  'utimes','utimesSync','stat','statSync','lstat','lstatSync',
])
const JS_FS_MODULES = new Set(['node:fs','fs','node:fs/promises','fs/promises'])
const PATH_BUILDERS = new Set([
  'join','resolve','normalize','Path','PurePath','PosixPath','WindowsPath',
  'URL','fileURLToPath','pathToFileURL',
])
const REGEX_KEYWORDS = new Set([
  'return','throw','case','in','of','typeof','void','delete','await','yield','new',
])
const MULTI_OPS = ['===','!==','==','!=','<=','>=','=>']

function isGitPathStr(v) {
  return GIT_PATH_RE.test(v)
}

function decodeEscape(ch) {
  if (ch === 'n') return '\n'
  if (ch === 'r') return '\r'
  if (ch === 't') return '\t'
  return ch
}

function tokenize(text, isPy) {
  const tokens = []
  const templateBraceDepths = []
  let braceDepth = 0
  let lineStart = 0
  let i = 0
  const len = text.length
  const push = tok => {
    if (isPy && tok.type === 'id' && (tok.value === 'def' || tok.value === 'class')) {
      tok.col = i - lineStart
    }
    tokens.push(tok)
  }

  function canStartRegex() {
    if (!tokens.length) return true
    const prev = tokens[tokens.length - 1]
    if (prev.type === 'nl') return true
    if (prev.type === 'op') return prev.value !== ')' && prev.value !== ']'
    if (prev.type === 'id') return REGEX_KEYWORDS.has(prev.value)
    return false
  }

  function scanTemplateChunk() {
    let val = ''
    while (i < len) {
      const ch = text[i]
      if (ch === '\\' && i + 1 < len) {
        val += decodeEscape(text[i + 1])
        i += 2
        continue
      }
      if (ch === '`') {
        i++
        tokens.push({ type: 'str', value: val })
        return
      }
      if (ch === '$' && text[i + 1] === '{') {
        tokens.push({ type: 'str', value: val })
        templateBraceDepths.push(braceDepth)
        braceDepth++
        i += 2
        return
      }
      val += ch
      i++
    }
    tokens.push({ type: 'str', value: val })
  }

  while (i < len) {
    const ch = text[i]
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      i++
      lineStart = i
      tokens.push({ type: 'nl', value: '\n' })
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
      i++
      continue
    }
    if (isPy && ch === '#') {
      while (i < len && text[i] !== '\n' && text[i] !== '\r') i++
      continue
    }
    if (!isPy && ch === '/') {
      if (text[i + 1] === '/') {
        i += 2
        while (i < len && text[i] !== '\n' && text[i] !== '\r') i++
        continue
      }
      if (text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2)
        i = end >= 0 ? end + 2 : len
        continue
      }
      if (canStartRegex()) {
        let j = i + 1
        let inClass = false
        let closed = false
        while (j < len) {
          const rc = text[j]
          if (rc === '\n' || rc === '\r') break
          if (rc === '\\' && j + 1 < len) { j += 2; continue }
          if (rc === '[') inClass = true
          else if (rc === ']') inClass = false
          else if (rc === '/' && !inClass) { closed = true; j++; break }
          j++
        }
        if (closed) {
          while (j < len && /[a-z]/i.test(text[j])) j++
          tokens.push({ type: 're', value: text.slice(i, j) })
          i = j
          continue
        }
      }
    }
    // Python optional string prefixes (r, f, b, u, rf, rb, fr, br, etc.)
    if (isPy && /[rRfFbBuU]/.test(ch)) {
      let j = i
      while (j < len && j - i < 2 && /[rRfFbBuU]/.test(text[j])) j++
      if (j < len && (text[j] === "'" || text[j] === '"')) {
        const raw = /[rR]/.test(text.slice(i, j))
        const quote = text[j]
        const triple = text.slice(j, j + 3) === quote.repeat(3)
        const delim = triple ? quote.repeat(3) : quote
        j += delim.length
        let val = ''
        while (j < len) {
          if (text[j] === '\\' && j + 1 < len) {
            if (raw) {
              if (text[j + 1] === quote || text[j + 1] === '\\') { val += text[j + 1]; j += 2; continue }
              val += text[j]; j++; continue
            }
            val += decodeEscape(text[j + 1])
            j += 2
            continue
          }
          if (triple ? text.slice(j, j + 3) === delim : text[j] === quote) {
            j += delim.length
            break
          }
          val += text[j]
          j++
        }
        tokens.push({ type: 'str', value: val })
        i = j
        continue
      }
    }
    if (ch === "'" || ch === '"') {
      const triple = isPy && text.slice(i, i + 3) === ch.repeat(3)
      const delim = triple ? ch.repeat(3) : ch
      i += delim.length
      let val = ''
      while (i < len) {
        if (text[i] === '\\' && i + 1 < len) {
          val += decodeEscape(text[i + 1])
          i += 2
          continue
        }
        if (triple ? text.slice(i, i + 3) === delim : text[i] === ch) {
          i += delim.length
          break
        }
        val += text[i]
        i++
      }
      tokens.push({ type: 'str', value: val })
      continue
    }
    if (!isPy && ch === '`') {
      i++
      scanTemplateChunk()
      continue
    }
    if (!isPy && ch === '{') {
      braceDepth++
      tokens.push({ type: 'op', value: '{' })
      i++
      continue
    }
    if (!isPy && ch === '}') {
      if (templateBraceDepths.length && templateBraceDepths[templateBraceDepths.length - 1] === braceDepth - 1) {
        templateBraceDepths.pop()
        braceDepth--
        i++
        scanTemplateChunk()
        continue
      }
      if (braceDepth > 0) braceDepth--
      tokens.push({ type: 'op', value: '}' })
      i++
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1
      while (j < len && /[\w$]/.test(text[j])) j++
      const val = text.slice(i, j)
      const tok = { type: 'id', value: val }
      if (isPy && (val === 'def' || val === 'class')) tok.col = i - lineStart
      if (isPy && (!tokens.length || tokens[tokens.length - 1].type === 'nl')) tok.col = i - lineStart
      tokens.push(tok)
      i = j
      continue
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1
      while (j < len && /[\w.]/.test(text[j])) j++
      tokens.push({ type: 'num', value: text.slice(i, j) })
      i = j
      continue
    }
    const multi = MULTI_OPS.find(op => text.startsWith(op, i))
    if (multi) {
      tokens.push({ type: 'op', value: multi })
      i += multi.length
      continue
    }
    tokens.push({ type: 'op', value: ch })
    i++
  }
  return tokens
}

function matchClose(tokens, openIdx, openOp, closeOp) {
  let depth = 0
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.type === 'op') {
      if (t.value === openOp) depth++
      else if (t.value === closeOp) {
        depth--
        if (depth === 0) return i
      }
    }
  }
  return tokens.length
}

function tokensRefGit(slice, sliceStart, bindings) {
  let braceDepth = 0
  for (let k = 0; k < slice.length; k++) {
    const t = slice[k]
    if (t.type === 'op') {
      if (t.value === '{') braceDepth++
      else if (t.value === '}' && braceDepth > 0) braceDepth--
      continue
    }
    if (braceDepth !== 0) continue
    if (t.type === 'str' && isGitPathStr(t.value)) return true
    if (t.type === 'id' && slice[k - 1]?.value !== '.' && isGitVarAt(t.value, sliceStart + k, bindings)) return true
  }
  return false
}

function isGitVarAt(name, idx, bindings) {
  const ranges = bindings.get(name)
  if (!ranges) return false
  for (const r of ranges) {
    if (r.start <= idx && idx <= r.end) return true
  }
  return false
}

function addBinding(bindings, name, start, end) {
  let list = bindings.get(name)
  if (!list) { list = []; bindings.set(name, list) }
  if (!list.some(r => r.start === start && r.end === end)) list.push({ start, end })
}

function rhsBuildsGitPath(rhs, rhsStart, bindings) {
  let braceDepth = 0
  const callStack = []
  for (let k = 0; k < rhs.length; k++) {
    const t = rhs[k]
    if (t.type === 'op') {
      if (t.value === '{') braceDepth++
      else if (t.value === '}' && braceDepth > 0) braceDepth--
      else if (t.value === '(') {
        const prev = rhs[k - 1]
        callStack.push(prev?.type === 'id' ? prev.value : null)
      } else if (t.value === ')') {
        if (callStack.length) callStack.pop()
      }
      continue
    }
    if (braceDepth !== 0) continue
    if (!callStack.every(fn => fn === null || PATH_BUILDERS.has(fn))) continue
    if (t.type === 'str' && isGitPathStr(t.value)) return true
    if (t.type === 'id' && rhs[k - 1]?.value !== '.' && isGitVarAt(t.value, rhsStart + k, bindings)) return true
  }
  return false
}

function computeEnclosingEnds(tokens, isPy) {
  const ends = new Int32Array(tokens.length)
  ends.fill(tokens.length)
  if (isPy) {
    // Indentation-scoped def/class block ends so taint in test_a() does not leak to test_b().
    const scopeStack = []
    let atLineStart = true
    let indent = 0
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]
      if (t.type === 'nl') {
        atLineStart = true
        indent = 0
        continue
      }
      if (atLineStart) {
        indent = t.col ?? 0
        atLineStart = false
        while (scopeStack.length && indent <= scopeStack[scopeStack.length - 1].indent) {
          const s = scopeStack.pop()
          ends[s.idx] = i
        }
        if (t.type === 'id' && (t.value === 'def' || t.value === 'class')) {
          scopeStack.push({ idx: i, indent })
        }
      }
    }
    while (scopeStack.length) {
      const s = scopeStack.pop()
      ends[s.idx] = tokens.length
    }
    // Propagate active def/class end to every token inside its block (linear pass).
    const active = []
    for (let i = 0; i < tokens.length; i++) {
      while (active.length && i >= active[active.length - 1]) active.pop()
      if (ends[i] < tokens.length) active.push(ends[i])
      if (active.length) ends[i] = active[active.length - 1]
    }
    return ends
  }
  // Two-pass linear O(N) brace matching (replaces worst-case O(N^2) inner fill).
  const matchCloseIdx = new Int32Array(tokens.length)
  matchCloseIdx.fill(-1)
  const stack = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.type === 'op' && t.value === '{') {
      stack.push(i)
    } else if (t.type === 'op' && t.value === '}' && stack.length) {
      matchCloseIdx[stack.pop()] = i
    }
  }
  const closeStack = []
  for (let i = 0; i < tokens.length; i++) {
    if (matchCloseIdx[i] !== -1) closeStack.push(matchCloseIdx[i])
    if (closeStack.length) ends[i] = closeStack[closeStack.length - 1]
    while (closeStack.length && i >= closeStack[closeStack.length - 1]) closeStack.pop()
  }
  return ends
}

function extractReceiver(tokens, dotIdx) {
  let start = dotIdx - 1
  while (start >= 0) {
    const t = tokens[start]
    if (t.type === 'op' && (t.value === ')' || t.value === ']')) {
      const openOp = t.value === ')' ? '(' : '['
      let depth = 0
      while (start >= 0) {
        const cur = tokens[start]
        if (cur.type === 'op') {
          if (cur.value === t.value) depth++
          else if (cur.value === openOp) {
            depth--
            if (depth === 0) break
          }
        }
        start--
      }
      start--
      continue
    }
    if (t.type === 'id' || (t.type === 'op' && t.value === '.')) {
      start--
      continue
    }
    break
  }
  return { start: start + 1, tokens: tokens.slice(start + 1, dotIdx) }
}

const UNSAFE_IO_RE = new RegExp('\\b(?:' + [...UNSAFE_IO].join('|') + ')\\b')
const inspectCache = new Map()
const MAX_INSPECT_CACHE = 512

function hasGitInternalIo(text, isPy) {
  if (!UNSAFE_IO_RE.test(text)) return false
  const tokens = tokenize(text, isPy)
  if (!tokens.some(t => t.type === 'str' && isGitPathStr(t.value))) return false
  if (!isPy) {
    const hasIoSignal = tokens.some(t =>
      (t.type === 'id' && JS_IO_SIGNALS.has(t.value)) ||
      (t.type === 'str' && JS_FS_MODULES.has(t.value))
    )
    if (!hasIoSignal) return false
  }

  const enclosingEnds = computeEnclosingEnds(tokens, isPy)

  // Pass 1: track variables directly bound to .git paths within their enclosing block scope
  const bindings = new Map()
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < tokens.length - 2; i++) {
      const t = tokens[i]
      if (t.type !== 'id' || tokens[i - 1]?.value === '.') continue
      if (tokens[i + 1]?.type !== 'op' || tokens[i + 1].value !== '=') continue
      let pDepth = 0, bDepth = 0, cDepth = 0
      let end = i + 2
      while (end < tokens.length) {
        const cur = tokens[end]
        if (pDepth === 0 && bDepth === 0 && cDepth === 0) {
          if (cur.type === 'nl' || (cur.type === 'op' && ';,)]}'.includes(cur.value))) break
        }
        if (cur.type === 'op') {
          if (cur.value === '(') pDepth++
          else if (cur.value === ')' && pDepth > 0) pDepth--
          else if (cur.value === '[') bDepth++
          else if (cur.value === ']' && bDepth > 0) bDepth--
          else if (cur.value === '{') cDepth++
          else if (cur.value === '}' && cDepth > 0) cDepth--
        }
        end++
      }
      if (rhsBuildsGitPath(tokens.slice(i + 2, end), i + 2, bindings)) {
        addBinding(bindings, t.value, i, enclosingEnds[i])
      }
    }
  }

  // Pass 2: detect unsafe I/O calls referencing .git paths in arguments or receiver
  const langUnsafeIo = isPy ? PY_UNSAFE_IO : JS_UNSAFE_IO
  for (let i = 0; i < tokens.length - 1; i++) {
    const t = tokens[i]
    if (t.type !== 'id' || !langUnsafeIo.has(t.value)) continue
    if (tokens[i + 1]?.type !== 'op' || tokens[i + 1].value !== '(') continue
    const endIdx = matchClose(tokens, i + 1, '(', ')')
    if (tokensRefGit(tokens.slice(i + 2, endIdx), i + 2, bindings)) return true
    if (tokens[i - 1]?.type === 'op' && tokens[i - 1].value === '.') {
      const receiver = extractReceiver(tokens, i - 1)
      if (tokensRefGit(receiver.tokens, receiver.start, bindings)) return true
    }
  }
  return false
}

// Inspect committed tests too. A clean worktree is not evidence that a test is portable.
export function inspectTests(root) {
  const findings = []
  function walk(folder) {
    if (findings.length >= 8) return
    for (const e of fs.readdirSync(folder,{withFileTypes:true})) {
      if (findings.length >= 8) return
      if (skipped.has(e.name) || e.isSymbolicLink()) continue
      const file=path.join(folder,e.name)
      if (e.isDirectory()) { walk(file); if (findings.length >= 8) return; continue }
      const rel=path.relative(root,file).replaceAll('\\','/')
      if (!e.isFile() || !/\.(?:[cm]?[jt]sx?|py)$/i.test(rel) || !isTest.test(rel)) continue
      const st = fs.statSync(file)
      if (st.size > 2*1024*1024) continue
      const cached = inspectCache.get(file)
      let gitInternal
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        gitInternal = cached.gitInternal
      } else {
        const text = fs.readFileSync(file, 'utf8')
        const isPy = /\.py$/i.test(rel)
        gitInternal = hasGitInternalIo(text, isPy)
        if (inspectCache.size >= MAX_INSPECT_CACHE) {
          const oldest = inspectCache.keys().next().value
          if (oldest !== undefined) inspectCache.delete(oldest)
        }
        inspectCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, gitInternal })
      }
      const temporary=probe.test(e.name) && /(?:\.test\.|\.spec\.|^test_|_test\.py)/i.test(e.name)
      if (gitInternal || temporary) findings.push({file:rel,kind:gitInternal?'git-internal':'temporary-probe'})
      if (findings.length >= 8) return
    }
  }
  walk(root)
  return findings
}

export function guardEnvironment(root,runner,env) {
  if (runner==='pytest' || runner==='unittest') {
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
  const dir=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'e2e-diagnostic-')))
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
