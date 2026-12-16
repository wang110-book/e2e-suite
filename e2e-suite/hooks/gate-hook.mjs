#!/usr/bin/env node
/**
 * gate-hook — 薄壳：ZCode hook 事件 → lib/gate-core 判定。
 * PostToolUse(Edit|Write 等) → 记脏；Stop → 把关，红/回归/新增失败 exit 2 打回。
 */
import fs from 'node:fs'
import path from 'node:path'
import { hostSession, settingsFor } from '../lib/project-store.mjs'
import { findRoot, markEdit, runGate, log, stateFor } from '../lib/gate-core.mjs'
import { finishManaged } from '../lib/managed.mjs'

let raw = ''
for await (const chunk of process.stdin) raw += chunk
let input = {}
try { input = JSON.parse(raw || '{}') } catch {}
const event = input.hook_event_name || input.hookEventName || ''
const projectRoot = findRoot(input.cwd || process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd())
const st = stateFor(projectRoot)
const workspace = process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || projectRoot
const session = hostSession() || input.session_id || input.sessionId

if (event === 'PostToolUse') {
  const fp = input?.tool_input?.file_path || input?.tool_input?.notebook_path || ''
  if (fp) {
    try {
      const { values } = settingsFor(workspace, session)
      if (values.level === 0) process.exit(0)
      const r = markEdit(projectRoot, path.resolve(input.cwd || projectRoot, fp))
      // 写时提醒：测试文件放错位置/命名不符发现规则时立刻反馈（不拦截，STDERR 供 agent 看到）
      if (values.namespaceWarnings && r?.nsWarning) {
        process.stderr.write(`[test-gate][namespace] ${r.nsWarning.msg}\n  → ${r.nsWarning.fix}\n`)
      }
    } catch (e) {
      // 写时记脏失败不能影响工具调用本身
      process.stderr.write(`[test-gate] 写时检查失败：${e?.message || e}\n`)
    }
  }
  process.exit(0)
}

if (event === 'Stop') {
  if (process.env.TEST_GATE_SKIP === '1') {
    try { fs.unlinkSync(st.markerPath) } catch {}
    log(st, 'SKIP env — 跳过一次')
    process.exit(0)
  }
  // 门禁自身崩溃绝不能变成会话阻塞（"门禁坏了不卡人"）：未捕获异常按 unevaluated 处理。
  let r
  try {
    r = finishManaged(projectRoot,workspace,session,input.event_id) || runGate(projectRoot, { workspace, session })
  } catch (e) {
    try { log(st, `门禁异常 — ${e?.stack || e}`) } catch {}
    process.stderr.write(`[test-gate] ⚠ 本次门禁无法评估（内部异常：${e?.message || e}）——未通过把关，请手动确认测试状态\n`)
    process.exit(0)
  }
  if (r.repeatOf) {
    process.stderr.write(`[test-gate] 重复问题（${r.reason}）· ${r.decision === 'block' ? '仍拦截' : r.pending ? '未通过验证' : '仍有已知失败'}，详见运行记录 ${r.runId}\n`)
    process.exit(r.decision === 'block' ? 2 : 0)
  }
  for (const m of r.messages || []) process.stderr.write(`[test-gate] ${m}\n`)
  for (const w of r.nsWarnings || []) {
    process.stderr.write(`[test-gate][namespace] ${w.msg}\n  → ${w.fix}\n`)
  }
  if (r.tail) process.stderr.write(r.tail + '\n')
  if (r.decision === 'block') { log(st, `打回 reason=${r.reason}`); process.exit(2) }
  // unevaluated：无法评估（超时/工具缺失/输出不可解析）——不卡会话，但必须显式告警，
  // 绝不能让它看起来像一次绿色的把关
  if (r.decision === 'unevaluated' && !r.duplicate) {
    log(st, `无法评估 reason=${r.reason}`)
    process.stderr.write(`[test-gate] ⚠ 本次门禁无法评估（${r.reason}）——未通过把关，请手动确认测试状态\n`)
  }
  process.exit(0)
}
process.exit(0)
