import { discoverFamily, buildPlan, importSkill, enableSkill, disableSkill, uninstallSkill, applySkillPreset } from '../lib/family.mjs'
import { modulesConfig, updateModulesConfig } from '../lib/modules-store.mjs'
import { reviewSkillImport } from '../lib/qa-assistant.mjs'
import { preparePluginUpdate, applyPreparedUpdate } from '../lib/plugin-update-service.mjs'
import { getCurrentChannel } from '../lib/plugin-channel.mjs'
import { listProtectionHistory, protectionDetail, readRunningProgress } from '../lib/project-store.mjs'
import { listTestCases, testCaseDetail } from './test-cases-view.mjs'

export function getChannelInfoAuto() {
  return { channel: getCurrentChannel() }
}

export function handleGlobalModulesManage(args, hostInfo, surface) {
  if (surface === 'mcp-http') {
    throw Error('远程 HTTP 连接器不允许修改本机插件或全局配置')
  }
  if (args.action === 'check_update') return preparePluginUpdate()
  if (args.action === 'apply_update') return applyPreparedUpdate({ token: args.planToken, hostInfo: hostInfo() })
  return getChannelInfoAuto()
}

export function handleModulesManage(root, args, { hostInfo, surface, background }) {
      if (surface === 'mcp-http') {
        if (['check_update', 'apply_update', 'channel_info'].includes(args.action)) {
          throw Error('远程 HTTP 连接器不允许修改本机插件或全局配置')
        }
        if ((args.scope === 'global' || args.tier === 'global') &&
            ['skill_enable', 'skill_disable', 'skill_uninstall', 'skill_preset', 'skill_import'].includes(args.action)) {
          throw Error('远程 HTTP 连接器不允许修改本机插件或全局配置')
        }
      }
      if (args.action === 'get') return modulesConfig(root)
      if (args.action === 'skill_enable') return enableSkill(root, { name: args.name, tier: args.tier, scope: args.scope || 'project' })
      if (args.action === 'skill_disable') return disableSkill(root, { name: args.name, tier: args.tier, scope: args.scope || 'project' })
      if (args.action === 'skill_uninstall') return uninstallSkill(root, { name: args.name, tier: args.tier })
      if (args.action === 'skill_preset') return { members: applySkillPreset(root, args.preset, args.scope || 'project'), modules: modulesConfig(root) }
      if (args.action === 'skill_review') return reviewSkillImport(root, { name: args.name, content: args.content, scope: args.scope || 'project' })
      if (args.action === 'skill_import') return importSkill(root, { name: args.name, content: args.content, scope: args.scope || 'project', contract: args.contract || {}, sourceLabel: args.sourceLabel || 'panel' })
      if (args.action === 'check_update') return preparePluginUpdate()
      if (args.action === 'apply_update') return applyPreparedUpdate({ token: args.planToken, hostInfo: hostInfo() })
      if (args.action === 'channel_info') return getChannelInfoAuto()
      if (args.action === 'baseline_history') return { history: listProtectionHistory(root).map(h => ({ historyId: h.historyId, id: h.id, commit: h.commit, runner: h.runner, total: h.total, failing: h.failing?.length || 0, skipped: h.skipped || 0, at: h.at, archivedAt: h.archivedAt, reason: h.reason, requirement: h.requirement || '' })) }
      if (args.action === 'baseline_detail') return { detail: protectionDetail(root, args.id || null) }
      if (args.action === 'test_cases') return { items: listTestCases(root) }
      if (args.action === 'test_case_detail') return testCaseDetail(root, args.file, args.name)
      if (args.action === 'run_progress') return { progress: readRunningProgress(root), background: background.get(root) || null }
      if (args.action === 'cancel_run') return { ok: true, cancelled: false, message: '当前没有正在运行的测试' }
      throw Error('未知 modules_manage action：' + args.action)
}
