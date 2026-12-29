import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpProject, cleanup } from '../harness/project.mjs'
import { createProjectService } from '../../e2e-suite/mcp/project.mjs'
import { markEdit, runGate, stateFor } from '../../e2e-suite/lib/gate-core.mjs'
import { settingsFor, projectDir } from '../../e2e-suite/lib/project-store.mjs'

const pkg = JSON.stringify({ scripts: { test: 'node --test' } })
const hook = fileURLToPath(new URL('../../e2e-suite/hooks/gate-hook.mjs', import.meta.url))

function connect(root, session) {
  const service = createProjectService(session)
  service.bind([root])
  const overview = () => service.call('project_overview')
  const { binding } = overview().project
  const call = (name, args = {}) => service.call(name, { binding, ...args })
  const update = (patch, scope = 'project') => call('settings_update', {
    revision: overview().revision, operationId: randomUUID(), scope, patch,
  })
  return { overview, call, update }
}

test('项目设置跨进程持久化，仅支持 global 与 project 两层作用域', () => {
  const a = tmpProject(), b = tmpProject()
  try {
    const first = connect(a, 'one')
    const second = connect(a, 'two')
    first.update({ foregroundBudgetMs: 600000 })
    assert.equal(connect(b).overview().values.foregroundBudgetMs, 1200000)
    assert.equal(second.overview().values.foregroundBudgetMs, 600000)
    assert.throws(() => second.update({ foregroundBudgetMs: 15000 }, 'session'), /作用域/)
    assert.throws(() => second.update({ foregroundBudgetMs: 15000 }, 'once'), /作用域/)
    const child = spawnSync(process.execPath, ['--input-type=module', '-e',
      "import {settingsFor} from './e2e-suite/lib/project-store.mjs'; console.log(settingsFor(process.argv[1]).values.foregroundBudgetMs)", a],
    { encoding: 'utf8' })
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout.trim(), '600000')
    assert.deepEqual(fs.readdirSync(a), [])
  } finally { cleanup(a); cleanup(b) }
})

test('校验失败与旧版本写入不改变配置，重试同一操作只产生一条记录', () => {
  const root = tmpProject()
  try {
    const { overview, call, update } = connect(root)
    assert.throws(() => update({ gateMode: 'manual' }), /gateMode/)
    assert.throws(() => update({ foregroundBudgetMs: 0 }), /foregroundBudgetMs/)
    assert.throws(() => update({ injected: true }), /未知/)
    assert.throws(() => update({ level: 5 }), /未知/)
    const data = { revision: overview().revision, patch: { gateMode: 'strict' }, operationId: randomUUID() }
    const saved = call('settings_update', data)
    assert.equal(saved.capabilities.mode, 'strict')
    assert.equal(saved.capabilities.automatic, false)
    fs.writeFileSync(path.join(root, 'package.json'), pkg)
    assert.equal(overview().capabilities.automatic, true)
    assert.equal(saved.values.gateMode, 'strict')
    assert.equal(saved.change.id, call('settings_update', data).change.id)
    assert.equal(overview().changes.project.length, 1)
    assert.throws(() => call('settings_update', { ...data, patch: { gateMode: 'standard' } }), /操作 ID/)
    assert.throws(() => call('settings_update', { ...data, operationId: randomUUID() }), /已变化/)
    assert.equal(update({ gateMode: null }).sources.gateMode, 'defaults')
  } finally { cleanup(root) }
})

test('全局、共享、项目按字段继承，跨项目的历史详情不可读取', () => {
  const a = tmpProject({ '.e2e-suite/config.json': JSON.stringify({ schemaVersion: 1, gate: { gateMode: 'standard' } }) })
  const b = tmpProject()
  try {
    const first = connect(a, 'a1'), other = connect(b)
    const global = first.update({ gateMode: 'strict' }, 'global')
    assert.equal(global.values.gateMode, 'standard')
    assert.equal(other.overview().values.gateMode, 'strict')
    first.update({ gateMode: 'smart' })
    const plan = { runner: 'fake', test: { cmd: process.execPath, args: ['-e', 'console.log("TAP version 13\\nok 1 - smoke\\n1..1")'] } }
    const result = runGate(a, { force: true, session: 'a1', plan })
    assert.equal(result.policy.values.gateMode, 'smart')
    assert.equal(first.call('runs_list', { sessionOnly: true }).items.length, 1)
    assert.equal(connect(a, 'a2').call('runs_list', { sessionOnly: true }).items.length, 0)
    const detail = first.call('run_detail', { id: result.runId })
    assert.equal(detail.attempts.length, 1)
    const at = Date.parse(detail.at)
    assert.equal(first.call('runs_list', { module: '.', from: at, until: at + 1 }).items.length, 1)
    assert.equal(first.call('runs_list', { until: at }).items.length, 0)
    assert.equal(first.call('runs_list', { module: 'other' }).items.length, 0)
    assert.throws(() => first.call('runs_list', { from: at, until: at }), /时间/)
    assert.throws(() => other.call('run_detail', { id: result.runId }), /找不到/)
    assert.throws(() => other.call('run_detail', { id: '../config' }), /无效/)
    first.update({ gateMode: null }, 'global')
    assert.equal(first.update({ gateMode: null }).sources.gateMode, 'shared')
  } finally { cleanup(a); cleanup(b) }
})

test('收工 Hook 常开，严格模式拦截首次失败且保留历史快照', () => {
  const root = tmpProject({ 'package.json': pkg,
    'bad.test.mjs': "import test from 'node:test'; test('fail',()=>{throw Error('regression')})" })
  try {
    const { update, call, overview } = connect(root, 'host')
    const stop = () => spawnSync(process.execPath, [hook], { cwd: root, encoding: 'utf8',
      env: { ...process.env, ZCODE_PROJECT_DIR: root, TEST_GATE_SKIP: '0' },
      input: JSON.stringify({ hook_event_name: 'Stop', cwd: root, session_id: 'host' }) })
    markEdit(root, 'bad.test.mjs')
    update({ gateMode: 'strict' })
    const checked = stop()
    assert.equal(checked.status, 2, checked.stderr)
    const last = overview().lastRun
    assert.equal(last.reason, 'strict-failures')
    assert.equal(fs.existsSync(stateFor(root).baselinePath), false)
    update({ gateMode: 'standard' })
    const stored = call('run_detail', { id: last.id })
    assert.equal(stored.policy.values.gateMode, 'strict')
    assert.deepEqual(stored.failing, ['fail'])
    assert.equal(stored.trigger, 'stop')
  } finally { cleanup(root) }
})

test('只读总览无写入，超出预算不能建立绿史', () => {
  const root = tmpProject({ 'package.json': pkg, 'ok.test.mjs': "import test from 'node:test'; test('ok',()=>{})" })
  try {
    const { update, call } = connect(root)
    assert.equal(fs.existsSync(projectDir(root)), false)
    update({ foregroundBudgetMs: 50 })
    const result = runGate(root, { force: true, plan: {
      runner: 'fake', test: { cmd: process.execPath, args: ['-e', 'setTimeout(()=>{},3000)'] },
    } })
    assert.equal(result.reason, 'test-timeout')
    assert.equal(result.decision, 'unevaluated')
    assert.equal(fs.existsSync(stateFor(root).everGreenPath), false)
    update({ foregroundBudgetMs: 20000 })
    const manual = call('project_run', {})
    assert.equal(manual.reason, 'green', JSON.stringify(manual))
    const page = call('runs_list', { limit: 1 })
    assert.equal(page.items[0].id, manual.runId)
    assert.equal(call('runs_list', { offset: page.next }).items[0].id, result.runId)
    assert.equal(call('runs_list', { decision: 'unevaluated' }).items.length, 1)
  } finally { cleanup(root) }
})

test('共享配置无效时拒绝静默覆盖，已保存项目值保持可恢复', () => {
  const root = tmpProject({ '.e2e-suite/config.json': '{"schemaVersion":1}' })
  try {
    const file = path.join(root, '.e2e-suite/config.json')
    connect(root).update({ gateMode: 'standard' })
    fs.writeFileSync(file, '{"schemaVersion":99}')
    assert.throws(() => settingsFor(root), /schemaVersion/)
    assert.equal(runGate(root, { force: true }).decision, 'unevaluated')
    fs.writeFileSync(file, '{"schemaVersion":1}')
    assert.equal(settingsFor(root).values.gateMode, 'standard')
  } finally { cleanup(root) }
})
