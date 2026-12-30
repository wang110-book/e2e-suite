import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { projectDir, atomicWriteJson } from './store-primitives.mjs'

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
    return {}
  }
}

export function modulesConfig(root) {
  const g = readLayer(fileFor(root, 'global'))
  const p = root ? readLayer(fileFor(root, 'project')) : {}

  const disabledSet = new Set()
  if (Array.isArray(g.disabledSkills)) {
    for (const name of g.disabledSkills) {
      if (typeof name === 'string' && name.trim()) disabledSet.add(name.trim())
    }
  }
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

  return {
    disabledSkills: [...disabledSet].sort(),
    layers: {
      global: {
        ...(Array.isArray(g.disabledSkills) ? { disabledSkills: g.disabledSkills } : {}),
        ...(Array.isArray(g.enabledSkills) ? { enabledSkills: g.enabledSkills } : {}),
      },
      project: {
        ...(Array.isArray(p.disabledSkills) ? { disabledSkills: p.disabledSkills } : {}),
        ...(Array.isArray(p.enabledSkills) ? { enabledSkills: p.enabledSkills } : {}),
      },
    },
  }
}

export function updateModulesConfig(root, patch = {}) {
  const scope = patch.scope === 'global' ? 'global' : 'project'
  if (patch.scope !== undefined && !['project', 'global'].includes(patch.scope)) {
    throw Error('scope 可选 project 或 global')
  }
  const targetFile = fileFor(root, scope)
  const current = readLayer(targetFile)
  const next = {}
  if (Array.isArray(current.disabledSkills)) next.disabledSkills = current.disabledSkills
  if (Array.isArray(current.enabledSkills)) next.enabledSkills = current.enabledSkills

  if (patch.disabledSkills !== undefined) {
    if (!Array.isArray(patch.disabledSkills)) throw Error('disabledSkills 必须是数组')
    next.disabledSkills = [...new Set(patch.disabledSkills.map(s => String(s || '').trim()).filter(Boolean))].sort()
  }

  if (patch.enabledSkills !== undefined) {
    if (!Array.isArray(patch.enabledSkills)) throw Error('enabledSkills 必须是数组')
    next.enabledSkills = [...new Set(patch.enabledSkills.map(s => String(s || '').trim()).filter(Boolean))].sort()
  }

  atomicWriteJson(targetFile, next)
  return modulesConfig(root)
}
