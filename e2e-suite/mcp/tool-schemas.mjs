import { fields, UNLIMITED_BUDGET_MS } from '../lib/project-store.mjs'

export const resourceUri = 'ui://e2e-suite/project.html'
export const mimeType = 'text/html;profile=mcp-app'

const binding = { type: 'string' }
const scope = { enum: ['project', 'global'], default: 'project' }
const write = { binding, scope, revision: { type: 'string' }, operationId: { type: 'string' } }
const wireFields = {
  ...fields,
  foregroundBudgetMs: { anyOf: [fields.foregroundBudgetMs, { const: UNLIMITED_BUDGET_MS }] },
}
const patchFields = Object.fromEntries(Object.entries(wireFields).map(([k, spec]) => [k, { anyOf: [spec, { type: 'null' }] }]))
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
function tool(name, description, properties, required, readOnly = false) {
  if (readOnly && properties.binding) required = required.filter(k=>k!=='binding')
  if (name.startsWith('task_') || name === 'project_overview' || name === 'project_run') {
    properties = {...properties,view:name === 'project_overview' ? {enum:['compact','full','projects','folders','tasks']} :
      name === 'project_run' ? {enum:['compact','full','panel']} :
      ['task_get','task_verify'].includes(name)?repairView:view}
  }
  return { name, description, inputSchema: object(properties, required), annotations: { readOnlyHint: readOnly } }
}

const text = { type: 'string' }
const view = { enum:['compact','full'] }
const repairView = {enum:['compact','full','repair']}
const ifNoneMatch = { type:'string',pattern:'^[a-f0-9]{32}$' }
const strings = { type: 'array', items: text }
const taskRef = { binding, id: text, revision: { type: 'integer' } }
const check = object({ behavior: text, test: text, pure:{const:true}, examples:{type:'array',maxItems:64,description:'[[args,expected]]'} }, ['behavior', 'test'])
const method = object({ id: text, purpose: text, output: text, sideEffects: { anyOf: [text, { const: false }] },
  planned: { type:'boolean' }, cleanup: { type: 'string' }, cleanupNote: text },
  ['id', 'purpose', 'output', 'sideEffects'])
export const projectTools = [
  tool('task_assets', '查资产',
    { binding, query: text, id: text, offset:{type:'integer',minimum:0}, limit:{type:'integer',minimum:1,maximum:100} }, ['binding'], true),
  tool('task_start', '建任务(只读验收)',
    { binding, title: text, readOnly:{type:'boolean'}, files: strings, checks: { type: 'array', items: check }, methods: { type: 'array', items: method } },
    ['binding', 'title', 'files', 'checks']),
  tool('task_get', '读任务', { binding, id: text, ifNoneMatch }, ['binding'], true),
  tool('task_verify', '验收',
    { ...taskRef, reuseRunId:text, requestId:{type:'string',minLength:1,maxLength:100} }, ['binding']),
  { ...tool('project_overview', '总览', { binding, ifNoneMatch, refresh:{type:'boolean'} }, [], true),
    _meta: {
      ui: { resourceUri, surface: 'project', visibility: ['model', 'app'] },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '测试门禁' },
          { type: 'global', title: '测试门禁' },
        ],
      },
    } },
  tool('settings_get', '查配置', { binding }, ['binding'], true),
  tool('settings_update', '改配置',
    { ...write, patch: object(patchFields) }, ['binding', 'revision', 'operationId', 'patch']),
  tool('settings_revert', '撤销', { ...write, changeId: { type: 'string' } },
    ['binding', 'revision', 'operationId', 'changeId']),
  tool('runs_list', '查运行', { binding, offset: { type: 'integer' }, limit: { type: 'integer' },
    module: { type: 'string' }, from: { type: 'integer' }, until: { type: 'integer' },
    decision: { enum: ['pass', 'block', 'unevaluated'] }, reason: { type: 'string' }, sessionOnly: { type: 'boolean' }, unreviewed: {type:'boolean'} }, ['binding'], true),
  tool('run_detail', '详情', { binding, id: { type: 'string' } }, ['binding', 'id'], true),
  tool('project_run', '运行',
    { binding, requestId:text, feedbackOnly:{type:'boolean'}, delivery:{type:'boolean'} }, ['binding']),
  tool('baseline_prepare', '基线',
    { binding, requestId:text, requirement: text, fromHead: { type: 'boolean' }, background: { type: 'boolean' }, advance: { type: 'boolean' }, files: strings, reason: text }, ['binding']),
  tool('run_review', '复核',
    { binding, id: { type: 'string' }, verdict: { enum: ['confirmed', 'false-block', 'missed', 'false-green'] },
      note: { type: 'string', maxLength: 500 } }, ['binding', 'id', 'verdict']),
  tool('project_resume', '复验',
    { binding, id: { type: 'string' } }, ['binding', 'id']),
  tool('gate_model', '模型', {
    binding, action: { enum: ['get', 'configure', 'test_connection', 'analyze', 'reset_health'] },
    scope: { enum: ['project', 'global'] }, inherit: strings, enabled: { type: 'boolean' },
    provider: { enum: ['openai-compatible', 'anthropic', 'gemini', 'custom-bearer'] },
    authMode: { enum: ['api-key', 'env', 'authorized-host'] },
    baseUrl: text, model: text, apiKey: text, apiKeyEnv: text, clearApiKey: { type: 'boolean' }, copySecretFrom: { enum: ['project', 'global'] },
    reasoningEffort: { enum: ['', 'low', 'medium', 'high'] },
    excludePaths: strings,
    maxCallsPerDay: { type: 'integer' }, timeoutMs: { type: 'integer' }, maxOutputTokens: { type: 'integer' }, maxInputChars: { type: 'integer' },
    runId: text, prompt: text,
  }, ['binding', 'action']),
]

export const projectAppTools = [
  { ...tool('project_reset', '重置当前项目的保护基线、绿史、脏标记与抖动隔离区。', { binding }, ['binding']),
    _meta: { ui: { visibility: ['app'] } } },
  { ...tool('modules_manage', '管理技能启停/导入/卸载、用例查看、基线历史与插件增量更新。', {
    binding, id: text,
    action: { enum: ['get', 'skill_enable', 'skill_disable', 'skill_uninstall', 'skill_preset', 'skill_review', 'skill_import', 'check_update', 'apply_update', 'channel_info', 'baseline_history', 'baseline_detail', 'test_cases', 'test_case_detail', 'run_progress', 'cancel_run'] },
    scope: { enum: ['project', 'global'] }, channel: { enum: ['stable'] }, planToken: text,
    name: text, file: text, tier: { enum: ['project', 'global', 'builtin'] }, preset: { enum: ['all', 'backend', 'core'] },
    content: text, contract: { type: 'object' }, sourceLabel: text, tag: text,
  }, ['binding', 'action']),
    _meta: { ui: { visibility: ['app'] } } },
  { ...tool('qa_assist', '执行失败归因、覆盖盲区提示与运行复核建议（均含本地确定性兜底）。', {
    binding,
    action: { enum: ['status', 'diagnose', 'refresh_blind_spots', 'consume_brief', 'dismiss_brief', 'suggest_review', 'bulk_review', 'summarize_runs'] },
    runId: text,
  }, ['binding', 'action']),
    _meta: { ui: { visibility: ['app'] } } },
]
