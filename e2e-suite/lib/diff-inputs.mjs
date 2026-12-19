import fs from 'node:fs'
import { maskNonCode } from './behavior-probe.mjs'
import { git, localFile } from './task-assets.mjs'

const MONEY_OR_STOCK = /金额|折扣|计费|计价|运费|积分|配额|库存|支付|入账|price|charge|quota|stock|pay|ledger|discount/i

export function parseParamNames(inputs) {
  if (typeof inputs !== 'string' || !inputs.trim()) return []
  return inputs.split(',').map(part => {
    const clean = part.trim().replace(/^\.{3}/, '').replace(/[:=].*$/, '').trim()
    return /^[a-zA-Z_]\w*$/.test(clean) ? clean : ''
  }).filter(Boolean)
}

export function classifyDiffText(diffText, file = '', methodBehavior = '') {
  const isMoneyOrStock = MONEY_OR_STOCK.test((file || '') + ' ' + (methodBehavior || ''))
  if (!diffText || !diffText.trim()) {
    return { tier: 'none', hasBranch: false, hasArithmetic: false, hasPublicEntry: false, isMoneyOrStock }
  }
  const changed = []
  for (const raw of diffText.split(/\r?\n/)) {
    if ((raw.startsWith('+') && !raw.startsWith('+++')) || (raw.startsWith('-') && !raw.startsWith('---'))) {
      changed.push(raw.slice(1))
    }
  }
  if (!changed.length) {
    return { tier: 'none', hasBranch: false, hasArithmetic: false, hasPublicEntry: false, isMoneyOrStock }
  }
  const py = file.endsWith('.py')
  const state = { inBlockComment: false }
  const codeLines = changed.map(line => maskNonCode(line, py, state).trim()).filter(Boolean)
  if (!codeLines.length) {
    return { tier: 'docs-comments', hasBranch: false, hasArithmetic: false, hasPublicEntry: false, isMoneyOrStock }
  }
  const joined = codeLines.join('\n')
  const hasPublicEntry = /\bexport\b/.test(joined)
  const hasBranch = /\b(?:if|else|elif|switch|case)\b|\?|>=|<=|===|!==|==|!=|[<>]/.test(joined)
  const hasArithmetic = /Math\.(?:floor|ceil|round|min|max)\b|\/\/|[%/*+-]/.test(joined)
  const tier = hasPublicEntry ? 'public-entry'
    : hasBranch ? 'branch-change'
    : hasArithmetic ? 'arithmetic-change'
    : 'refactor'
  return { tier, hasBranch, hasArithmetic, hasPublicEntry, isMoneyOrStock }
}

function inDomain(domains, args) {
  if (!Array.isArray(args) || args.length !== domains.length) return false
  for (let i = 0; i < domains.length; i++) {
    const [lo, hi] = domains[i]
    const v = args[i]
    if (lo === false) {
      if (typeof v !== 'boolean') return false
    } else if (!Number.isSafeInteger(v) || v < lo || v > hi) {
      return false
    }
  }
  return true
}

function domainDefault(domain, which = 'mid') {
  const [lo, hi] = domain
  if (lo === false) return which === 'hi' ? true : false
  if (which === 'lo') return lo
  if (which === 'hi') return hi
  return lo + Math.floor((hi - lo) / 2)
}

function pushDimVal(map, idx, val, domain) {
  if (domain[0] === false) {
    if (typeof val === 'boolean') map.get(idx).add(val)
    return
  }
  if (Number.isSafeInteger(val) && val >= domain[0] && val <= domain[1]) {
    map.get(idx).add(val)
  }
}

export function extractDiffCandidates(lines, paramNames, domains, limit = 64, py = false) {
  if (!Array.isArray(lines) || !lines.length || !paramNames.length || paramNames.length !== domains.length) return []
  const arity = domains.length
  const paramIndex = new Map(paramNames.map((n, i) => [n, i]))
  const dimValues = new Map(Array.from({ length: arity }, (_, i) => [i, new Set()]))
  const jointTuples = []
  const divisors = new Set()
  const paramPairs = []
  const state = { inBlockComment: false }

  const addJoint = (constraints) => {
    // 精确命中的联合条件优先放在最前，紧随其后加入单步邻域。
    const base = domains.map((d, i) => constraints.has(i) ? constraints.get(i) : domainDefault(d, 'mid'))
    if (inDomain(domains, base)) jointTuples.push(base)
    for (const [idx, val] of constraints) {
      const [lo] = domains[idx]
      if (lo === false) {
        const flipped = base.slice()
        flipped[idx] = !val
        if (inDomain(domains, flipped)) jointTuples.push(flipped)
        continue
      }
      for (const delta of [-1, 1]) {
        const next = base.slice()
        next[idx] = val + delta
        if (inDomain(domains, next)) jointTuples.push(next)
      }
    }
  }

  for (const rawLine of lines) {
    const line = maskNonCode(rawLine, py, state)
    if (!line.trim()) continue

    // 1. 识别同一行内的联合条件（如 x === 93 && y === 159 或 x == 173 and y == 420）
    const clauses = line.split(/\s*(?:&&|\band\b)\s*/)
    if (clauses.length >= 2) {
      const constraints = new Map()
      for (const clause of clauses) {
        let m = /\b([a-zA-Z_]\w*)\s*(?:===?|!==?|>=|<=|>|<)\s*(-?\d+)\b/.exec(clause)
        if (m && paramIndex.has(m[1])) {
          const idx = paramIndex.get(m[1])
          if (domains[idx][0] !== false) constraints.set(idx, Number(m[2]))
          continue
        }
        m = /\b(-?\d+)\s*(?:===?|!==?|>=|<=|>|<)\s*([a-zA-Z_]\w*)\b/.exec(clause)
        if (m && paramIndex.has(m[2])) {
          const idx = paramIndex.get(m[2])
          if (domains[idx][0] !== false) constraints.set(idx, Number(m[1]))
          continue
        }
        m = /\b([a-zA-Z_]\w*)\s*(?:===?|!==?)\s*(true|false|True|False)\b/.exec(clause)
        if (m && paramIndex.has(m[1])) {
          const idx = paramIndex.get(m[1])
          if (domains[idx][0] === false) constraints.set(idx, m[2].toLowerCase() === 'true')
          continue
        }
        m = /(?:!|\bnot\s+)\s*([a-zA-Z_]\w*)\b/.exec(clause)
        if (m && paramIndex.has(m[1])) {
          const idx = paramIndex.get(m[1])
          if (domains[idx][0] === false) constraints.set(idx, false)
          continue
        }
        m = /(?:^|\b(?:if|elif)\s+|\()\s*([a-zA-Z_]\w*)\s*(?:$|\)|:)/.exec(clause)
        if (m && paramIndex.has(m[1])) {
          const idx = paramIndex.get(m[1])
          if (domains[idx][0] === false) constraints.set(idx, true)
        }
      }
      if (constraints.size >= 2) addJoint(constraints)
    }

    // 2. 单参数整数比较常量
    for (const m of line.matchAll(/\b([a-zA-Z_]\w*)\s*(?:===?|!==?|>=|<=|>|<)\s*(-?\d+)\b/g)) {
      const idx = paramIndex.get(m[1])
      if (idx === undefined) continue
      const c = Number(m[2])
      for (const v of [c - 1, c, c + 1]) pushDimVal(dimValues, idx, v, domains[idx])
    }
    for (const m of line.matchAll(/\b(-?\d+)\s*(?:===?|!==?|>=|<=|>|<)\s*([a-zA-Z_]\w*)\b/g)) {
      const idx = paramIndex.get(m[2])
      if (idx === undefined) continue
      const c = Number(m[1])
      for (const v of [c - 1, c, c + 1]) pushDimVal(dimValues, idx, v, domains[idx])
    }

    // 3. 布尔守卫
    for (const m of line.matchAll(/\b([a-zA-Z_]\w*)\s*(?:===?|!==?)\s*(true|false|True|False)\b|(?:!|\bnot\s+)\s*([a-zA-Z_]\w*)\b|\b(?:if|elif)\s*\(?\s*([a-zA-Z_]\w*)\s*\)?/g)) {
      const name = m[1] || m[3] || m[4]
      const idx = paramIndex.get(name)
      if (idx !== undefined && domains[idx][0] === false) {
        dimValues.get(idx).add(false)
        dimValues.get(idx).add(true)
      }
    }

    // 4. 整除 / 取余分母常量
    for (const m of line.matchAll(/(?:\/\/|\/|%)\s*(\d+)\b/g)) {
      const d = Number(m[1])
      if (Number.isSafeInteger(d) && d > 1) divisors.add(d)
    }

    // 5. 参数间比较或相减
    for (const m of line.matchAll(/\b([a-zA-Z_]\w*)\s*(?:===?|!==?|>=|<=|>|<|-)\s*([a-zA-Z_]\w*)\b/g)) {
      const i = paramIndex.get(m[1]), j = paramIndex.get(m[2])
      if (i !== undefined && j !== undefined && i !== j && domains[i][0] !== false && domains[j][0] !== false) {
        paramPairs.push([i, j])
      }
    }
  }

  for (const d of divisors) {
    for (let i = 0; i < arity; i++) {
      if (domains[i][0] === false) continue
      for (const v of [d - 1, d, d + 1]) pushDimVal(dimValues, i, v, domains[i])
    }
  }

  const seen = new Set()
  const out = []
  const push = (args) => {
    if (out.length >= limit || !inDomain(domains, args)) return
    const key = JSON.stringify(args)
    if (seen.has(key)) return
    seen.add(key)
    out.push(args)
  }

  // 优先级 1：精确联合条件及其邻域
  for (const tuple of jointTuples) push(tuple)

  // 优先级 2：参数间比较/差值的同值与相邻点
  for (const [i, j] of paramPairs) {
    const anchors = new Set([
      domainDefault(domains[i], 'lo'),
      domainDefault(domains[i], 'mid'),
      domainDefault(domains[i], 'hi'),
      ...dimValues.get(i),
      ...dimValues.get(j),
    ])
    for (const baseVal of anchors) {
      for (const delta of [-1, 0, 1]) {
        const tuple = domains.map((d, k) => k === i ? baseVal : k === j ? baseVal + delta : domainDefault(d, 'lo'))
        push(tuple)
      }
    }
  }

  // 优先级 3：单参数提取常量优先配一个代表值，保证每个边界值都能进入候选集
  for (let i = 0; i < arity; i++) {
    for (const v of dimValues.get(i)) {
      if (arity === 1) {
        push([v])
        continue
      }
      const midTuple = domains.map((dom, k) => k === i ? v : domainDefault(dom, 'mid'))
      push(midTuple)
    }
  }

  // 优先级 4：分母取整临界点 (x, ceil(d/x) - 1) 与 (x, ceil(d/x))
  if (arity >= 2 && divisors.size) {
    let divisorSlots = 0
    for (const d of divisors) {
      for (let i = 0; i < arity; i++) {
        if (domains[i][0] === false) continue
        const j = (i + 1) % arity
        if (domains[j][0] === false) continue
        const xs = [2, 3, 5, 7, 10, ...dimValues.get(i)].filter(x => x > 1 && x >= domains[i][0] && x <= domains[i][1])
        for (const x of xs.slice(0, 6)) {
          const pivot = Math.ceil(d / x)
          for (const y of [pivot - 1, pivot]) {
            if (divisorSlots >= 24) break
            const tuple = domains.map((dom, k) => k === i ? x : k === j ? y : domainDefault(dom, 'lo'))
            push(tuple)
            divisorSlots++
          }
        }
      }
    }
  }

  // 优先级 5：单参数提取常量与其余维度的代表值交叉组合
  for (let i = 0; i < arity; i++) {
    const vals = [...dimValues.get(i)]
    if (!vals.length || arity === 1) continue
    for (const v of vals) {
      if (out.length >= limit) return out
      const otherIdx = i === 0 ? 1 : 0
      const others = new Set([
        domainDefault(domains[otherIdx], 'lo'),
        domainDefault(domains[otherIdx], 'hi'),
        ...dimValues.get(otherIdx),
      ])
      for (const o of others) {
        if (out.length >= limit) return out
        const tuple = domains.map((dom, k) => k === i ? v : k === otherIdx ? o : domainDefault(dom, 'lo'))
        push(tuple)
      }
    }
  }

  return out
}

function readPlannedBody(root, entry) {
  try {
    const text = fs.readFileSync(localFile(root, entry.file), 'utf8')
    const lines = text.split('\n')
    const start = Math.max(0, (entry.definition?.line || 1) - 1)
    return lines.slice(start, start + 80)
  } catch {
    return []
  }
}

export function diffInputsForMethod(root, task, entry, rule, limit = 64, methodBehavior = '') {
  if (!entry || !rule?.domains) {
    return { inputs: [], risk: classifyDiffText('', entry?.file, methodBehavior) }
  }
  const paramNames = parseParamNames(entry.inputs)
  const py = entry.file.endsWith('.py')
  let diffText = ''
  try {
    diffText = git(root, '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '-U0', '--no-color', task.commit, '--', entry.file)
  } catch {
    diffText = ''
  }
  let lines = []
  if (diffText.trim()) {
    for (const raw of diffText.split(/\r?\n/)) {
      if ((raw.startsWith('+') && !raw.startsWith('+++')) || (raw.startsWith('-') && !raw.startsWith('---'))) {
        lines.push(raw.slice(1))
      }
    }
  } else if (task.methods?.some(m=>m.id===entry.id && m.planned)) {
    lines = readPlannedBody(root, entry)
    diffText = lines.map(l => '+' + l).join('\n')
  }
  const risk = classifyDiffText(diffText, entry.file, methodBehavior)
  const inputs = extractDiffCandidates(lines, paramNames, rule.domains, limit, py)
  return { inputs, risk }
}
