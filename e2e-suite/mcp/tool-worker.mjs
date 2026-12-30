import { createProjectService } from './project.mjs'
import { runGate } from '../lib/gate-core.mjs'
import { status } from '../lib/gate-state.mjs'

async function runPayload(payload) {
  const { name, args, project, root, session, hostOptions, defaultView, isGateRun } = payload
  if (isGateRun) {
    const { changeSurface } = status(root)
    const r = runGate(root, { force: true, full: true })
    return { projectRoot: root, changeSurface, ...r }
  }
  const service = createProjectService(session, { defaultView, hostOptions })
  service.bindExact([project])
  return await service.call(name, args)
}

if (typeof process.send === 'function') {
  process.once('message', async payload => {
    try {
      const value = await runPayload(payload)
      process.send({ ok: true, value }, () => process.exit(0))
    } catch (e) {
      process.send({ ok: false, error: { message: String(e?.message || e), details: e?.details } }, () => process.exit(0))
    }
  })
} else {
  const { workerData, parentPort } = await import('node:worker_threads')
  try {
    const value = await runPayload(workerData)
    parentPort.postMessage({ ok: true, value })
  } catch (e) {
    parentPort.postMessage({ ok: false, error: { message: String(e?.message || e), details: e?.details } })
  }
}
