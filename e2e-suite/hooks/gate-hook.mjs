#!/usr/bin/env node
/**
 * gate-hook — 薄壳：ZCode hook 事件 → lib/gate-core 判定。
 * PostToolUse(Edit|Write 等) → 记脏；Stop → 把关，红/回归/新增失败 exit 2 打回。
 */
import fs from 'node:fs'
import path from 'node:path'

const MAX_STDIN_BYTES = 4 * 1024 * 1024
const HUMAN_DECISION_REASONS = new Set(['frozen-test', 'assertion-review', 'coverage-reduced', 'runner-changed', 'expectation-conflict'])
const HUMAN_DECISION_HINT = '[test-gate] 该拦截涉及受保护测试或基线/入口变更，需用户确认：无需调用专用弹窗工具，请结合上下文（可参考 run_detail 中的 nextAction.askPrompt 模板灵活改写）用大白话说明差异，优先调用宿主原生提问弹窗（ask_question / AskUserQuestion）给出选项让用户点选；无弹窗工具时退回文字选项，不要自行覆盖保护基线。\n'
const HUMAN_DECISION_REPEAT_HINT = '[test-gate] 仍需用户确认：请通过 ask_question / AskUserQuestion（或简洁文字选项）请用户拍板，勿自行覆盖保护基线。\n'
const isCleanHumanDecision = r =>
  Boolean(r && HUMAN_DECISION_REASONS.has(r.reason) && r.testResult !== 'failed' && !(Array.isArray(r.failing) && r.failing.length > 0))
try {
  let raw = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    raw += chunk
    if (Buffer.byteLength(raw, 'utf8') > MAX_STDIN_BYTES) {
      process.stderr.write('[test-gate] ⚠ hook 输入超出上限，本次跳过检查\n')
      process.exit(0)
    }
  }
  let input = {}
  try { input = JSON.parse(raw || '{}') } catch {}
  const event = input.hook_event_name || input.hookEventName || ''
  if (event !== 'PreToolUse' && event !== 'PostToolUse' && event !== 'Stop') process.exit(0)
  if (event === 'PreToolUse') {
    const cmdLine = input?.tool_input?.command || ''
    if (!cmdLine) process.exit(0)
    try {
      const [{ hostSession }, { evaluateGitCommandGate }] = await Promise.all([
        import('../lib/store-primitives.mjs'),
        import('../lib/git-command-guard.mjs'),
      ])
      const cwd = input.cwd || process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd()
      const workspace = process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || cwd
      const session = hostSession() || input.session_id || input.sessionId
      const res = evaluateGitCommandGate(cmdLine, {
        cwd,
        workspacePaths: [workspace],
        session,
        host: 'zcode',
      })
      if (res.warning) process.stderr.write(`[test-gate] ${res.warning}\n`)
      if (res.decision === 'deny') {
        process.stderr.write((res.message || '[test-gate] 提交前/推送前验证未通过。') + '\n')
        process.exit(2)
      }
    } catch (e) {
      process.stderr.write(`[test-gate] PreToolUse 门禁异常，已放行：${e?.message || e}\n`)
    }
    process.exit(0)
  }
  if (event === 'PostToolUse') {
    if (input.error || input.tool_response?.is_error) process.exit(0)
    if (input?.tool_input?.command && !(input?.tool_input?.file_path || input?.tool_input?.notebook_path)) {
      try {
        const [{ hostSession, settingsFor }, { parseGitIntent }, { findRoot }, { maybeAutoAdvanceBaseline }] = await Promise.all([
          import('../lib/project-store.mjs'),
          import('../lib/git-command-guard.mjs'),
          import('../lib/gate-namespace.mjs'),
          import('../lib/baseline-advance.mjs'),
        ])
        const cwd = input.cwd || process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd()
        const workspace = process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || cwd
        const session = hostSession() || input.session_id || input.sessionId
        const intent = parseGitIntent(input.tool_input.command, { cwd, workspacePaths: [workspace] })
        if (intent.matched && intent.action === 'commit' && !intent.dryRun) {
          const projectRoot = findRoot(intent.targetDir)
          const { values } = settingsFor(projectRoot, session)
          maybeAutoAdvanceBaseline(projectRoot, { session, gateMode: values.gateMode || 'smart' })
        }
      } catch {}
      process.exit(0)
    }
    const fp = input?.tool_input?.file_path || input?.tool_input?.notebook_path || ''
    if (!fp) process.exit(0)
    try {
      const [{ hostSession, settingsFor }, { findRoot }, { markEdit }, { ensureAutoBaseline }] = await Promise.all([
        import('../lib/project-store.mjs'),
        import('../lib/gate-namespace.mjs'),
        import('../lib/gate-state.mjs'),
        import('../lib/auto-baseline.mjs'),
      ])
      const projectRoot = findRoot(input.cwd || process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd())
      const workspace = process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || projectRoot
      const session = hostSession() || input.session_id || input.sessionId
      const { values } = settingsFor(workspace, session)
      const r = markEdit(projectRoot, path.resolve(input.cwd || projectRoot, fp))
      // 写时提醒：测试文件放错位置/命名不符发现规则时立刻反馈（不拦截，STDERR 供 agent 看到）
      if (values.namespaceWarnings && r?.nsWarning) {
        process.stderr.write(`[test-gate][namespace] ${r.nsWarning.msg}\n  → ${r.nsWarning.fix}\n`)
      }
      if (values.namespaceWarnings && Array.isArray(r?.hygieneWarnings)) {
        for (const w of r.hygieneWarnings) {
          process.stderr.write(`[test-gate][hygiene] ${w.msg}\n  → ${w.fix}\n`)
        }
      }
      if (values.autoBaseline !== false) {
        try { ensureAutoBaseline(projectRoot, { session }) } catch {}
      }
    } catch (e) {
      // 写时记脏失败不能影响工具调用本身
      process.stderr.write(`[test-gate] 写时检查失败：${e?.message || e}\n`)
    }
    process.exit(0)
  }

  if (event === 'Stop') {
    const [{ findRoot, shouldBlockFakeGreen }, { runGate }, { log }, { stateFor }] = await Promise.all([
      import('../lib/gate-namespace.mjs'),
      import('../lib/gate-core.mjs'),
      import('../lib/gate-state.mjs'),
      import('../lib/store-primitives.mjs'),
    ])
    const projectRoot = findRoot(input.cwd || process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd())
    const st = stateFor(projectRoot)
    if (process.env.TEST_GATE_SKIP === '1') {
      try { fs.unlinkSync(st.markerPath) } catch {}
      log(st, 'SKIP env — 跳过一次')
      process.exit(0)
    }
    const [{ hostSession, settingsFor }, { ensureAutoBaseline }, { finishManaged }] = await Promise.all([
      import('../lib/project-store.mjs'),
      import('../lib/auto-baseline.mjs'),
      import('../lib/managed.mjs'),
    ])
    const workspace = process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || projectRoot
    const session = hostSession() || input.session_id || input.sessionId
    const hadMarker = fs.existsSync(st.markerPath)
    // 门禁自身崩溃绝不能变成会话阻塞（"门禁坏了不卡人"）：未捕获异常按 unevaluated 处理。
    let r
    try {
      r = finishManaged(projectRoot,workspace,session,input.event_id) || runGate(projectRoot, { workspace, session, allowBackgroundHandoff: true })
    } catch (e) {
      try { log(st, `门禁异常 — ${e?.stack || e}`) } catch {}
      process.stderr.write(`[test-gate] ⚠ 本次门禁无法评估（内部异常：${e?.message || e}）——未通过把关，请手动确认测试状态\n`)
      process.exit(0)
    }
    let policyValues = {}
    try { policyValues = settingsFor(workspace, session).values || {} } catch {}
    if (policyValues.autoBaseline !== false) {
      try {
        const ab = ensureAutoBaseline(projectRoot, { session })
        if (ab?.triggered) {
          process.stderr.write('[test-gate] 正在后台基于干净 HEAD 自动建立保护基线（不影响当前未提交改动）…\n')
        }
      } catch {}
    }
    if (r.reason === 'run-in-progress') {
      process.stderr.write('[test-gate] 当前改动的测试已在后台运行中，本次跳过重复启动。\n')
      process.exit(0)
    }
    if (r.reason === 'deferred-full-run') {
      process.stderr.write(`[test-gate] ${r.messages?.[0] || '本次改动影响面较广，日常编辑已暂缓自动全量；提交前或手动运行将执行完整测试。'}\n`)
      process.exit(0)
    }
    if (r.reason === 'background-handoff' && r.handoff?.cliPath && r.handoff?.projectRoot) {
      const cli = r.handoff.cliPath
      const targetRoot = r.handoff.projectRoot
      const est = r.handoff.estimatedSec ? `（预计约 ${r.handoff.estimatedSec} 秒）` : ''
      process.stderr.write(`[test-gate] 本次需要运行完整测试${est}，为避免阻塞会话结束，请用原生后台命令工具（如 Bash run_in_background: true）执行：\nnode "${cli}" run "${targetRoot}" --full --stream\n启动后用一句话告知用户并结束本轮，不要轮询等待。\n`)
      process.exit(2)
    }
    const fakeGreenBlock = r.decision === 'unevaluated' && shouldBlockFakeGreen(r.reason, policyValues)
    const humanConfirmBlock = r.decision === 'unevaluated' && isCleanHumanDecision(r)
    if (r.duplicate && !hadMarker && (fakeGreenBlock || humanConfirmBlock)) {
      process.stderr.write(`[test-gate] 上次检查仍存在未解决项（${r.reason}），本轮无新改动，已跳过重复阻塞。\n`)
      process.exit(0)
    }
    if (r.repeatOf) {
      const hardBlock = r.decision === 'block' || fakeGreenBlock || humanConfirmBlock
      process.stderr.write(`[test-gate] 重复问题（${r.reason}）· ${hardBlock ? '仍拦截' : r.pending ? '未通过验证' : '仍有已知失败'}，详见运行记录 ${r.runId}\n`)
      if (fakeGreenBlock) process.stderr.write('[test-gate] 严格模式禁止未执行测试或缺少有效汇总的假绿放行，请修复测试命令或补齐测试后再试。\n')
      if (hardBlock && isCleanHumanDecision(r)) process.stderr.write(HUMAN_DECISION_REPEAT_HINT)
      process.exit(hardBlock ? 2 : 0)
    }
    for (const m of r.messages || []) process.stderr.write(`[test-gate] ${m}\n`)
    for (const w of r.nsWarnings || []) {
      process.stderr.write(`[test-gate][namespace] ${w.msg}\n  → ${w.fix}\n`)
    }
    for (const w of r.hygieneWarnings || []) {
      process.stderr.write(`[test-gate][hygiene] ${w.msg}\n  → ${w.fix}\n`)
    }
    for (const w of r.redundancyWarnings || []) {
      process.stderr.write(`[test-gate][hygiene] ${w.msg}\n  → ${w.fix}\n`)
    }
    const highCoupling = [
      ...(r.couplingMetrics?.testFanIn || []).filter(x => x.high).map(x => `${x.file}(依赖${x.depCount})`),
      ...(r.couplingMetrics?.sourceBlast || []).filter(x => x.high).map(x => `${x.file}(波及${x.affectedTests}/${x.totalTests})`),
    ]
    if (highCoupling.length) {
      process.stderr.write(`[test-gate][coupling] 高耦合/大爆炸半径提示：${highCoupling.slice(0, 3).join('、')}\n`)
    }
    if (r.tail) process.stderr.write(r.tail + '\n')
    if (r.decision === 'block') {
      if (isCleanHumanDecision(r)) process.stderr.write(HUMAN_DECISION_HINT)
      log(st, `打回 reason=${r.reason}`)
      process.exit(2)
    }
    if (fakeGreenBlock) {
      log(st, `打回假绿 reason=${r.reason}`)
      process.stderr.write(`[test-gate] 严格模式拦截假绿（${r.reason}）：请确认测试命令真实执行了测试用例并产生可解析汇总。\n`)
      if (isCleanHumanDecision(r)) process.stderr.write(HUMAN_DECISION_HINT)
      process.exit(2)
    }
    if (humanConfirmBlock) {
      log(st, `需用户确认 reason=${r.reason}`)
      process.stderr.write(HUMAN_DECISION_HINT)
      process.exit(2)
    }
    // unevaluated：无法评估（超时/工具缺失/输出不可解析）——默认不卡会话，但必须显式告警，
    // 绝不能让它看起来像一次绿色的把关
    if (r.decision === 'unevaluated' && !r.duplicate && !r.nextAction?.ids) {
      log(st, `无法评估 reason=${r.reason}`)
      process.stderr.write(`[test-gate] ⚠ 本次门禁无法评估（${r.reason}）——未通过把关，请手动确认测试状态\n`)
    }
    process.exit(0)
  }
  process.exit(0)
} catch (e) {
  process.stderr.write(`[test-gate] ⚠ 门禁入口异常（${e?.message || e}）——本次未验证，请手动确认测试状态\n`)
  process.exit(0)
}
