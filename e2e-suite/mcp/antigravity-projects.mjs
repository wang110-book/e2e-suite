import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

// Antigravity App 2.42 advertises MCP Apps but does not supply roots.
// Treat local project records as suggestions. Never take a path from the tool call.
export function recentFolders(folder = path.join(os.homedir(),'.gemini','config','projects')) {
  const entries = new Set()
  let files
  try { files = fs.readdirSync(folder,{withFileTypes:true}) } catch { return [] }
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue
    try {
      const record = JSON.parse(fs.readFileSync(path.join(folder,file.name),'utf8'))
      for (const resource of record.projectResources?.resources || []) {
        try {
          const uri = new URL(resource.gitFolder?.folderUri || resource.folder?.folderUri)
          if (uri.protocol !== 'file:' || uri.host) continue
          const local = fileURLToPath(uri)
          if (/^[\\/]{2}/.test(local) || fs.lstatSync(local).isSymbolicLink()) continue
          const root = fs.realpathSync.native(local)
          if (root !== path.parse(root).root && fs.statSync(root).isDirectory()) entries.add(root)
        } catch { /* A stale or remote folder must not hide other projects. */ }
      }
    } catch { /* The client may be writing the file. */ }
  }
  return [...entries].sort((a,b)=>path.basename(a).localeCompare(path.basename(b),'zh-CN'))
}

export function recentChoices(read = recentFolders) {
  const ids = new Map()
  return {
    list(exclude) {
      const paths = read().filter(root=>!exclude.includes(root))
      for (const root of ids.keys()) if (!paths.includes(root)) ids.delete(root)
      return paths.map(root=>{
        if (!ids.has(root)) ids.set(root,randomUUID())
        return { root, name:path.basename(root), choice:ids.get(root) }
      })
    },
    select(choice) {
      const root = [...ids.keys()].find(root=>ids.get(root)===choice)
      if (!root || !read().includes(root)) throw Error('项目路径已变化，请刷新项目列表')
      ids.delete(root)
      return root
    },
    clear() { ids.clear() },
  }
}
