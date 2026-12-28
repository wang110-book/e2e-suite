import fs from 'node:fs'
import path from 'node:path'
import { maskNonCode } from './behavior-probe.mjs'
import { classifyDiffText, parseParamNames } from './diff-inputs.mjs'
import { git, localFile } from './task-assets.mjs'

const METHOD_RE = /^(?:export\s+)?(?:async\s+)?(?:(?:def|function)\s+([a-zA-Z_]\w*)\s*\(([^)]*)\)|(?:const|let)\s+([a-zA-Z_]\w*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>)/gm
const MAX_FILE_BYTES = 512 * 1024
const MAX_METHOD_LINES = 200
const MAX_OBLIGATIONS = 8
const MAX_GAPS = 16

function stripCommentsOnly(lines, py) {
  const state = { inBlockComment: false }
  const out = []
  for (const raw of lines) {
    const chars = raw.split('')
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i], next = raw[i + 1]
      if (state.quote) {
        if (ch === '\\' && i + 1 < raw.length) { i++; continue }
        if (raw.startsWith(state.quote, i)) {
          i += state.quote.length - 1
          delete state.quote
        }
        continue
      }
      if (!py && state.inBlockComment) {
        chars[i] = ' '
        if (ch === '*' && next === '/') { chars[++i] = ' '; state.inBlockComment = false }
        continue
      }
      if (!py && ch === '/' && next === '*') {
        chars[i] = ' '; chars[++i] = ' '; state.inBlockComment = true; continue
      }
      if ((py && ch === '#') || (!py && ch === '/' && next === '/')) {
        for (let j = i; j < raw.length; j++) chars[j] = ' '
        break
      }
      if (ch === "'" || ch === '"' || (!py && ch === '`')) {
        state.quote = py && raw.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch
        i += state.quote.length - 1
      }
    }
    const trimmed = chars.join('').trim()
    if (trimmed) out.push(trimmed)
  }
  return out.join('\n')
}

export function extractMethodBodies(text, py) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) return []
  const norm = text.replaceAll('\r\n', '\n')
  const lines = norm.split('\n')
  const results = []
  METHOD_RE.lastIndex = 0
  for (const match of norm.matchAll(METHOD_RE)) {
    const name = match[1] || match[3]
    const inputs = (match[2] ?? match[4]).trim()
    const startLine = norm.slice(0, match.index).split('\n').length
    const startIdx = startLine - 1
    let endIdx = startIdx
    if (py) {
      const defIndent = (lines[startIdx].match(/^[ \t]*/) || [''])[0].length
      for (let i = startIdx + 1; i < lines.length && i - startIdx <= MAX_METHOD_LINES + 5; i++) {
        const line = lines[i]
        const stripped = line.trim()
        if (!stripped || stripped.startsWith('#')) continue
        const indent = (line.match(/^[ \t]*/) || [''])[0].length
        if (indent <= defIndent) break
        endIdx = i
      }
      if (endIdx === startIdx) endIdx = startIdx
    } else {
      const state = { inBlockComment: false }
      let depth = 0
      let sawBrace = false
      let singleArrow = false
      for (let i = startIdx; i < lines.length && i - startIdx <= MAX_METHOD_LINES + 5; i++) {
        const masked = maskNonCode(lines[i], false, state)
        if (i === startIdx && /=>/.test(masked)) {
          const afterArrow = masked.slice(masked.indexOf('=>') + 2)
          if (!afterArrow.includes('{')) {
            singleArrow = true
            endIdx = i
            if (afterArrow.includes(';')) break
            continue
          }
        }
        if (singleArrow) {
          endIdx = i
          if (masked.includes(';') || (!masked.trim() && i > startIdx)) break
          continue
        }
        for (const ch of masked) {
          if (ch === '{') { depth++; sawBrace = true }
          else if (ch === '}') depth--
        }
        endIdx = i
        if (sawBrace && depth <= 0 && !state.inBlockComment) break
        if (i > startIdx && !sawBrace && /^\s*(?:export\s|(?:async\s+)?function\s)/.test(masked)) {
          endIdx = i - 1
          break
        }
      }
    }
    const bodyLines = lines.slice(startIdx, endIdx + 1)
    if (bodyLines.length > MAX_METHOD_LINES) continue
    results.push({
      name,
      inputs,
      line: startLine,
      lines: bodyLines,
      normalizedCode: stripCommentsOnly(bodyLines, py),
    })
  }
  return results
}

function lcsDiff(beforeLines, afterLines) {
  const m = beforeLines.length, n = afterLines.length
  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = beforeLines[i] === afterLines[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const addedIdx = [], removedLines = [], diffLines = []
  let i = 0, j = 0
  while (i < m && j < n) {
    if (beforeLines[i] === afterLines[j]) {
      i++; j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      removedLines.push(beforeLines[i])
      diffLines.push('-' + beforeLines[i])
      i++
    } else {
      addedIdx.push(j)
      diffLines.push('+' + afterLines[j])
      j++
    }
  }
  while (i < m) { removedLines.push(beforeLines[i]); diffLines.push('-' + beforeLines[i]); i++ }
  while (j < n) { addedIdx.push(j); diffLines.push('+' + afterLines[j]); j++ }
  return { addedIdx, removedLines, diffText: diffLines.join('\n') }
}

function gcd(a, b) {
  let x = Math.abs(a), y = Math.abs(b)
  while (y) { const t = x % y; x = y; y = t }
  return x || 1
}

function balancedCallArg(text, startIdx) {
  let depth = 0, quote = null
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return text.slice(startIdx + 1, i)
    }
  }
  return null
}

function enclosingGuard(lines, lineIdx, paramIndex, py) {
  const indentOf = s => (s.match(/^[ \t]*/) || [''])[0].length
  const targetIndent = indentOf(lines[lineIdx] || '')
  for (let i = lineIdx - 1; i >= 0; i--) {
    const raw = lines[i]
    if (!raw.trim()) continue
    const masked = maskNonCode(raw, py).trim()
    if (!masked) continue
    if (py && indentOf(raw) >= targetIndent) continue
    let m = /^(?:if|elif)\s*\(?\s*(!|\bnot\s+)?\s*([a-zA-Z_]\w*)\s*\)?\s*:?/.exec(masked)
    if (m && paramIndex.has(m[2])) {
      return { idx: paramIndex.get(m[2]), name: m[2], value: !m[1] }
    }
    m = /^(?:if|elif)\s*\(?\s*([a-zA-Z_]\w*)\s*(?:===?|!==?)\s*(true|false|True|False)\s*\)?\s*:?/.exec(masked)
    if (m && paramIndex.has(m[1])) {
      const bool = m[2].toLowerCase() === 'true'
      const neg = masked.includes('!=')
      return { idx: paramIndex.get(m[1]), name: m[1], value: neg ? !bool : bool }
    }
    if (!py && /^\s*(?:if|else\s+if)\b/.test(masked)) break
    if (py) break
  }
  return null
}

function ternaryGuard(maskedLine, matchIndex, paramIndex) {
  const qIdx = maskedLine.indexOf('?')
  const cIdx = qIdx >= 0 ? maskedLine.indexOf(':', qIdx + 1) : -1
  if (qIdx < 0 || cIdx < 0) return null
  const before = maskedLine.slice(0, qIdx)
  const condMatch = /(?:\b([a-zA-Z_]\w*)|!\s*([a-zA-Z_]\w*))\s*$/.exec(before)
  if (!condMatch) return null
  const name = condMatch[1] || condMatch[2]
  if (!paramIndex.has(name)) return null
  const truthy = !condMatch[2]
  if (matchIndex > qIdx && matchIndex < cIdx) return { idx: paramIndex.get(name), name, value: truthy }
  if (matchIndex > cIdx) return { idx: paramIndex.get(name), name, value: !truthy }
  return null
}

function defaultArgFor(name, idx, allObserved) {
  for (const row of allObserved) {
    if (row && Number.isSafeInteger(row[idx]) && row[idx] > 0) return row[idx]
  }
  if (/^(?:is|has|can|allow|enable|member|vip|remote|urgent)/i.test(name)) return false
  return 10
}

function buildTuple(paramNames, overrides, observed = []) {
  const tuple = paramNames.map((n, i) => defaultArgFor(n, i, observed))
  for (const [idx, val] of Object.entries(overrides)) {
    tuple[Number(idx)] = val
  }
  return tuple
}

function parseJointClauses(line, paramIndex) {
  const clauses = line.split(/\s*(?:&&|\band\b)\s*/)
  if (clauses.length < 2) return null
  const constraints = []
  const seenIdx = new Set()
  for (const clause of clauses) {
    let m = /\b([a-zA-Z_]\w*)\s*(===?|!==?|>=|<=|>|<)\s*(-?\d+)\b/.exec(clause)
    if (m && paramIndex.has(m[1])) {
      const idx = paramIndex.get(m[1])
      seenIdx.add(idx)
      constraints.push({ idx, op: m[2], value: Number(m[3]), kind: 'int' })
      continue
    }
    m = /(?<![\w.])(-?\d+)\s*(===?|!==?|>=|<=|>|<)\s*([a-zA-Z_]\w*)\b/.exec(clause)
    if (m && paramIndex.has(m[3])) {
      const idx = paramIndex.get(m[3])
      const op = { '>': '<', '<': '>', '>=': '<=', '<=': '>=' }[m[2]] || m[2]
      seenIdx.add(idx)
      constraints.push({ idx, op, value: Number(m[1]), kind: 'int' })
      continue
    }
    m = /\b([a-zA-Z_]\w*)\s*(===?|!==?)\s*(true|false|True|False)\b/.exec(clause)
    if (m && paramIndex.has(m[1])) {
      const idx = paramIndex.get(m[1])
      const val = m[3].toLowerCase() === 'true'
      seenIdx.add(idx)
      constraints.push({ idx, op: '===', value: m[2].startsWith('!') ? !val : val, kind: 'bool' })
      continue
    }
    m = /(?:!|\bnot\s+)\s*([a-zA-Z_]\w*)\b/.exec(clause)
    if (m && paramIndex.has(m[1])) {
      const idx = paramIndex.get(m[1])
      seenIdx.add(idx)
      constraints.push({ idx, op: '===', value: false, kind: 'bool' })
      continue
    }
    m = /(?:^|\b(?:if|elif)\s+|(?<![\w$])\()\s*([a-zA-Z_]\w*)\s*(?:$|\)|:)/.exec(clause)
    if (m && paramIndex.has(m[1])) {
      const idx = paramIndex.get(m[1])
      seenIdx.add(idx)
      constraints.push({ idx, op: '===', value: true, kind: 'bool' })
    }
  }
  return seenIdx.size >= 2 ? constraints : null
}

function satisfiesConstraint(val, c) {
  if (c.kind === 'bool') return val === c.value
  if (!Number.isSafeInteger(val)) return false
  switch (c.op) {
    case '===': case '==': return val === c.value
    case '!==': case '!=': return val !== c.value
    case '>=': return val >= c.value
    case '<=': return val <= c.value
    case '>': return val > c.value
    case '<': return val < c.value
    default: return false
  }
}

export function extractBoundaryObligations(lines, paramNames, py, opts = {}) {
  if (!Array.isArray(lines) || !paramNames.length) return []
  const paramIndex = new Map(paramNames.map((n, i) => [n, i]))
  const obligations = []
  const seen = new Set()
  const add = (ob) => {
    if (obligations.length >= MAX_OBLIGATIONS || seen.has(ob.key)) return
    seen.add(ob.key)
    obligations.push(ob)
  }

  const maskedAll = (opts.fullLines || lines).map(l => maskNonCode(l, py)).join('\n')
  const findClampIdx = (text) => {
    for (const cm of text.matchAll(/\b(?:Math\.)?min\s*\(/g)) {
      const inner = balancedCallArg(text, cm.index + cm[0].length - 1)
      if (!inner) continue
      const parts = splitTopArgs(inner)
      for (const part of parts) {
        if (paramIndex.has(part)) return paramIndex.get(part)
      }
    }
    return undefined
  }
  const methodClampIdx = findClampIdx(maskedAll)

  const scanSignAndMax = (rawLines, isRemoved = false) => {
    const state = { inBlockComment: false }
    for (let li = 0; li < rawLines.length; li++) {
      const line = maskNonCode(rawLines[li], py, state)
      if (!line.trim()) continue

      // param < 0 / <= 0 / 0 > param / 0 >= param
      for (const m of line.matchAll(/\b([a-zA-Z_]\w*)\s*(<=|<)\s*0\b|\b0\s*(>=|>)\s*([a-zA-Z_]\w*)\b/g)) {
        const name = m[1] || m[4]
        const idx = paramIndex.get(name)
        if (idx === undefined) continue
        const needZero = m[2] === '<=' || m[3] === '>='
        add({
          key: `sign:${idx}:${needZero ? 'le0' : 'lt0'}`,
          kind: 'sign-guard',
          idx,
          needZero,
          param: name,
          detail: `${name} 负数边界（如 ${name} < 0${needZero ? ` 及 ${name} = 0` : ''}）`,
          suggested: needZero ? [{ [idx]: -1 }, { [idx]: 0 }] : [{ [idx]: -1 }],
        })
      }

      // Math.max(0, expr) / max(0, expr) / max(expr, 0)
      for (const m of line.matchAll(/\b(?:Math\.)?max\s*\(/g)) {
        const inner = balancedCallArg(line, m.index + m[0].length - 1)
        if (!inner) continue
        const zeroLeft = /^\s*0\s*,([\s\S]+)$/.exec(inner)
        const zeroRight = /^([\s\S]+),\s*0\s*$/.exec(inner)
        const expr = (zeroLeft?.[1] || zeroRight?.[1] || '').trim()
        if (!expr) continue
        const diffMatch = /\b([a-zA-Z_]\w*)\s*-\s*([a-zA-Z_]\w*)\b/.exec(expr)
        if (diffMatch && paramIndex.has(diffMatch[1]) && paramIndex.has(diffMatch[2])) {
          const i = paramIndex.get(diffMatch[1]), j = paramIndex.get(diffMatch[2])
          if (i !== j) {
            add({
              key: `sign-diff:${i}:${j}`,
              kind: 'sign-guard',
              diffPair: [i, j],
              detail: `${isRemoved ? '已移除的 ' : ''}${diffMatch[1]} - ${diffMatch[2]} 归零下限边界（${diffMatch[1]} < ${diffMatch[2]} 与相等）`,
              suggested: [{ [i]: 5, [j]: 10 }, { [i]: 10, [j]: 10 }],
            })
            continue
          }
        }
        const exprParams = [...new Set([...expr.matchAll(/\b([a-zA-Z_]\w*)\b/g)]
          .map(t => paramIndex.get(t[1])).filter(i => i !== undefined))]
        if (exprParams.length === 1) {
          const idx = exprParams[0], pName = paramNames[idx]
          add({
            key: `sign:${idx}:lt0`,
            kind: 'sign-guard',
            idx,
            needZero: false,
            param: pName,
            detail: `${isRemoved ? '已移除的 ' : ''}${pName} 负数下限边界（${pName} < 0）`,
            suggested: [{ [idx]: -1 }],
          })
        } else if (exprParams.length > 1) {
          const first = exprParams[0], firstName = paramNames[first]
          add({
            key: `sign-any:${exprParams.join(',')}`,
            kind: 'sign-guard',
            anyIndices: exprParams,
            detail: `${isRemoved ? '已移除的 ' : ''}负数归零下限边界（${exprParams.map(i => paramNames[i]).join('/')} < 0）`,
            suggested: [{ [first]: -1 }],
          })
        }
      }
    }
  }

  scanSignAndMax(lines, false)
  if (opts.removedLines?.length) scanSignAndMax(opts.removedLines, true)

  const contextLines = opts.contextLines || lines
  const lineIndexOffset = opts.contextMap || null
  const state = { inBlockComment: false }
  for (let li = 0; li < lines.length; li++) {
    const line = maskNonCode(lines[li], py, state)
    if (!line.trim()) continue

    // joint-guard
    const joint = parseJointClauses(line, paramIndex)
    if (joint) {
      const overrides = {}
      for (const c of joint) {
        if (c.kind === 'bool') overrides[c.idx] = c.value
        else if (c.op === '>') overrides[c.idx] = c.value + 1
        else if (c.op === '<' || c.op === '!==' || c.op === '!=') overrides[c.idx] = c.value - 1
        else overrides[c.idx] = c.value
      }
      const desc = joint.map(c => `${paramNames[c.idx]} ${c.op} ${c.value}`).join(' && ')
      add({
        key: `joint:${joint.map(c => `${c.idx}:${c.op}:${c.value}`).sort().join(',')}`,
        kind: 'joint-guard',
        constraints: joint,
        detail: `组合条件边界（${desc}）`,
        suggested: [overrides],
      })
    }

    // threshold (non-zero constant)
    const ctxIdx = lineIndexOffset ? lineIndexOffset[li] : li
    const branchGuard = ctxIdx >= 0 ? enclosingGuard(contextLines, ctxIdx, paramIndex, py) : null
    const addThreshold = (name, value, matchIdx) => {
      const idx = paramIndex.get(name)
      if (idx === undefined || !Number.isSafeInteger(value) || value === 0) return
      const guard = ternaryGuard(line, matchIdx, paramIndex) || branchGuard
      const guardKey = guard ? `@${guard.idx}=${guard.value}` : ''
      const guardLabel = guard ? `（${guard.name}=${guard.value} 时）` : ''
      add({
        key: `threshold:${idx}:${value}${guardKey}`,
        kind: 'threshold',
        idx,
        value,
        guard,
        detail: `${name} 临界值 ${value}${guardLabel}`,
        suggested: [value - 1, value, value + 1].map(v => ({
          [idx]: v,
          ...(guard ? { [guard.idx]: guard.value } : {}),
        })),
      })
    }
    for (const m of line.matchAll(/\b([a-zA-Z_]\w*)\s*(?:===?|!==?|>=|<=|>|<)\s*(-?\d+)\b/g)) {
      addThreshold(m[1], Number(m[2]), m.index)
    }
    for (const m of line.matchAll(/(?<![\w.])(-?\d+)\s*(?:===?|!==?|>=|<=|>|<)\s*([a-zA-Z_]\w*)\b/g)) {
      addThreshold(m[2], Number(m[1]), m.index)
    }

    // param-relation
    for (const m of line.matchAll(/\b([a-zA-Z_]\w*)\s*(===?|!==?|>=|<=|>|<|-)\s*([a-zA-Z_]\w*)\b/g)) {
      const i = paramIndex.get(m[1]), j = paramIndex.get(m[3])
      if (i === undefined || j === undefined || i === j) continue
      const op = m[2]
      const side = opts.isDiff && (op === '<' || op === '<=') ? 'lt' : opts.isDiff && (op === '>' || op === '>=') ? 'gt' : null
      add({
        key: `rel:${Math.min(i, j)}:${Math.max(i, j)}:${side || 'eq'}`,
        kind: 'param-relation',
        pair: [i, j],
        side,
        detail: `参数关系 ${m[1]} ${op} ${m[3]}（相等及临界两侧）`,
        suggested: side === 'lt' ? [{ [i]: 5, [j]: 5 }, { [i]: 4, [j]: 5 }]
          : side === 'gt' ? [{ [i]: 5, [j]: 5 }, { [i]: 6, [j]: 5 }]
          : [{ [i]: 5, [j]: 5 }, { [i]: 4, [j]: 5 }, { [i]: 6, [j]: 5 }],
      })
    }

    // rounding: Math.floor/ceil/round or // / %
    const extractRoundingFromExpr = (expr, clampIdx) => {
      for (const p of expr.matchAll(/\b([a-zA-Z_]\w*)\b/g)) {
        const idx = paramIndex.get(p[1])
        if (idx === undefined) continue
        let num = 1, denom = 1
        const dec = /\b0\.(\d+)\b/.exec(expr)
        const div = /(?:\/\/|\/|%)\s*(\d+)\b/.exec(expr)
        const mul = /\*\s*(\d+)\b|\b(\d+)\s*\*/.exec(expr)
        if (dec) {
          const rawNum = Number(dec[1])
          const rawDen = 10 ** dec[1].length
          const g = gcd(rawNum, rawDen)
          num = rawNum / g
          denom = rawDen / g
        } else if (div) {
          const d = Number(div[1])
          if (!Number.isSafeInteger(d) || d <= 1) continue
          const k = mul ? Number(mul[1] || mul[2]) : 1
          const g = gcd(k, d)
          num = k / g
          denom = d / g
        }
        if (denom <= 1) continue
        let pick = 1
        while (pick <= denom + 2 && (pick * num) % denom === 0) pick++
        const clampVal = clampIdx !== undefined ? Math.ceil((pick * num) / denom) + 3 : undefined
        add({
          key: `round:${idx}:${num}/${denom}`,
          kind: 'rounding',
          idx,
          num,
          denom,
          clampIdx,
          detail: `${p[1]} 整除/取整非整除边界（${num}/${denom}）`,
          suggested: [{ [idx]: pick, ...(clampIdx !== undefined ? { [clampIdx]: clampVal } : {}) }],
        })
      }
    }

    for (const m of line.matchAll(/\b(?:Math\.(?:floor|ceil|round)|math\.(?:floor|ceil)|round)\s*\(/g)) {
      const inner = balancedCallArg(line, m.index + m[0].length - 1)
      if (!inner) continue
      const clampIdx = findClampIdx(line) ?? methodClampIdx
      extractRoundingFromExpr(inner, clampIdx)
    }
    if (!/\b(?:Math\.(?:floor|ceil|round)|math\.(?:floor|ceil)|round)\s*\(/.test(line)) {
      for (const m of line.matchAll(/\b([a-zA-Z_]\w*)\s*(?:\*\s*(\d+)\s*)?(?:\/\/|\/|%)\s*(\d+)\b/g)) {
        const idx = paramIndex.get(m[1])
        if (idx === undefined) continue
        const d = Number(m[3]), k = m[2] ? Number(m[2]) : 1
        if (!Number.isSafeInteger(d) || d <= 1) continue
        const g = gcd(k, d)
        const num = k / g, denom = d / g
        if (denom <= 1) continue
        let pick = 1
        while (pick <= denom + 2 && (pick * num) % denom === 0) pick++
        const clampVal = methodClampIdx !== undefined ? Math.ceil((pick * num) / denom) + 3 : undefined
        add({
          key: `round:${idx}:${num}/${denom}`,
          kind: 'rounding',
          idx,
          num,
          denom,
          clampIdx: methodClampIdx,
          detail: `${m[1]} 整除/取余非整除边界（${num}/${denom}）`,
          suggested: [{ [idx]: pick, ...(methodClampIdx !== undefined ? { [methodClampIdx]: clampVal } : {}) }],
        })
      }
    }
  }
  return obligations
}

function parseLiteralToken(raw, bindings) {
  const s = raw.trim()
  if (!s) return { ok: false }
  if (bindings?.has(s)) return { ok: true, value: bindings.get(s) }
  if (/^-?\d+$/.test(s)) {
    const n = Number(s)
    return Number.isSafeInteger(n) ? { ok: true, value: n } : { ok: false }
  }
  if (/^-?\d+\.\d+$/.test(s)) return { ok: true, value: Number(s) }
  if (s === 'true' || s === 'True') return { ok: true, value: true }
  if (s === 'false' || s === 'False') return { ok: true, value: false }
  if (s === 'null' || s === 'None') return { ok: true, value: null }
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    if (!s.slice(1, -1).includes(s[0])) return { ok: true, value: s.slice(1, -1) }
  }
  return { ok: false }
}

function splitTopArgs(argStr) {
  const args = []
  let depth = 0, quote = null, start = 0
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i]
    if (quote) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (ch === ',' && depth === 0) {
      args.push(argStr.slice(start, i).trim())
      start = i + 1
    }
  }
  const tail = argStr.slice(start).trim()
  if (tail) args.push(tail)
  return args
}

function parseTupleRows(listStr) {
  const cleaned = listStr
    .replace(/\bTrue\b/g, 'true')
    .replace(/\bFalse\b/g, 'false')
    .replace(/\bNone\b/g, 'null')
    .replace(/\(/g, '[')
    .replace(/\)/g, ']')
    .replace(/'([^'\\]*)'/g, (_, inner) => JSON.stringify(inner))
    .replace(/,\s*([\]}])/g, '$1')
  try {
    const parsed = JSON.parse(cleaned)
    if (Array.isArray(parsed)) return parsed.map(r => Array.isArray(r) ? r : [r])
  } catch {}
  return []
}

function fileCalleeNames(text, methodName, py) {
  const names = new Set([methodName])
  const pattern = py
    ? /^\s*(?:from\s+[\w.]+\s+import\s+([^\n#]+)|import\s+([^\n#]+))/gm
    : /^\s*import\s+([^;\n]+)|(?:const|let|var)\s+\{([^}]+)\}\s*=\s*require\s*\(/gm
  for (const m of text.matchAll(pattern)) {
    const clause = m[1] || m[2] || ''
    const escaped = methodName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const aliasRe = new RegExp(`\\b${escaped}\\s+as\\s+([a-zA-Z_]\\w*)\\b|\\b${escaped}\\s*:\\s*([a-zA-Z_]\\w*)\\b`)
    const am = aliasRe.exec(clause)
    if (am) names.add(am[1] || am[2])
  }
  return names
}

export function extractObservedTestInputs(root, assets, entry, passedTests, task) {
  const tuples = []
  const intervals = []
  let directCalls = 0
  let opaqueCalls = 0

  for (const anchor of task?.anchors || []) {
    if (anchor.method === entry.id && passedTests.has(anchor.test)) {
      for (const s of anchor.samples || []) {
        if (Array.isArray(s.args)) { tuples.push(s.args); directCalls++ }
      }
    }
  }

  const hasPassedMatch = (passedSet, baseName) => {
    if (passedSet.has(baseName)) return true
    const prefix = baseName + '['
    for (const p of passedSet) {
      if (typeof p === 'string' && p.startsWith(prefix)) return true
    }
    return false
  }
  const extractBalancedBracket = (src, openIdx) => {
    let depth = 0, quote = ''
    for (let k = openIdx; k < src.length; k++) {
      const ch = src[k]
      if (quote) {
        if (ch === '\\') { k++; continue }
        if (ch === quote) quote = ''
        continue
      }
      if (ch === "'" || ch === '"') { quote = ch; continue }
      if (ch === '[') depth++
      else if (ch === ']') {
        depth--
        if (depth === 0) return src.slice(openIdx, k + 1)
      }
    }
    return null
  }
  for (const t of assets?.tests || []) {
    if (!t.names.some(n => hasPassedMatch(passedTests, n))) continue
    let text
    try { text = fs.readFileSync(localFile(root, t.file), 'utf8').replaceAll('\r\n', '\n') }
    catch { continue }
    const py = t.file.endsWith('.py')
    const callees = fileCalleeNames(text, entry.name, py)
    const headerRe = py ? /^[ \t]*(?:async\s+)?def\s+(test_\w+)\s*\(/gm
      : /\b(?:test|it)\s*\(\s*(['"])(.*?)\1/g
    const headers = [...text.matchAll(headerRe)]
    for (const [i, h] of headers.entries()) {
      const name = py ? t.file + '::' + h[1] : h[2]
      if (!hasPassedMatch(passedTests, name)) continue
      let decoratorPrefix = ''
      if (py) {
        const before = text.slice(Math.max(0, h.index - 600), h.index)
        const decMatch = /(@pytest\.mark\.parametrize[\s\S]*)$/.exec(before)
        if (decMatch) decoratorPrefix = decMatch[1]
      }
      const block = text.slice(h.index + h[0].length, headers[i + 1]?.index)
      if (![...callees].some(c => block.includes(c))) continue

      // 1. JSON matrices / single json-parsed args
      const matrixRe = py ? /(?:subject\(\*|for args, expected in )json\.loads\(("(?:\\.|[^"\\])*")\)/g
        : /(?:subject\(\.\.\.|for \(const \[args, expected\] of )JSON\.parse\(("(?:\\.|[^"\\])*")\)/g
      let hasGeneratedTemplate = false
      for (const mm of block.matchAll(matrixRe)) {
        hasGeneratedTemplate = true
        try {
          const values = JSON.parse(JSON.parse(mm[1]))
          if (!Array.isArray(values)) continue
          const rows = mm[0].startsWith('for ') ? values.map(pair => pair?.[0]) : [values]
          for (const row of rows) {
            if (Array.isArray(row)) { tuples.push(row); directCalls++ }
          }
        } catch {}
      }

      // 2. Exhaustive range loops (template)
      const rangeLoopRe = py
        ? /for\s+([a-zA-Z_]\w*)\s+in\s+range\s*\(\s*(-?\d+)\s*,\s*(-?\d+)(?:\s*\+\s*1)?\s*\)\s*:/g
        : /for\s*\(\s*(?:let|var)\s+([a-zA-Z_]\w*)\s*=\s*(-?\d+)\s*;\s*\1\s*<=\s*(-?\d+)\s*;\s*\1\+\+\s*\)/g
      for (const rm of block.matchAll(rangeLoopRe)) {
        const loopVar = rm[1], lo = Number(rm[2]), hiRaw = Number(rm[3])
        const hi = py && !rm[0].includes('+ 1') ? hiRaw - 1 : hiRaw
        if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || hi < lo) continue
        const argsJsonRe = py ? /args\s*=\s*json\.loads\(("(?:\\.|[^"\\])*")\)/ : /const args\s*=\s*JSON\.parse\(("(?:\\.|[^"\\])*")\)/
        const am = argsJsonRe.exec(block)
        if (am) {
          try {
            const fixedArgs = JSON.parse(JSON.parse(am[1]))
            const idxMatch = new RegExp(`args\\[(\\d+)\\]\\s*=\\s*${loopVar}\\b`).exec(block)
            if (Array.isArray(fixedArgs) && idxMatch) {
              hasGeneratedTemplate = true
              intervals.push({ index: Number(idxMatch[1]), lo, hi, fixedArgs })
              directCalls++
            }
          } catch {}
        }
      }

      // 3. Local scalar bindings (skip variables assigned multiple times)
      const bindings = new Map(), seenVars = new Set()
      const bindRe = py
        ? /^\s*([a-zA-Z_]\w*)\s*=\s*(-?\d+(?:\.\d+)?|True|False|None|'[^'\n]*'|"[^"\n]*")\s*(?:#.*)?$/gm
        : /\b(?:const|let|var)\s+([a-zA-Z_]\w*)\s*=\s*(-?\d+(?:\.\d+)?|true|false|null|'[^'\n]*'|"[^"\n]*")/g
      for (const bm of block.matchAll(bindRe)) {
        const varName = bm[1]
        if (seenVars.has(varName)) { bindings.delete(varName); continue }
        seenVars.add(varName)
        const parsed = parseLiteralToken(bm[2])
        if (parsed.ok) bindings.set(varName, parsed.value)
      }

      // 4. Table loops & @pytest.mark.parametrize
      const tableBindings = []
      if (decoratorPrefix) {
        const pm = /@pytest\.mark\.parametrize\s*\(\s*(['"])([^'"]+)\1\s*,\s*(\[[\s\S]*\])\s*\)/.exec(decoratorPrefix)
        if (pm) {
          const cols = pm[2].split(',').map(s => s.trim()).filter(Boolean)
          const rows = parseTupleRows(pm[3])
          if (cols.length && rows.length) tableBindings.push({ cols, rows })
        }
      }
      const jsLoopRe = /for\s*\(\s*(?:const|let|var)\s+\[([^\]]+)\]\s+of\s+\[/g
      for (const lm of block.matchAll(jsLoopRe)) {
        const cols = lm[1].split(',').map(s => s.trim()).filter(Boolean)
        const arrLiteral = extractBalancedBracket(block, lm.index + lm[0].length - 1)
        const rows = arrLiteral ? parseTupleRows(arrLiteral) : []
        if (cols.length && rows.length) tableBindings.push({ cols, rows })
      }
      const pyLoopRe = /for\s+([a-zA-Z_]\w*(?:\s*,\s*[a-zA-Z_]\w*)*)\s+in\s+\[/g
      for (const lm of block.matchAll(pyLoopRe)) {
        const cols = lm[1].split(',').map(s => s.trim()).filter(Boolean)
        const arrLiteral = extractBalancedBracket(block, lm.index + lm[0].length - 1)
        const rows = arrLiteral ? parseTupleRows(arrLiteral) : []
        if (cols.length && rows.length) tableBindings.push({ cols, rows })
      }

      // 5. Direct calls to any alias of entry.name
      const calleeAlts = [...callees].map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
      const callRe = new RegExp(`(?:^|[^\\w.])(?:[a-zA-Z_]\\w*\\.)?(${calleeAlts})\\s*\\(`, 'gm')
      for (const cm of block.matchAll(callRe)) {
        const openIdx = cm.index + cm[0].length - 1
        const inner = balancedCallArg(block, openIdx)
        if (inner === null) continue
        if (hasGeneratedTemplate && (/^\s*(?:\.\.\.|\*)?(?:args|row)\s*$/.test(inner) ||
          /^\s*(?:\.\.\.|\*)?(?:JSON\.parse|json\.loads)\s*\(/.test(inner))) continue
        const rawArgs = inner.trim() ? splitTopArgs(inner) : []
        const resolved = rawArgs.map(a => parseLiteralToken(a, bindings))
        if (resolved.every(r => r.ok)) {
          tuples.push(resolved.map(r => r.value))
          directCalls++
          continue
        }
        const matchedTable = tableBindings.find(tb => rawArgs.every((a, k) =>
          parseLiteralToken(a, bindings).ok || tb.cols.includes(a.trim())))
        if (matchedTable) {
          for (const row of matchedTable.rows) {
            const rowMap = new Map(bindings)
            matchedTable.cols.forEach((col, ci) => { if (ci < row.length) rowMap.set(col, row[ci]) })
            const rowArgs = rawArgs.map(a => parseLiteralToken(a, rowMap))
            if (rowArgs.every(r => r.ok)) {
              tuples.push(rowArgs.map(r => r.value))
              directCalls++
            }
          }
        } else {
          opaqueCalls++
        }
      }
    }
  }

  return { tuples, intervals, directCalls, opaqueCalls }
}

function coversTuple(ob, args) {
  if (!Array.isArray(args)) return false
  switch (ob.kind) {
    case 'sign-guard': {
      if (ob.diffPair) {
        const [i, j] = ob.diffPair
        return Number.isSafeInteger(args[i]) && Number.isSafeInteger(args[j]) &&
          (ob.phase === 'eq' ? args[i] === args[j] : args[i] < args[j])
      }
      if (ob.anyIndices) {
        return ob.anyIndices.some(i => Number.isSafeInteger(args[i]) && args[i] < 0)
      }
      const v = args[ob.idx]
      return Number.isSafeInteger(v) && (ob.phase === 'zero' ? v === 0 : v < 0)
    }
    case 'joint-guard':
      return ob.constraints.every(c => satisfiesConstraint(args[c.idx], c))
    case 'threshold':
      return args[ob.idx] === ob.value && (!ob.guard || args[ob.guard.idx] === ob.guard.value)
    case 'param-relation': {
      const [i, j] = ob.pair
      if (!Number.isSafeInteger(args[i]) || !Number.isSafeInteger(args[j])) return false
      if (ob.phase === 'lt') return args[i] < args[j]
      if (ob.phase === 'gt') return args[i] > args[j]
      return args[i] === args[j]
    }
    case 'rounding':
      return Number.isSafeInteger(args[ob.idx]) && (args[ob.idx] * ob.num) % ob.denom !== 0 &&
        (ob.clampIdx === undefined || (Number.isSafeInteger(args[ob.clampIdx]) && args[ob.clampIdx] > 0))
    default:
      return false
  }
}

function coversInterval(ob, iv) {
  if (ob.kind === 'sign-guard' && !ob.diffPair && !ob.anyIndices && iv.index === ob.idx) {
    return ob.phase === 'zero' ? iv.lo <= 0 && 0 <= iv.hi : iv.lo < 0
  }
  if (ob.kind === 'sign-guard' && ob.anyIndices?.includes(iv.index)) {
    return iv.lo < 0
  }
  if (ob.kind === 'threshold' && iv.index === ob.idx) {
    const guardOk = !ob.guard || iv.fixedArgs[ob.guard.idx] === ob.guard.value
    return guardOk && iv.lo <= ob.value && ob.value <= iv.hi
  }
  if (ob.kind === 'rounding' && iv.index === ob.idx) {
    const clampOk = ob.clampIdx === undefined || (Number.isSafeInteger(iv.fixedArgs[ob.clampIdx]) && iv.fixedArgs[ob.clampIdx] > 0)
    if (!clampOk) return false
    for (let x = iv.lo; x <= Math.min(iv.hi, iv.lo + ob.denom + 2); x++) {
      if ((x * ob.num) % ob.denom !== 0) return true
    }
  }
  return false
}

function isObligationCovered(ob, observed) {
  const checkSingle = (sub) => observed.tuples.some(args => coversTuple(sub, args)) ||
    observed.intervals.some(iv => coversInterval(sub, iv))
  if (ob.kind === 'sign-guard' && ob.diffPair) {
    return checkSingle({ ...ob, phase: 'lt' }) && checkSingle({ ...ob, phase: 'eq' })
  }
  if (ob.kind === 'sign-guard' && ob.needZero) {
    return checkSingle({ ...ob, phase: 'lt' }) && checkSingle({ ...ob, phase: 'zero' })
  }
  if (ob.kind === 'param-relation' && ob.side) {
    return checkSingle({ ...ob, phase: 'eq' }) && checkSingle({ ...ob, phase: ob.side })
  }
  return checkSingle(ob)
}

function forwardedCalleeObligations(root, callerMethod, assets, py) {
  const callerParams = parseParamNames(callerMethod.inputs)
  if (!callerParams.length) return []
  const callerIndex = new Map(callerParams.map((n, i) => [n, i]))
  const obligations = []
  const maskedBody = callerMethod.lines.map(l => maskNonCode(l, py)).join('\n')
  const methodsByName = new Map()
  for (const m of assets.methods) {
    if (!methodsByName.has(m.name)) methodsByName.set(m.name, [])
    methodsByName.get(m.name).push(m)
  }
  for (const cm of maskedBody.matchAll(/\b([a-zA-Z_]\w*)\s*\(/g)) {
    const calleeName = cm[1]
    if (calleeName === callerMethod.name) continue
    const candidates = methodsByName.get(calleeName)
    if (!candidates || candidates.length !== 1) continue
    const calleeEntry = candidates[0]
    const argStr = balancedCallArg(maskedBody, cm.index + cm[0].length - 1)
    if (!argStr) continue
    const passedNames = splitTopArgs(argStr)
    const calleeParams = parseParamNames(calleeEntry.inputs)
    if (!calleeParams.length || passedNames.length !== calleeParams.length) continue
    const mapIdx = new Map()
    passedNames.forEach((argName, ci) => {
      if (callerIndex.has(argName)) mapIdx.set(ci, callerIndex.get(argName))
    })
    if (!mapIdx.size) continue
    let calleeText
    try { calleeText = fs.readFileSync(localFile(root, calleeEntry.file), 'utf8') }
    catch { continue }
    const calleeBody = extractMethodBodies(calleeText, calleeEntry.file.endsWith('.py'))
      .find(b => b.line === calleeEntry.definition?.line && b.name === calleeEntry.name)
    if (!calleeBody) continue
    for (const ob of extractBoundaryObligations(calleeBody.lines, calleeParams, calleeEntry.file.endsWith('.py'))) {
      if (ob.kind === 'param-relation' && mapIdx.has(ob.pair[0]) && mapIdx.has(ob.pair[1])) {
        const i = mapIdx.get(ob.pair[0]), j = mapIdx.get(ob.pair[1])
        obligations.push({
          ...ob,
          key: `fwd:${calleeEntry.name}:${i}:${j}`,
          pair: [i, j],
          detail: `经 ${calleeEntry.name} 传递的参数关系（${callerParams[i]} 与 ${callerParams[j]} 相等及临界两侧）`,
          suggested: [{ [i]: 5, [j]: 5 }, { [i]: 4, [j]: 5 }, { [i]: 6, [j]: 5 }],
        })
      } else if ((ob.kind === 'sign-guard' || ob.kind === 'threshold') && ob.idx !== undefined && mapIdx.has(ob.idx)) {
        const i = mapIdx.get(ob.idx)
        const guard = ob.guard && mapIdx.has(ob.guard.idx)
          ? { idx: mapIdx.get(ob.guard.idx), name: callerParams[mapIdx.get(ob.guard.idx)], value: ob.guard.value }
          : undefined
        if (ob.guard && !guard) continue
        obligations.push({
          ...ob,
          key: `fwd:${calleeEntry.name}:${ob.kind}:${i}:${ob.value ?? ''}`,
          idx: i,
          guard,
          suggested: ob.suggested.map(ov => {
            const mapped = {}
            for (const [k, v] of Object.entries(ov)) {
              if (mapIdx.has(Number(k))) mapped[mapIdx.get(Number(k))] = v
            }
            return mapped
          }),
        })
      }
    }
  }
  return obligations
}

export function analyzeBoundaryGaps(root, task, assets, passedTests) {
  const gaps = []
  const declaredIds = new Set((task.methods || []).map(m => m.id))
  const targetFiles = [...new Set([...(task.files || []), ...(task.methods || []).map(m => m.file)])]
    .filter(f => /\.(?:[cm]?js|py)$/.test(f))

  for (const file of targetFiles) {
    let currentText
    try { currentText = fs.readFileSync(localFile(root, file), 'utf8') }
    catch { continue }
    const py = file.endsWith('.py')
    const currentMethods = extractMethodBodies(currentText, py)
    if (!currentMethods.length) continue

    let baselineText = null
    try {
      baselineText = git(root, '--no-replace-objects', 'show', task.commit + ':./' + file.replaceAll('\\', '/'))
    } catch {
      baselineText = null
    }
    const baselineMethods = baselineText !== null ? extractMethodBodies(baselineText, py) : []
    const baselineByName = new Map()
    for (const bm of baselineMethods) {
      if (!baselineByName.has(bm.name)) baselineByName.set(bm.name, [])
      baselineByName.get(bm.name).push(bm)
    }

    for (const cm of currentMethods) {
      const id = file + '#' + cm.name
      const entry = assets.methods.find(m => m.id === id && m.definition?.line === cm.line) ||
        assets.methods.find(m => m.id === id)
      if (!entry) continue
      const paramNames = parseParamNames(cm.inputs)
      if (!paramNames.length) continue

      const baseMatches = baselineByName.get(cm.name) || []
      const baselineMethod = baseMatches.length === 1 ? baseMatches[0] : baseMatches.find(b => b.inputs === cm.inputs) || baseMatches[0]
      const existedAtCommit = Boolean(baselineText !== null && baselineMethod)
      if (existedAtCommit && baselineMethod.normalizedCode === cm.normalizedCode) continue

      const changeType = existedAtCommit ? 'existing-modified' : 'new-method'
      if (!existedAtCommit && !declaredIds.has(id) && !task.files.includes(file)) continue

      const undeclared = changeType === 'existing-modified' && task.methods.length > 0 && !declaredIds.has(id)
      let obligations
      let diffText = ''
      if (existedAtCommit) {
        const diff = lcsDiff(baselineMethod.lines, cm.lines)
        diffText = diff.diffText
        const addedLines = diff.addedIdx.map(idx => cm.lines[idx])
        obligations = extractBoundaryObligations(addedLines, paramNames, py, {
          isDiff: true,
          removedLines: diff.removedLines,
          fullLines: cm.lines,
          contextLines: cm.lines,
          contextMap: diff.addedIdx,
        })
      } else {
        obligations = extractBoundaryObligations(cm.lines, paramNames, py, { fullLines: cm.lines })
        const seenKeys = new Set(obligations.map(o => o.key))
        for (const fob of forwardedCalleeObligations(root, cm, assets, py)) {
          if (obligations.length >= MAX_OBLIGATIONS) break
          if (!seenKeys.has(fob.key)) {
            seenKeys.add(fob.key)
            obligations.push(fob)
          }
        }
      }

      const observed = extractObservedTestInputs(root, assets, entry, passedTests, task)
      const uncovered = obligations.filter(ob => !isObligationCovered(ob, observed))
      const opaque = observed.opaqueCalls > 0

      for (const ob of uncovered) {
        const severity = opaque ? 'advisory'
          : changeType === 'existing-modified'
            ? (undeclared || ob.kind === 'sign-guard' || ob.kind === 'joint-guard' ? 'blocking' : 'advisory')
            : 'advisory'
        const suggestedInputs = (ob.suggested || []).slice(0, 3).map(ov => buildTuple(paramNames, ov, observed.tuples))
        gaps.push({
          method: id,
          file,
          kind: ob.kind,
          severity,
          changeType,
          undeclared,
          detail: ob.detail,
          suggestedInputs,
        })
      }

      if (changeType === 'existing-modified' && undeclared && !uncovered.length && observed.directCalls === 0) {
        const risk = classifyDiffText(diffText, file)
        if (risk.hasBranch || risk.hasArithmetic) {
          gaps.push({
            method: id,
            file,
            kind: 'untested-existing-change',
            severity: opaque ? 'advisory' : 'blocking',
            changeType,
            undeclared: true,
            detail: `未声明的已有方法 ${cm.name} 发生分支或算术改动且缺少直接测试调用`,
            suggestedInputs: [],
          })
        }
      }
    }
  }

  gaps.sort((a, b) => Number(b.severity === 'blocking') - Number(a.severity === 'blocking'))
  const capped = gaps.slice(0, MAX_GAPS)
  return {
    gaps: capped,
    blocking: capped.filter(g => g.severity === 'blocking'),
    advisory: capped.filter(g => g.severity === 'advisory'),
  }
}
