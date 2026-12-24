import { workerData, parentPort } from 'node:worker_threads'
import { createProjectService } from './project.mjs'
import { runGate, status } from '../lib/gate-core.mjs'

try {
  const { name, args, project, root, session, hostOptions, defaultView, isGateRun } = workerData
  let value
  if (isGateRun) {
    const { changeSurface } = status(root)
    const r = runGate(root, { force: true, full: true })
    value = { projectRoot: root, changeSurface, ...r }
  } else {
    const service = createProjectService(session, { defaultView, hostOptions })
    service.bindExact([project])
    value = await service.call(name, args)
  }
  parentPort.postMessage({ ok: true, value })
} catch (e) {
  parentPort.postMessage({
    ok: false,
    error: { message: String(e?.message || e), details: e?.details },
  })
}
