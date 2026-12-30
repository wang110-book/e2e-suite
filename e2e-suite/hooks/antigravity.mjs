#!/usr/bin/env node
// Native Antigravity hooks run in the plugin directory, not the workspace.
import fs from 'node:fs'
import path from 'node:path'

const writes = new Set(['write_file','edit_file','write_to_file','replace_file_content','multi_replace_file_content'])
const completed = new Set(['NO_TOOL_CALL','TERMINAL_STEP_TYPE'])
const HUMAN_DECISION_REASONS = new Set(['frozen-test', 'assertion-review', 'coverage-reduced', 'runner-changed', 'expectation-conflict'])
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

const NOTICE_TTL_MS = 15 * 60 * 1000
const MAX_NOTICES_PER_CONV = 6

async function queueNotices(root, conversationId, items) {
  if (!conversationId || !Array.isArray(items) || !items.length) return
  try {
    const { stateFor } = await import('../lib/store-primitives.mjs')
    const st = stateFor(root)
    const file = path.join(st.stateDir, 'pending-notices.json')
    const now = Date.now()
    let data = {}
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
    } catch {}
    for (const key of Object.keys(data)) {
      const list = Array.isArray(data[key]) ? data[key].filter(x => x && typeof x === 'object' && now - (Number(x.at) || 0) <= NOTICE_TTL_MS) : []
      if (list.length) data[key] = list
      else delete data[key]
    }
    const existing = Array.isArray(data[conversationId]) ? data[conversationId] : []
    const seen = new Set(existing.map(x => `${x.code || ''}|${x.file || ''}`))
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const code = String(item.code || 'hygiene')
      const rel = String(item.file || '')
      const sig = `${code}|${rel}`
      if (seen.has(sig)) continue
      seen.add(sig)
      existing.push({
        code,
        file: rel,
        msg: String(item.msg || '').slice(0, 240),
        fix: String(item.fix || '').slice(0, 240),
        at: now,
      })
    }
    data[conversationId] = existing.slice(-MAX_NOTICES_PER_CONV)
    const { atomicWriteJson } = await import('../lib/store-primitives.mjs')
    atomicWriteJson(file, data, { mode: 0o600 })
  } catch {}
}

async function drainNotices(roots, conversationId) {
  if (!conversationId || !roots.length) return []
  const out = []
  try {
    const { stateFor, atomicWriteJson } = await import('../lib/store-primitives.mjs')
    const now = Date.now()
    for (const root of roots) {
      try {
        const st = stateFor(root)
        const file = path.join(st.stateDir, 'pending-notices.json')
        if (!fs.existsSync(file)) continue
        let data = {}
        try {
          const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
        } catch { continue }
        let changed = false
        for (const key of Object.keys(data)) {
          const orig = Array.isArray(data[key]) ? data[key] : []
          const fresh = orig.filter(x => x && typeof x === 'object' && now - (Number(x.at) || 0) <= NOTICE_TTL_MS)
          if (fresh.length !== orig.length) changed = true
          if (key === conversationId) {
            for (const x of fresh) {
              if (x.msg) out.push(`- [${x.code || 'hygiene'}] ${x.msg}${x.fix ? ' ' + x.fix : ''}`)
            }
            delete data[key]
            changed = true
          } else if (fresh.length) {
            data[key] = fresh
          } else {
            delete data[key]
            changed = true
          }
        }
        if (changed) {
          if (Object.keys(data).length === 0) {
            try { fs.unlinkSync(file) } catch {}
          } else {
            atomicWriteJson(file, data, { mode: 0o600 })
          }
        }
      } catch {}
    }
  } catch {}
  return out.slice(0, MAX_NOTICES_PER_CONV)
}

async function onEdit(input, roots, session, conversation) {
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
    import('../lib/gate-state.mjs'),
    import('../lib/auto-baseline.mjs'),
  ])
  const {values} = settingsFor(root,session)
  const {nsWarning, hygieneWarnings} = markEdit(root,target)
  const collected = []
  if (nsWarning && values.namespaceWarnings) {
    warn(nsWarning.msg+' '+nsWarning.fix)
    collected.push({ code: nsWarning.code || 'namespace', file: nsWarning.file || '', msg: nsWarning.msg, fix: nsWarning.fix })
  }
  if (values.namespaceWarnings !== false && Array.isArray(hygieneWarnings)) {
    for (const w of hygieneWarnings) {
      warn('[hygiene] '+w.msg+' '+w.fix)
      collected.push({ code: w.code || 'hygiene', file: w.file || '', msg: w.msg, fix: w.fix })
    }
  }
  if (collected.length) await queueNotices(root, conversation, collected)
  if (values.autoBaseline !== false) {
    try { ensureAutoBaseline(root, { session }) } catch {}
  }
}

async function check(root, session, conversation = '') {
  const [{ runGate }, { log }, { stateFor }, { shouldBlockFakeGreen }] = await Promise.all([import('../lib/gate-core.mjs'), import('../lib/gate-state.mjs'), import('../lib/store-primitives.mjs'), import('../lib/gate-namespace.mjs')])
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
  if (values.autoBaseline !== false) {
    try { ensureAutoBaseline(root, { session }) } catch {}
  }
  for (const w of result.nsWarnings || []) {
    warn(`[namespace] ${w.msg} ${w.fix}`)
  }
  for (const w of result.hygieneWarnings || []) {
    warn(`[hygiene] ${w.msg} ${w.fix}`)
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
  if (values.namespaceWarnings !== false && conversation) {
    const stopNotices = []
    for (const w of result.hygieneWarnings || []) {
      stopNotices.push({ code: w.code || 'hygiene', file: w.file || '', msg: w.msg, fix: w.fix })
    }
    for (const w of result.redundancyWarnings || []) {
      stopNotices.push({ code: w.code || 'redundancy', file: w.file || '', msg: w.msg, fix: w.fix })
    }
    for (const x of (result.couplingMetrics?.testFanIn || []).filter(x => x.high).slice(0, 3)) {
      stopNotices.push({
        code: 'high-test-fanin',
        file: x.file || '',
        msg: `测试依赖扇入偏高：${x.file}（传递依赖 ${x.depCount} 个文件）`,
        fix: '尽量拆分共享夹具或缩小单测导入面。',
      })
    }
    for (const x of (result.couplingMetrics?.sourceBlast || []).filter(x => x.high).slice(0, 3)) {
      stopNotices.push({
        code: 'high-source-blast',
        file: x.file || '',
        msg: `源码变更爆炸半径偏大：${x.file}（波及 ${x.affectedTests}/${x.totalTests} 个测试）`,
        fix: '检查是否存在被测试广泛导入的共享超级 Hub，按需解耦。',
      })
    }
    if (stopNotices.length) await queueNotices(root, conversation, stopNotices)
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
    if (result.duplicate && !hadMarker) {
      warn('上次检查仍存在未解决项（' + result.reason + '），本轮无新改动，已跳过重复阻塞。')
      return
    }
    log(st,'Antigravity 收工检查拦截假绿 '+result.reason)
    return result
  }
  if (result.decision === 'unevaluated' && isCleanHumanDecision(result)) {
    if (result.duplicate && !hadMarker) {
      warn('上次检查仍存在待确认项（'+result.reason+'），本轮无新改动，已跳过重复阻塞。')
      return
    }
    log(st,'Antigravity 收工检查需用户确认 '+result.reason)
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
  const event = input.hookEventName
  const stop = event === 'Stop'
  const pre = event === 'PreInvocation'
  const preTool = event === 'PreToolUse'
  const reply = stop ? {decision:'stop'} : preTool ? {decision:'allow'} : {}
  if ((!stop && !pre && !preTool && event !== 'PostToolUse') || input.error) return reply
  if (!Array.isArray(input.workspacePaths)) return reply
  const roots = [...new Set(input.workspacePaths.map(localPath).filter(root=>
    root && root !== path.parse(root).root && statSafe(root)?.isDirectory()))].sort((a,b)=>b.length-a.length)
  if (!roots.length) return reply
  const conversation = input.rootConversationId || input.conversationId
  if (preTool) {
    if (input.toolCall?.name !== 'run_command') return { decision: 'allow' }
    try {
      const [{ hostSession }, { evaluateGitCommandGate }] = await Promise.all([
        import('../lib/project-store.mjs'),
        import('../lib/git-command-guard.mjs'),
      ])
      const session = hostSession() || (typeof conversation === 'string' && conversation ? conversation : undefined)
      const cmdLine = input.toolCall?.args?.CommandLine || ''
      const res = evaluateGitCommandGate(cmdLine, {
        cwd: localPath(input.cwd) || roots[0],
        workspacePaths: roots,
        session,
        host: 'antigravity',
      })
      if (res.warning) warn(res.warning)
      if (res.decision === 'deny') {
        return { decision: 'deny', reason: res.message || 'e2e-suite 提交前/推送前验证未通过。' }
      }
      return { decision: 'allow' }
    } catch (e) {
      warn('PreToolUse 门禁异常，已放行。' + (e?.message || e))
      return { decision: 'allow' }
    }
  }
  if (!stop && !pre && event === 'PostToolUse' && input.toolCall?.name === 'run_command') {
    try {
      const [{ hostSession, settingsFor }, { parseGitIntent }, { findRoot }, { maybeAutoAdvanceBaseline }] = await Promise.all([
        import('../lib/project-store.mjs'),
        import('../lib/git-command-guard.mjs'),
        import('../lib/gate-namespace.mjs'),
        import('../lib/baseline-advance.mjs'),
      ])
      const session = hostSession() || (typeof conversation === 'string' && conversation ? conversation : undefined)
      const intent = parseGitIntent(input.toolCall?.args?.CommandLine || '', {
        cwd: localPath(input.cwd) || roots[0],
        workspacePaths: roots,
      })
      if (intent.matched && intent.action === 'commit' && !intent.dryRun) {
        const projectRoot = findRoot(intent.targetDir)
        const { values } = settingsFor(projectRoot, session)
        maybeAutoAdvanceBaseline(projectRoot, { session, gateMode: values.gateMode || 'smart' })
      }
    } catch {}
    return {}
  }
  if (!stop && !pre && !writes.has(input.toolCall?.name)) return reply
  if (stop && (input.fullyIdle !== true || !completed.has(input.terminationReason) ||
      (input.rootConversationId && input.rootConversationId !== input.conversationId))) return reply
  if (pre) {
    const convKey = typeof conversation === 'string' && conversation ? conversation : ''
    const lines = await drainNotices(roots, convKey)
    if (!lines.length) return {}
    return {
      injectSteps: [{
        systemMessage: {
          systemMessage: '[e2e-suite 测试卫生建议（仅提示不拦截）]\n' + lines.join('\n'),
        },
      }],
    }
  }
  const { hostSession } = await import('../lib/project-store.mjs')
  const session = hostSession() || (typeof conversation === 'string' && conversation ? conversation : undefined)
  if (!stop) {
    await onEdit(input,roots,session,typeof conversation === 'string' && conversation ? conversation : '')
    return reply
  }
  // Each mounted root keeps its own settings, baseline and history. The gate
  // checks native edit markers and Git changes before it launches any tests.
  const convKey = typeof conversation === 'string' && conversation ? conversation : ''
  const failures = []
  for (const root of roots) {
    try {
      const failure = await check(root,session,convKey)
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
