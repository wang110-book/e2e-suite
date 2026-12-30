import { diagnoseFailure, updateBlindSpots, consumeBlindSpotBrief, getQaStatus, suggestRunReview, bulkReviewUnreviewed, summarizeRunReasons } from '../lib/qa-assistant.mjs'
import { gateModelConfig, configureGateModel, testGateModelConnection, analyzeWithGateModel, resetGateModelHealth } from '../lib/gate-model.mjs'
import { status } from '../lib/gate-state.mjs'

export function handleQaAssist(root, args) {
      if (args.action === 'status') return getQaStatus(root)
      if (args.action === 'diagnose') return diagnoseFailure(root, args.runId)
      if (args.action === 'refresh_blind_spots') return updateBlindSpots(root, { changedFiles: status(root).dirty || [] }, { preferModel: true })
      if (args.action === 'consume_brief') return consumeBlindSpotBrief(root, { dismiss: false })
      if (args.action === 'dismiss_brief') return consumeBlindSpotBrief(root, { dismiss: true })
      if (args.action === 'suggest_review') return suggestRunReview(root, args.runId)
      if (args.action === 'bulk_review') return bulkReviewUnreviewed(root)
      if (args.action === 'summarize_runs') return summarizeRunReasons(root)
      throw Error('未知 qa_assist action：' + args.action)
}

export function handleGateModel(root, args, { surface } = {}) {
      if (args.action === 'get') return gateModelConfig(root)
      if (args.action === 'reset_health') { resetGateModelHealth(root); return gateModelConfig(root) }
      if (args.copySecretFrom && args.baseUrl !== undefined) {
        const srcUrl = String(gateModelConfig(root).layers?.[args.copySecretFrom]?.baseUrl || '').replace(/\/+$/, '')
        const dstUrl = String(args.baseUrl || '').trim().replace(/\/+$/, '')
        if (srcUrl && dstUrl && srcUrl !== dstUrl) {
          throw Error('跨地址复制密钥已被拒绝：目标 baseUrl 与来源作用域不一致，请显式输入新密钥')
        }
      }
      if (args.action === 'configure') {
        const { binding: _b, action: _a, ...patch } = args
        return configureGateModel(root, patch)
      }
      if (args.action === 'test_connection') {
        const draft = {}
        for (const key of ['scope', 'inherit', 'provider', 'authMode', 'baseUrl', 'model', 'apiKey', 'apiKeyEnv', 'timeoutMs', 'maxOutputTokens', 'maxInputChars', 'reasoningEffort', 'copySecretFrom']) {
          if (args[key] !== undefined) draft[key] = args[key]
        }
        const secOpts = surface === 'mcp-http' ? { forbidCrossUrlCopy: true, forbidDraftEnv: true } : {}
        return testGateModelConnection(root, { ...(Object.keys(draft).length ? { draft } : {}), ...secOpts })
      }
      if (args.action === 'analyze') return analyzeWithGateModel(root, { runId: args.runId, prompt: args.prompt })
      throw Error('未知 gate_model action：' + args.action)
}
