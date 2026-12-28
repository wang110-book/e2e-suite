#!/usr/bin/env node
// Native Antigravity hooks run in the plugin directory, not the workspace.
import fs from 'node:fs'
import path from 'node:path'

const writes = new Set(['write_file','edit_file','write_to_file','replace_file_content','multi_replace_file_content'])
const completed = new Set(['NO_TOOL_CALL','TERMINAL_STEP_TYPE'])
const HUMAN_DECISION_REASONS = new Set(['frozen-test', 'assertion-review', 'runner-changed', 'expectation-conflict'])
const isCleanHumanDecision = f =>
  Boolean(f && HUMAN_DECISION_REASONS.has(f.reason) && f.testResult !== 'failed' && !(Array.isArray(f.failing) && f.failing.length > 0))
const warn = message => process.stderr.write('[test-gate] '+message+'\n')

function localPath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\0\r\n]/.test(value)) return
  try { return fs.realpathSync.native(value) } catch { return undefined }
}

function statSafe(p) {
  try { return fs.statSync(p) } catch { return null }
}

function inside(root, target) {
  const rel = path.relative(root,target)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+path.sep)
}

async function onEdit(input, roots, session) {
  const call = input.toolCall
  if (!writes.has(call?.name)) return
  const file = call.args?.Path ?? call.args?.TargetFile
  if (typeof file !== 'string' || !file) return
  const cwd = localPath(input.cwd)
  if (!path.isAbsolute(file) && (!cwd || !roots.some(root=>inside(root,cwd)))) return
  const target = localPath(path.isAbsolute(file) ? file : path.resolve(cwd,file))
  if (!target || !statSafe(target)?.isFile()) return
  const root = roots.find(dir=>inside(dir,target))
  if (!root) return
  const [{ settingsFor }, { markEdit }, { ensureAutoBaseline }] = await Promise.all([
    import('../lib/project-store.mjs'),
    import('../lib/gate-core.mjs'),
    import('../lib/auto-baseline.mjs'),
  ])
  const {values} = settingsFor(root,session)
  if (!values.level) return
  const {nsWarning, hygieneWarnings} = markEdit(root,target)
  if (nsWarning && values.namespaceWarnings) warn(nsWarning.msg+' '+nsWarning.fix)
  if (values.namespaceWarnings && Array.isArray(hygieneWarnings)) {
    for (const w of hygieneWarnings) warn('[hygiene] '+w.msg+' '+w.fix)
  }
  if (values.autoBaseline !== false) {
    try { ensureAutoBaseline(root, { session }) } catch {}
  }
}

async function check(root, session) {
  const { log, runGate, stateFor, shouldBlockFakeGreen } = await import('../lib/gate-core.mjs')
  const st = stateFor(root)
  if (process.env.TEST_GATE_SKIP === '1') {
    fs.rmSync(st.markerPath,{force:true})
    log(st,'SKIP env — 跳过一次')
    return
  }
  const [{ finishManaged }, { settingsFor }, { ensureAutoBaseline }] = await Promise.all([
    import('../lib/managed.mjs'),
    import('../lib/project-store.mjs'),
    import('../lib/auto-baseline.mjs'),
  ])
  const hadMarker = fs.existsSync(st.markerPath)
  const result = finishManaged(root,root,session) || runGate(root,{workspace:root,session,allowBackgroundHandoff:true})
  const {values} = settingsFor(root,session)
  if (values.level > 0 && values.autoBaseline !== false) {
    try { ensureAutoBaseline(root, { session }) } catch {}
  }
  for (const w of result.nsWarnings || []) {
    warn(`[namespace] ${w.msg} ${w.fix}`)
  }
  for (const w of result.redundancyWarnings || []) {
    warn(`[hygiene] ${w.msg} ${w.fix}`)
  }
  const highCoupling = [
    ...(result.couplingMetrics?.testFanIn || []).filter(x => x.high).map(x => `${x.file}(依赖${x.depCount})`),
    ...(result.couplingMetrics?.sourceBlast || []).filter(x => x.high).map(x => `${x.file}(波及${x.affectedTests}/${x.totalTests})`),
  ]
  if (highCoupling.length) {
    warn(`[coupling] 高耦合/大爆炸半径提示：${highCoupling.slice(0, 3).join('、')}`)
  }
  if (result.reason === 'run-in-progress') {
    return
  }
  if (result.reason === 'deferred-full-run') {
    warn(result.messages?.[0] || '本次改动影响面较广，日常编辑已暂缓自动全量；提交前或手动运行将执行完整测试。')
    return
  }
  if (result.reason === 'background-handoff') {
    log(st,'Antigravity 移交原生后台任务卡执行全量测试')
    return result
  }
  if (result.decision === 'unevaluated' && shouldBlockFakeGreen(result.reason, values)) {
    log(st,'Antigravity 收工检查拦截假绿 '+result.reason)
    return result
  }
  if (result.decision === 'unevaluated' && !result.duplicate) {
    warn(result.pending && result.nextAction?.ids ? result.messages.at(-1) :
      '本次收工检查未完成（'+result.reason+'），请在测试门禁面板核对。')
  }
  if (result.decision === 'block') {
    if (result.duplicate && isCleanHumanDecision(result) && !hadMarker) {
      warn('上次检查仍存在待确认项（'+result.reason+'），本轮无新改动，已跳过重复阻塞。')
      return
    }
    log(st,'Antigravity 收工检查拦截 '+result.reason)
    return result
  }
}

async function handle(input) {
  const stop = input.hookEventName === 'Stop'
  const reply = stop ? {decision:'stop'} : {}
  if ((!stop && input.hookEventName !== 'PostToolUse') || input.error) return reply
  if (!stop && !writes.has(input.toolCall?.name)) return reply
  if (stop && (input.fullyIdle !== true || !completed.has(input.terminationReason) ||
      (input.rootConversationId && input.rootConversationId !== input.conversationId))) return reply
  if (!Array.isArray(input.workspacePaths)) return reply
  const roots = [...new Set(input.workspacePaths.map(localPath).filter(root=>
    root && root !== path.parse(root).root && statSafe(root)?.isDirectory()))].sort((a,b)=>b.length-a.length)
  if (!roots.length) return reply
  const { hostSession } = await import('../lib/project-store.mjs')
  const conversation = input.rootConversationId || input.conversationId
  const session = hostSession() || (typeof conversation === 'string' && conversation ? conversation : undefined)
  if (!stop) {
    await onEdit(input,roots,session)
    return reply
  }
  // Each mounted root keeps its own settings, baseline and history. The gate
  // checks native edit markers and Git changes before it launches any tests.
  const failures = []
  for (const root of roots) {
    try {
      const failure = await check(root,session)
      if (failure) failures.push(failure)
    } catch (e) {
      warn('收工检查异常，本次未验证。'+e.message)
    }
  }
  if (!failures.length) return reply
  if (input.continuationActive || input.executionNum > 0) {
    warn('复验仍有失败，已停止自动续跑。请查看测试门禁记录。')
    return reply
  }
  // The reason is injected into the model as a system message. Do not
  // interpolate untrusted test output, file names, or user-provided text.
  const handoff = failures.find(f => f.reason === 'background-handoff' && f.handoff?.cliPath && f.handoff?.projectRoot)
  if (handoff && failures.length === 1) {
    const cli = handoff.handoff.cliPath
    const targetRoot = handoff.handoff.projectRoot
    const est = handoff.handoff.estimatedSec ? `（预计约 ${handoff.handoff.estimatedSec} 秒）` : ''
    return {
      decision: 'continue',
      reason: `e2e-suite 检测到本次需要运行完整测试${est}，为避免阻塞对话结束，请立刻调用 run_command（设置 WaitMsBeforeAsync: 500，IsDaemon: false）执行以下命令将其挂载到会话原生后台任务卡（用户可查看进度并点击终止）：\nnode "${cli}" run "${targetRoot}" --full --stream\n启动后用一句话告知用户后台测试已启动即可立即结束本轮，不要轮询等待。`,
    }
  }
  const ids = failures.map(f=>f.runId).filter(id=>/^\d{13}-[a-f0-9-]{36}$/.test(id)).slice(0,5)
  const humanFailures = failures.filter(isCleanHumanDecision)
  const codeFailures = failures.filter(f => !isCleanHumanDecision(f))
  const suffix = ids.length ? '运行记录 '+ids.join('、') : ''
  let reason
  if (humanFailures.length && !codeFailures.length) {
    const reasonTags = [...new Set(humanFailures.map(f => f.reason))]
    reason = 'e2e-suite 收工检查未通过（'+reasonTags.join('/')+'，需用户确认）。无需调用专用弹窗工具：若上下文已明确或用 run_detail 读取了 nextAction.askPrompt，请用大白话灵活组织问题与选项，优先通过宿主原生提问弹窗（如 ask_question / AskUserQuestion）让用户点选（无弹窗工具时改用简洁文字选项），不要自行覆盖保护基线。'+suffix
  } else if (humanFailures.length && codeFailures.length) {
    const reasonTags = [...new Set(humanFailures.map(f => f.reason))]
    reason = 'e2e-suite 收工检查未通过。请先核对并修复代码或测试失败记录并复验；另涉及需用户确认项（'+reasonTags.join('/')+'），待失败排除后再向用户确认，不要自行覆盖保护基线。'+suffix
  } else {
    reason = 'e2e-suite 收工检查未通过。请核对失败记录，在原任务范围内处理并复验。无法解决时向用户说明，不能宣称通过。'+suffix
  }
  return {decision:'continue',reason}
}

const MAX_STDIN_BYTES = 4 * 1024 * 1024
let response = {}
try {
  let raw = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    raw += chunk
    if (Buffer.byteLength(raw, 'utf8') > MAX_STDIN_BYTES) throw Error('事件输入超出上限')
  }
  response = await handle(JSON.parse(raw))
} catch (e) {
  warn('无法处理收工事件，本次未验证。'+e.message)
}
process.stdout.write(JSON.stringify(response)+'\n')
