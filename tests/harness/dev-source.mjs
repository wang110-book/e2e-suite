import fs from 'node:fs'
import path from 'node:path'

export function completeDevSource(root) {
  for (const file of ['mcp/server.mjs','mcp/project.html','lib/gate-core.mjs']) {
    fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true})
    fs.writeFileSync(path.join(root,file),'fixture '+file)
  }
}
