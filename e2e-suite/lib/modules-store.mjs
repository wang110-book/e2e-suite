import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { projectDir, atomicWriteJson } from './project-store.mjs'

export const TOOL_PACK_DEFAULTS = Object.freeze({
  taskL3: true,
  taskRepairL4: true,
  l5Assets: true,
  gateModel: true,
})

export const TOOL_PACK_LABELS = Object.freeze({
  taskL3: '任务补测与验收（L3）',
  taskRepairL4: '任务内代码修复（L4）',
  l5Assets: 'L5 回归资产闭环',
  gateModel: '外部门禁分析模型',
})

export const TOOL_PACK_MAP = Object.freeze({
  taskL3: [
    'task_assets', 'task_start', 'task_get', 'task_characterize',
    'task_backfill', 'task_correct_test', 'task_probe', 'task_verify',
  ],
  taskRepairL4: ['task_repair'],
  l5Assets: ['l5_assets'],
  gateModel: ['gate_model'],
})

const TOOL_TO_PACK = Object.freeze(
  Object.fromEntries(
    Object.entries(TOOL_PACK_MAP).flatMap(([pack, tools]) => tools.map(name => [name, pack]))
  )
)

const DRIFT_SENSITIVITIES = ['low', 'medium', 'high']
const DEFAULT_GOALS = Object.freeze({
  items: [],
  driftSensitivity: 'high',
})

function homeDir() {
  const dir = process.env.E2E_SUITE_HOME || path.join(os.homedir(), '.e2e-suite')
  if (!path.isAbsolute(dir)) throw Error('E2E_SUITE_HOME 必须为绝对路径')
  return dir
}

export function e2eHomeDir() {
  return homeDir()
}

function fileFor(root, scope) {
  if (scope === 'global') return path.join(homeDir(), 'global', 'modules.json')
  return path.join(projectDir(root), 'modules.json')
}

function readLayer(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch (e) {
    if (e.code === 'ENOENT') return {}
    // An unreadable local preference must not silently re-enable outbound assistance.
    return {toolPacks:{gateModel:false}}
  }
}

function normalizeGoalItem(item) {
  if (!item || typeof item !== 'object') return null
  const text = typeof item.text === 'string' ? item.text.trim().slice(0, 300) : ''
  if (!text) return null
  const keywords = Array.isArray(item.keywords)
    ? [...new Set(item.keywords.map(k => String(k || '').trim().toLowerCase()).filter(Boolean))].slice(0, 16)
    : []
  return {
    id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : 'goal-' + randomUUID().slice(0, 8),
    text,
    keywords,
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
  }
}

export function packForTool(toolName) {
  return TOOL_TO_PACK[toolName] || null
}

export function globalToolPacks() {
  const g = readLayer(fileFor(null, 'global'))
  const out = { ...TOOL_PACK_DEFAULTS }
  if (g.toolPacks && typeof g.toolPacks === 'object' && !Array.isArray(g.toolPacks)) {
    for (const key of Object.keys(TOOL_PACK_DEFAULTS)) {
      if (typeof g.toolPacks[key] === 'boolean') out[key] = g.toolPacks[key]
    }
  }
  return out
}

export function modulesConfig(root) {
  const g = readLayer(fileFor(root, 'global'))
  const p = root ? readLayer(fileFor(root, 'project')) : {}

  const toolPacks = { ...TOOL_PACK_DEFAULTS }
  for (const layer of [g.toolPacks, p.toolPacks]) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue
    for (const key of Object.keys(TOOL_PACK_DEFAULTS)) {
      if (typeof layer[key] === 'boolean') toolPacks[key] = layer[key]
    }
  }

  const disabledSet = new Set()
  if (Array.isArray(g.disabledSkills)) {
    for (const name of g.disabledSkills) {
      if (typeof name === 'string' && name.trim()) disabledSet.add(name.trim())
    }
  }
  // Project-level enabledSkills overrides global.disabledSkills without mutating global config.
  if (Array.isArray(p.enabledSkills)) {
    for (const name of p.enabledSkills) {
      if (typeof name === 'string' && name.trim()) disabledSet.delete(name.trim())
    }
  }
  if (Array.isArray(p.disabledSkills)) {
    for (const name of p.disabledSkills) {
      if (typeof name === 'string' && name.trim()) disabledSet.add(name.trim())
    }
  }

  const gGoals = g.designGoals && typeof g.designGoals === 'object' ? g.designGoals : {}
  const pGoals = p.designGoals && typeof p.designGoals === 'object' ? p.designGoals : {}
  const rawSensitivity = pGoals.driftSensitivity ?? gGoals.driftSensitivity ?? DEFAULT_GOALS.driftSensitivity
  const driftSensitivity = DRIFT_SENSITIVITIES.includes(rawSensitivity) ? rawSensitivity : DEFAULT_GOALS.driftSensitivity
  const rawItems = Array.isArray(pGoals.items) ? pGoals.items : (Array.isArray(gGoals.items) ? gGoals.items : [])
  const items = rawItems.map(normalizeGoalItem).filter(Boolean).slice(0, 30)

  return {
    toolPacks,
    disabledSkills: [...disabledSet].sort(),
    designGoals: { items, driftSensitivity },
    layers: { global: g, project: p },
  }
}

export function updateModulesConfig(root, patch = {}) {
  const scope = patch.scope === 'global' ? 'global' : 'project'
  if (patch.scope !== undefined && !['project', 'global'].includes(patch.scope)) {
    throw Error('scope 可选 project 或 global')
  }
  const targetFile = fileFor(root, scope)
  const current = readLayer(targetFile)
  const next = { ...current }

  if (patch.toolPacks !== undefined) {
    if (!patch.toolPacks || typeof patch.toolPacks !== 'object' || Array.isArray(patch.toolPacks)) {
      throw Error('toolPacks 必须是对象')
    }
    const mergedPacks = { ...(current.toolPacks && typeof current.toolPacks === 'object' ? current.toolPacks : {}) }
    for (const [k, v] of Object.entries(patch.toolPacks)) {
      if (!Object.hasOwn(TOOL_PACK_DEFAULTS, k)) throw Error('未知工具能力包：' + k)
      if (v === null) delete mergedPacks[k]
      else if (typeof v !== 'boolean') throw Error(`toolPacks.${k} 必须是布尔值`)
      else mergedPacks[k] = v
    }
    next.toolPacks = mergedPacks
  }

  if (patch.disabledSkills !== undefined) {
    if (!Array.isArray(patch.disabledSkills)) throw Error('disabledSkills 必须是数组')
    next.disabledSkills = [...new Set(patch.disabledSkills.map(s => String(s || '').trim()).filter(Boolean))].sort()
  }

  if (patch.enabledSkills !== undefined) {
    if (!Array.isArray(patch.enabledSkills)) throw Error('enabledSkills 必须是数组')
    next.enabledSkills = [...new Set(patch.enabledSkills.map(s => String(s || '').trim()).filter(Boolean))].sort()
  }

  if (patch.designGoals !== undefined || patch.driftSensitivity !== undefined) {
    const prevGoals = current.designGoals && typeof current.designGoals === 'object' ? current.designGoals : {}
    const mergedGoals = { ...prevGoals }
    if (patch.designGoals && typeof patch.designGoals === 'object' && !Array.isArray(patch.designGoals)) {
      if (patch.designGoals.items !== undefined) {
        if (!Array.isArray(patch.designGoals.items)) throw Error('designGoals.items 必须是数组')
        mergedGoals.items = patch.designGoals.items.map(normalizeGoalItem).filter(Boolean).slice(0, 30)
      }
      if (patch.designGoals.driftSensitivity !== undefined) {
        if (!DRIFT_SENSITIVITIES.includes(patch.designGoals.driftSensitivity)) {
          throw Error('driftSensitivity 可选 low、medium 或 high')
        }
        mergedGoals.driftSensitivity = patch.designGoals.driftSensitivity
      }
    }
    if (patch.driftSensitivity !== undefined) {
      if (!DRIFT_SENSITIVITIES.includes(patch.driftSensitivity)) {
        throw Error('driftSensitivity 可选 low、medium 或 high')
      }
      mergedGoals.driftSensitivity = patch.driftSensitivity
    }
    next.designGoals = mergedGoals
  }

  atomicWriteJson(targetFile, next)
  return modulesConfig(root)
}

export function isToolEnabled(root, toolName) {
  const pack = packForTool(toolName)
  if (!pack) return true
  const packs = root ? modulesConfig(root).toolPacks : globalToolPacks()
  return packs[pack] !== false
}
