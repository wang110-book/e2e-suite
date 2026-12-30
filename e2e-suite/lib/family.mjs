/**
 * family — e2e-suite 家族成员的三层发现、按需读取、受控契约块与拓扑编排。
 *
 * 三层优先级（高 → 低）：
 *   1) project — <projectRoot>/.e2e-suite/skills（兼容读取 .zcode/skills）
 *   2) global  — <E2E_SUITE_HOME 或 ~/.e2e-suite>/skills（兼容读取 ~/.zcode/skills）
 *   3) builtin — 插件顶层 skills/ + 按需目录 catalog/skills/
 *
 * 契约块（见 skills/frontend-backend-e2e/references/suite-contract.md）：
 *   - phase: env|design|exec|assert|report|custom
 *   - before / after: 目标可以是 phase 名、成员名，逗号分隔多个；可带括号注释
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { atomicWriteFile, atomicWriteJson, safeRmSync } from './store-primitives.mjs'
import { e2eHomeDir, modulesConfig, updateModulesConfig } from './modules-store.mjs'

export const PHASE_ORDER = ['env', 'design', 'exec', 'assert', 'report']
export const KNOWN_PHASES = new Set([...PHASE_ORDER, 'custom'])

export const CONTRACT_START = '<!-- e2e-suite:contract:start -->'
export const CONTRACT_END = '<!-- e2e-suite:contract:end -->'

const CONTRACT_HEAD = /^##\s*家族契约（e2e-suite）\s*$/m
// detached 只认标题行，避免正文引用该字符串时误判为已脱离。
const CONTRACT_DETACHED = /^##\s*家族契约（e2e-suite-暂停）\s*$/m
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

const PRESET_BACKEND_DISABLED = [
  'blackbox-e2e-test',
  'ux-acceptance-test',
  'visual-design-review',
  'visual-regression',
  'frontend-backend-e2e',
]
const PRESET_CORE_ENABLED = new Set([
  'gate-preflight',
  'test-namespace',
  'api-contract-diff',
  'negative-path-test',
  'whitebox-suite',
])

const isDirSafe = p => { try { return fs.statSync(p).isDirectory() } catch { return false } }
const sha256 = v => createHash('sha256').update(v).digest('hex')

export function managedSkillRoot(projectRoot, scope = 'project') {
  if (scope === 'global') return path.join(e2eHomeDir(), 'skills')
  if (!projectRoot) throw Error('项目层技能需要有效的 projectRoot')
  return path.join(projectRoot, '.e2e-suite', 'skills')
}

export function skillRootEntries(projectRoot) {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const entries = []
  if (projectRoot) {
    entries.push({ dir: path.join(projectRoot, '.e2e-suite', 'skills'), tier: 'project', managed: true })
    entries.push({ dir: path.join(projectRoot, '.zcode', 'skills'), tier: 'project', managed: false })
  }
  try {
    entries.push({ dir: path.join(e2eHomeDir(), 'skills'), tier: 'global', managed: true })
  } catch { /* 精简容器环境可能无 HOME */ }
  try {
    entries.push({ dir: path.join(os.homedir(), '.zcode', 'skills'), tier: 'global', managed: false })
  } catch { /* 跳过 */ }
  entries.push({ dir: path.join(here, '..', 'skills'), tier: 'builtin', managed: false, catalog: false })
  entries.push({ dir: path.join(here, '..', 'catalog', 'skills'), tier: 'builtin', managed: false, catalog: true })
  return entries
}

export function skillSearchRoots(projectRoot) {
  const seen = new Set()
  const roots = []
  for (const e of skillRootEntries(projectRoot)) {
    if (!seen.has(e.dir)) { seen.add(e.dir); roots.push(e.dir) }
  }
  return roots
}

export function validateSkillName(name) {
  const s = typeof name === 'string' ? name.trim().toLowerCase() : ''
  if (!SKILL_NAME_RE.test(s)) throw Error('技能名称只能包含小写字母、数字、连字符和下划线（1–64 字符）')
  return s
}

export function splitTargets(value) {
  if (!value) return []
  return String(value)
    .replace(/[（(][^）)]*[）)]/g, '')
    .split(/[,，]/)
    .map(s => s.trim())
    .filter(Boolean)
}

export function parseContract(md) {
  const body = String(md || '').split(CONTRACT_HEAD)[1]
  if (!body) return null
  const block = body.split(/^##\s/m)[0].split(CONTRACT_END)[0]
  const get = (key) => {
    const m = new RegExp(`^-\\s*${key}:\\s*(.+)$`, 'm').exec(block)
    return m ? m[1].trim() : ''
  }
  const phase = get('phase')
  if (!phase || !KNOWN_PHASES.has(phase)) return null
  return {
    phase,
    before: get('before'),
    after: get('after'),
    inputs: get('inputs'),
    outputs: get('outputs'),
    idempotent: get('idempotent'),
    ephemeral: get('ephemeral'),
  }
}

export function renderContractBlock(contract = {}) {
  const phase = KNOWN_PHASES.has(contract.phase) ? contract.phase : 'custom'
  const cleanLine = v => String(v).replace(/[\r\n]+/g, ' ').trim()
  const lines = [
    CONTRACT_START,
    '## 家族契约（e2e-suite）',
    `- phase: ${phase}`,
  ]
  if (contract.before) lines.push(`- before: ${cleanLine(contract.before)}`)
  if (contract.after) lines.push(`- after: ${cleanLine(contract.after)}`)
  if (contract.inputs) lines.push(`- inputs: ${cleanLine(contract.inputs)}`)
  if (contract.outputs) lines.push(`- outputs: ${cleanLine(contract.outputs)}`)
  lines.push(CONTRACT_END)
  return lines.join('\n')
}

export function stripContractBlock(rawMarkdown) {
  let text = String(rawMarkdown || '').replace(/\r\n/g, '\n')
  const markerRe = new RegExp(`\\n*${CONTRACT_START}[\\s\\S]*?${CONTRACT_END}\\n*`, 'g')
  if (markerRe.test(text)) {
    text = text.replace(markerRe, '\n\n')
  } else if (CONTRACT_HEAD.test(text)) {
    text = text.replace(/\n*##\s*家族契约（e2e-suite）\s*\n[\s\S]*?(?=\n##\s|$)/m, '\n\n')
  }
  return text.trimEnd() + '\n'
}

export function applyContractBlock(rawMarkdown, contract = {}) {
  const base = stripContractBlock(rawMarkdown).trimEnd()
  const block = renderContractBlock(contract)
  return (base ? base + '\n\n' : '') + block + '\n'
}

function readJsonSafe(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) }
  catch { return fallback }
}

function summarizeSkill(md) {
  const m = /^description:\s*(.+)$/m.exec(String(md || ''))
  if (m) return m[1].trim().replace(/^["']|["']$/g, '').slice(0, 120)
  const heading = /^#\s+(.+)$/m.exec(String(md || ''))
  return heading ? heading[1].trim().slice(0, 120) : ''
}

const skillMdCache = new Map()
const MAX_SKILL_CACHE = 128

export function discoverFamily(projectRoot, { includeDisabled = false } = {}) {
  const members = []
  const seen = new Set()
  const disabledSet = new Set(projectRoot ? modulesConfig(projectRoot).disabledSkills : [])

  for (const rootEntry of skillRootEntries(projectRoot)) {
    const { dir: root, tier, managed, catalog } = rootEntry
    let dirs = []
    try {
      dirs = fs.readdirSync(root, { withFileTypes: true })
        .filter(e => e.isDirectory() || (e.isSymbolicLink() && isDirSafe(path.join(root, e.name))))
        .map(e => e.name)
    } catch { continue }

    for (const d of dirs) {
      if (seen.has(d)) continue
      const skillDir = path.join(root, d)
      const f = path.join(skillDir, 'SKILL.md')
      let st
      try { st = fs.statSync(f) } catch { continue }
      let parsed = skillMdCache.get(f)
      if (!parsed || parsed.mtimeMs !== st.mtimeMs || parsed.size !== st.size) {
        let md
        try { md = fs.readFileSync(f, 'utf8') } catch { continue }
        const detached = CONTRACT_DETACHED.test(md)
        const contract = !detached && CONTRACT_HEAD.test(md) ? parseContract(md) : null
        const description = !detached ? summarizeSkill(md) : ''
        parsed = { mtimeMs: st.mtimeMs, size: st.size, detached, contract, description }
        if (skillMdCache.size >= MAX_SKILL_CACHE) {
          const oldest = skillMdCache.keys().next().value
          if (oldest !== undefined) skillMdCache.delete(oldest)
        }
        skillMdCache.set(f, parsed)
      }
      if (parsed.detached) continue

      const c = parsed.contract
      if (!c) {
        if (!includeDisabled || !managed) continue
        const backup = readJsonSafe(path.join(skillDir, 'contract-backup.json'))
        const sourceMeta = readJsonSafe(path.join(skillDir, 'source.json'))
        const fallbackContract = backup?.contract || sourceMeta?.contract || { phase: 'custom', before: '', after: '', inputs: '', outputs: '' }
        seen.add(d)
        members.push({
          name: d,
          source: skillDir,
          tier,
          managed,
          catalog: !!catalog,
          hasContract: false,
          enabled: false,
          description: parsed.description,
          ...fallbackContract,
        })
        continue
      }

      const isDisabled = disabledSet.has(d)
      if (isDisabled && !includeDisabled) continue
      seen.add(d)
      members.push({
        name: d,
        source: skillDir,
        tier,
        managed,
        catalog: !!catalog,
        hasContract: true,
        enabled: !isDisabled,
        description: parsed.description,
        ...c,
      })
    }
  }
  return members
}

export function readSkillContent(projectRoot, skillName) {
  const target = typeof skillName === 'string' ? skillName.trim() : ''
  if (!target) throw Error('缺少技能名称 skill')
  const active = discoverFamily(projectRoot, { includeDisabled: false })
  const entry = active.find(m => m.name === target)
  if (!entry) {
    const all = discoverFamily(projectRoot, { includeDisabled: true })
    if (all.some(m => m.name === target && !m.enabled)) {
      throw Error(`技能「${target}」已在当前项目停用，请在面板开启后再读取。`)
    }
    throw Error(`未找到可用技能：${target}`)
  }
  const content = fs.readFileSync(path.join(entry.source, 'SKILL.md'), 'utf8')
  return {
    name: entry.name,
    tier: entry.tier,
    phase: entry.phase,
    source: entry.source,
    content,
  }
}

export function importSkill(projectRoot, { name, content, scope = 'project', contract = {}, sourceLabel = 'manual' } = {}) {
  const cleanName = validateSkillName(name)
  if (!['project', 'global'].includes(scope)) throw Error('scope 可选 project 或 global')
  if (typeof content !== 'string' || !content.trim()) throw Error('技能内容不能为空')
  if (Buffer.byteLength(content, 'utf8') > 512 * 1024) throw Error('技能内容不能超过 512 KiB')

  const normalizedContract = {
    phase: KNOWN_PHASES.has(contract.phase) ? contract.phase : 'custom',
    before: typeof contract.before === 'string' ? contract.before.trim() : '',
    after: typeof contract.after === 'string' ? contract.after.trim() : '',
    inputs: typeof contract.inputs === 'string' ? contract.inputs.trim() : '',
    outputs: typeof contract.outputs === 'string' ? contract.outputs.trim() : '',
  }

  const existing = discoverFamily(projectRoot, { includeDisabled: false }).filter(m => m.name !== cleanName)
  const check = buildPlan([...existing, { name: cleanName, ...normalizedContract }])
  if (check.conflicts.some(c => c.includes('成环'))) {
    throw Error('技能契约存在循环依赖：' + check.conflicts.join('；'))
  }

  const adapted = applyContractBlock(content, normalizedContract)
  const dir = path.join(managedSkillRoot(projectRoot, scope), cleanName)
  fs.mkdirSync(dir, { recursive: true })
  atomicWriteFile(path.join(dir, 'SKILL.md'), adapted)
  atomicWriteJson(path.join(dir, 'source.json'), {
    name: cleanName,
    scope,
    sourceLabel: String(sourceLabel || 'manual').slice(0, 120),
    importedAt: new Date().toISOString(),
    originalHash: sha256(content),
    contract: normalizedContract,
  })
  const backupPath = path.join(dir, 'contract-backup.json')
  if (fs.existsSync(backupPath)) fs.rmSync(backupPath, { force: true })

  // 如果之前在 disabledSkills 中标记了同名停用，导入后恢复启用。
  if (projectRoot) {
    const cfg = modulesConfig(projectRoot)
    if (cfg.disabledSkills.includes(cleanName)) {
      updateModulesConfig(projectRoot, {
        scope: 'project',
        disabledSkills: cfg.disabledSkills.filter(s => s !== cleanName),
      })
    }
  }
  return { name: cleanName, scope, path: dir, contract: normalizedContract, conflicts: check.conflicts }
}

function locateManagedSkill(projectRoot, cleanName, tier) {
  const scopes = tier === 'global' ? ['global'] : tier === 'project' ? ['project'] : ['project', 'global']
  for (const scope of scopes) {
    try {
      const dir = path.join(managedSkillRoot(projectRoot, scope), cleanName)
      if (fs.existsSync(path.join(dir, 'SKILL.md'))) return { scope, dir }
    } catch {}
  }
  return null
}

export function disableSkill(projectRoot, { name, tier, scope = 'project' } = {}) {
  const cleanName = validateSkillName(name)
  const targetTier = tier || discoverFamily(projectRoot, { includeDisabled: true }).find(m => m.name === cleanName)?.tier
  if (targetTier === 'project' || targetTier === 'global') {
    const loc = locateManagedSkill(projectRoot, cleanName, targetTier)
    if (loc) {
      const skillFile = path.join(loc.dir, 'SKILL.md')
      const raw = fs.readFileSync(skillFile, 'utf8')
      const parsed = parseContract(raw)
      if (parsed) {
        atomicWriteJson(path.join(loc.dir, 'contract-backup.json'), {
          savedAt: new Date().toISOString(),
          contract: parsed,
        })
      }
      const stripped = stripContractBlock(raw)
      atomicWriteFile(skillFile, stripped)
      return { name: cleanName, tier: loc.scope, enabled: false, mode: 'contract-stripped' }
    }
  }
  const cfg = modulesConfig(projectRoot)
  const layerKey = scope === 'global' ? 'global' : 'project'
  const next = new Set(cfg.layers?.[layerKey]?.disabledSkills || [])
  next.add(cleanName)
  const patch = { scope, disabledSkills: [...next] }
  if (layerKey === 'project' && Array.isArray(cfg.layers?.project?.enabledSkills) && cfg.layers.project.enabledSkills.includes(cleanName)) {
    patch.enabledSkills = cfg.layers.project.enabledSkills.filter(s => s !== cleanName)
  }
  updateModulesConfig(projectRoot, patch)
  return { name: cleanName, tier: targetTier || 'builtin', enabled: false, mode: 'config-disabled' }
}

export function enableSkill(projectRoot, { name, tier, scope = 'project' } = {}) {
  const cleanName = validateSkillName(name)
  const targetTier = tier || discoverFamily(projectRoot, { includeDisabled: true }).find(m => m.name === cleanName)?.tier
  if (targetTier === 'project' || targetTier === 'global') {
    const loc = locateManagedSkill(projectRoot, cleanName, targetTier)
    if (loc) {
      const skillFile = path.join(loc.dir, 'SKILL.md')
      const raw = fs.readFileSync(skillFile, 'utf8')
      if (!CONTRACT_HEAD.test(raw)) {
        const backup = readJsonSafe(path.join(loc.dir, 'contract-backup.json'))
        const srcMeta = readJsonSafe(path.join(loc.dir, 'source.json'))
        const contract = backup?.contract || srcMeta?.contract || { phase: 'custom' }
        atomicWriteFile(skillFile, applyContractBlock(raw, contract))
      }
      const backupFile = path.join(loc.dir, 'contract-backup.json')
      if (fs.existsSync(backupFile)) fs.rmSync(backupFile, { force: true })
    }
  }
  const cfg = modulesConfig(projectRoot)
  const layerKey = scope === 'global' ? 'global' : 'project'
  const targetLayer = cfg.layers?.[layerKey]
  const currentDisabled = Array.isArray(targetLayer?.disabledSkills) ? targetLayer.disabledSkills : []
  const patch = { scope }
  let shouldUpdate = false
  if (currentDisabled.includes(cleanName)) {
    patch.disabledSkills = currentDisabled.filter(s => s !== cleanName)
    shouldUpdate = true
  }
  // 如果 global 禁用但 project 显式启用，仅在项目层记录 enabledSkills 覆盖，绝不静默篡改全局配置
  if (scope === 'project' && Array.isArray(cfg.layers?.global?.disabledSkills) && cfg.layers.global.disabledSkills.includes(cleanName)) {
    const curEnabled = Array.isArray(cfg.layers?.project?.enabledSkills) ? cfg.layers.project.enabledSkills : []
    if (!curEnabled.includes(cleanName)) {
      patch.enabledSkills = [...curEnabled, cleanName]
      shouldUpdate = true
    }
  }
  if (shouldUpdate) updateModulesConfig(projectRoot, patch)
  return { name: cleanName, tier: targetTier || 'builtin', enabled: true }
}

export function uninstallSkill(projectRoot, { name, tier } = {}) {
  const cleanName = validateSkillName(name)
  const targetTier = tier || discoverFamily(projectRoot, { includeDisabled: true }).find(m => m.name === cleanName)?.tier
  if (targetTier === 'builtin') throw Error('内置技能仅支持停用，不支持卸载删除')
  const loc = locateManagedSkill(projectRoot, cleanName, targetTier)
  if (!loc) throw Error(`未找到可卸载的托管技能：${cleanName}`)
  safeRmSync(loc.dir)
  return { name: cleanName, tier: loc.scope, uninstalled: true }
}

export function applySkillPreset(projectRoot, preset, scope = 'project') {
  if (!['all', 'backend', 'core'].includes(preset)) throw Error('未知预设：' + preset)
  const all = discoverFamily(projectRoot, { includeDisabled: true })
  if (preset === 'all') {
    const cfg = modulesConfig(projectRoot)
    const patch = { scope, disabledSkills: [] }
    if (scope === 'project' && Array.isArray(cfg.layers?.global?.disabledSkills) && cfg.layers.global.disabledSkills.length) {
      const curEnabled = Array.isArray(cfg.layers?.project?.enabledSkills) ? cfg.layers.project.enabledSkills : []
      patch.enabledSkills = [...new Set([...curEnabled, ...cfg.layers.global.disabledSkills])]
    }
    updateModulesConfig(projectRoot, patch)
    for (const m of all) {
      if (m.managed && !m.enabled) enableSkill(projectRoot, { name: m.name, tier: m.tier, scope })
    }
    return discoverFamily(projectRoot, { includeDisabled: true })
  }
  if (preset === 'backend') {
    updateModulesConfig(projectRoot, { scope, disabledSkills: [...PRESET_BACKEND_DISABLED] })
    return discoverFamily(projectRoot, { includeDisabled: true })
  }
  const disabled = all.filter(m => m.tier === 'builtin' && !PRESET_CORE_ENABLED.has(m.name)).map(m => m.name)
  updateModulesConfig(projectRoot, { scope, disabledSkills: disabled })
  return discoverFamily(projectRoot, { includeDisabled: true })
}

/**
 * 生成执行计划。
 * @returns {{plan: string[], conflicts: string[]}}
 */
export function buildPlan(members) {
  const unique = []
  const byName = new Map()
  for (const m of members) {
    if (!m || !m.name || byName.has(m.name)) continue
    byName.set(m.name, m)
    unique.push(m)
  }
  const rank = (m) => {
    const i = PHASE_ORDER.indexOf(m.phase)
    return i < 0 ? PHASE_ORDER.length : i
  }
  const order = unique.slice().sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
  const plan = order.map(m => m.name)
  const conflicts = []

  const edges = new Map(plan.map(n => [n, new Set()]))
  const addEdge = (from, to) => { if (from !== to && edges.has(from) && edges.has(to)) edges.get(from).add(to) }

  for (const m of unique) {
    for (const target of splitTargets(m.after)) {
      if (byName.has(target)) {
        addEdge(target, m.name)
      } else if (KNOWN_PHASES.has(target)) {
        for (const other of unique) {
          if (other.name !== m.name && other.phase === target) addEdge(other.name, m.name)
        }
      } else {
        conflicts.push(`${m.name}: after 目标 "${target}" 不是已知 phase 或成员，已忽略`)
      }
    }
    for (const target of splitTargets(m.before)) {
      if (byName.has(target)) {
        addEdge(m.name, target)
      } else if (KNOWN_PHASES.has(target)) {
        for (const other of unique) {
          if (other.name !== m.name && other.phase === target) addEdge(m.name, other.name)
        }
      } else {
        conflicts.push(`${m.name}: before 目标 "${target}" 不是已知 phase 或成员，已忽略`)
      }
    }
  }

  const baseIndex = new Map(plan.map((n, i) => [n, i]))
  const indeg = new Map(plan.map(n => [n, 0]))
  for (const [, outs] of edges) for (const to of outs) indeg.set(to, (indeg.get(to) || 0) + 1)
  const ready = plan.filter(n => indeg.get(n) === 0)
  const sorted = []
  while (ready.length) {
    ready.sort((a, b) => baseIndex.get(a) - baseIndex.get(b))
    const n = ready.shift()
    sorted.push(n)
    for (const to of edges.get(n) || []) {
      indeg.set(to, indeg.get(to) - 1)
      if (indeg.get(to) === 0) ready.push(to)
    }
  }
  if (sorted.length !== plan.length) {
    const stuck = plan.filter(n => !sorted.includes(n))
    conflicts.push(`before/after 约束成环，以下成员已回退到相位序：${stuck.join(', ')}`)
    for (const n of stuck) sorted.push(n)
  }
  return { plan: sorted, conflicts }
}
