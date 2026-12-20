// 用户显式请求后，以独立线程检查当前工作树。严格全量运行不清除开发标记或改写基线。
import { workerData, parentPort } from 'node:worker_threads'
import { runGate } from './gate-core.mjs'

const { root, session, id } = workerData
const result = runGate(root, { session, force: true, full: true, ci: true, parentRunId: id })
parentPort.postMessage({ runId: result.runId, reason: result.reason })
