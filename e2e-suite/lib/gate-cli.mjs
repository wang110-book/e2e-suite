#!/usr/bin/env node
// gate-cli.mjs — test-gate 的平台无关命令行入口（跨宿主/CI 迁移用）
//
// WHY THIS EXISTS (2026-10-18):
//   gate-core.mjs 是纯判定引擎（零宿主依赖），但此前只有两个宿主薄壳：
//   ZCode 的 Stop hook 与 MCP server。把门禁迁到别的平台（CI 流水线、
//   其它 agent 宿主、裸终端）时，宿主壳要重写、核心不动——但核心缺一个
//   通用 CLI 入口。本文件补上：任何能跑 `node` 的地方，一行命令即可调用门禁。
//
// Usage:
//   node gate-cli.mjs run   [projectRoot]   # 完整判定（等价 MCP test_gate_run）
//   node gate-cli.mjs prepare [projectRoot] [需求说明]   # 在干净的 Git 提交上采集完整基线
//   node gate-cli.mjs status [projectRoot]  # 只读状态（等价 test_gate_status）
//   node gate-cli.mjs reset  [projectRoot]  # 清基线（等价 test_gate_reset）
//   projectRoot 省略 = 当前目录（向上锚定由 gate-core 处理）
//
// Exit codes: 0 = pass / 1 = block / 2 = 用法错误 / 3 = unevaluated（门禁无法评估：
// 测试器缺失、超时、输出溢出、输出不可解析——CI 应视为"未通过"或单独告警）。
// stdout 输出 JSON（可被任意 CI 解析），stderr 输出人读摘要。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { reviewExpectation } from './expectations.mjs'
import { diagnose } from './test-safety.mjs'
import { inventory } from './task-assets.mjs'
import { methodTargets } from './method-evidence.mjs'
import { findRoot, runGate, status, reset, detect } from './gate-core.mjs'
import { advanceBaseline, approveBaselineFiles } from './baseline-advance.mjs'
import { ensureAutoBaseline, prepareBaselineFromHead } from './auto-baseline.mjs'
import { detectHost, hostCompatibilityMatrix } from './host-compat.mjs'
import { settingsFor, protectionFor, capabilities, writeRunningProgress, readRunningProgress, clearRunningProgress, killProcessTree } from './project-store.mjs'
import { l5Summary } from './l5-assets.mjs'
import { gateModelConfig } from './gate-model.mjs'

const SELF_PATH = fileURLToPath(import.meta.url)

const rawArgs = process.argv.slice(2)
let ci = /^(true|1)$/i.test(process.env.CI || '')
let fromHead = false, bgPrepare = false, advanceFlag = false, fullFlag = false, streamFlag = false, streamWorker = false
let replayFile, replayMethod, reasonArg
const approveFiles = []
const positional = []
for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i]
  if (arg === '--ci') { ci = true; continue }
  if (arg === '--from-head') { fromHead = true; continue }
  if (arg === '--background') { bgPrepare = true; continue }
  if (arg === '--advance') { advanceFlag = true; continue }
  if (arg === '--full') { fullFlag = true; continue }
  if (arg === '--stream') { streamFlag = true; continue }
  if (arg === '--stream-worker') { streamWorker = true; continue }
  if (arg === '--reason') { reasonArg = rawArgs[++i]; continue }
  if (arg === '--file') {
    if (i + 1 >= rawArgs.length) {
      console.error('error: --file requires a path')
      process.exitCode = 2
      process.exit()
    }
    approveFiles.push(rawArgs[++i])
    continue
  }
  if (arg === '--files') {
    if (i + 1 >= rawArgs.length) {
      console.error('error: --files requires a comma-separated list of paths')
      process.exitCode = 2
      process.exit()
    }
    for (const f of String(rawArgs[++i]).split(',').map(s => s.trim()).filter(Boolean)) approveFiles.push(f)
    continue
  }
  if (arg === '--replay-method') { replayMethod = rawArgs[++i]; continue }
  if (arg === '--replay-file') {
    if (i + 1 >= rawArgs.length) {
      console.error('error: --replay-file requires a file path')
      process.exitCode = 2
      process.exit()
    }
    replayFile = rawArgs[++i]
    continue
  }
  positional.push(arg)
}
const [cmd, argRoot, requirement] = positional

if (!['run', 'prepare', 'status', 'reset', 'doctor', 'diagnose', 'review-expectation'].includes(cmd)) {
  console.error('usage: node gate-cli.mjs <run|prepare|status|reset|doctor|diagnose|review-expectation> [projectRoot] [--ci] [--replay-file <path>]')
  process.exitCode = 2
} else {
  let validRoot = true
  let root
  if (argRoot) {
    try {
      validRoot = fs.statSync(argRoot).isDirectory()
    } catch {
      validRoot = false
    }
    if (!validRoot) {
      console.error(`error: project directory not found: ${argRoot}`)
      process.exitCode = 2
    } else {
      root = findRoot(argRoot)
    }
  } else {
    root = findRoot(process.cwd())
  }

  if (validRoot && root) {
    let out, code = 0
    try {
      if (cmd === 'run' && streamFlag && !streamWorker) {
        const owner = crypto.randomUUID()
        const plan = detect(root)
        const startedAt = new Date().toISOString()
        const startedMs = Date.now()
        writeRunningProgress(root, {
          active: true,
          startedAt,
          runner: plan?.runner || null,
          scope: 'full',
          trigger: 'background-card',
          cancellable: true,
        }, owner)
        console.log(`[e2e-suite] 后台全量测试已启动 | 项目: ${path.basename(root)} | 运行器: ${plan?.runner || 'unknown'}`)
        const childArgs = [SELF_PATH, 'run', root, ...(fullFlag ? ['--full'] : []), '--stream-worker']
        const child = spawn(process.execPath, childArgs, {
          cwd: root,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: {
            ...process.env,
            E2E_RUN_OWNER: owner,
            E2E_RUN_CANCELLABLE: '1',
          },
        })
        let childOut = ''
        let childErr = ''
        child.stdout?.on('data', chunk => { childOut += chunk.toString('utf8') })
        child.stderr?.on('data', chunk => { childErr += chunk.toString('utf8') })
        let lastCompleted = 0
        let lastFailed = 0
        let lastFile = ''
        const pollTimer = setInterval(() => {
          const prog = readRunningProgress(root, owner)
          if (!prog) return
          const curFile = prog.currentFile || ''
          if (prog.completed === 0 && !curFile) return
          const changed = prog.completed !== lastCompleted || prog.failed !== lastFailed || (curFile && curFile !== lastFile)
          if (!changed) return
          lastCompleted = prog.completed
          lastFailed = prog.failed
          if (curFile) lastFile = curFile
          const elapsedSec = Math.round((Date.now() - startedMs) / 1000)
          const ratio = prog.total ? `${prog.completed}/${prog.total}` : `${prog.completed}`
          const filePart = curFile ? ` · ${curFile}` : ''
          console.log(`[e2e-suite] 进度: ${ratio} (通过 ${prog.passed}, 失败 ${prog.failed}) · ${elapsedSec}s${filePart}`)
        }, 2000)
        pollTimer.unref?.()
        let terminating = false
        const onSignal = () => {
          if (terminating) return
          terminating = true
          clearInterval(pollTimer)
          console.log('[e2e-suite] 收到终止信号，正在停止测试进程树…')
          if (child.pid) killProcessTree(child.pid)
          clearRunningProgress(root, owner)
          process.exit(130)
        }
        process.on('SIGINT', onSignal)
        process.on('SIGTERM', onSignal)
        process.on('SIGHUP', onSignal)
        const exitCode = await new Promise(resolve => {
          child.on('error', err => {
            childErr += String(err?.message || err) + '\n'
            resolve(3)
          })
          child.on('close', c => resolve(c ?? 3))
        })
        clearInterval(pollTimer)
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
        process.off('SIGHUP', onSignal)
        clearRunningProgress(root, owner)
        if (childOut.trim()) console.log(childOut.trim())
        if (childErr.trim()) console.error(childErr.trim())
        const totalSec = Math.round((Date.now() - startedMs) / 1000)
        console.log(`[e2e-suite] 后台测试已结束 | 退出码: ${exitCode} | 耗时: ${totalSec}s`)
        process.exitCode = exitCode
        process.exit(exitCode)
      } else if (cmd === 'run' || cmd === 'prepare') {
        if (cmd === 'prepare' && approveFiles.length > 0) {
          out = approveBaselineFiles(root, { files: approveFiles, reason: reasonArg, budgetMs: settingsFor(root).values.foregroundBudgetMs })
          code = out.decision === 'pass' ? 0 : out.decision === 'block' ? 1 : 3
        } else if (cmd === 'prepare' && advanceFlag) {
          out = advanceBaseline(root, { requirement, reason: reasonArg, budgetMs: settingsFor(root).values.foregroundBudgetMs })
          code = out.decision === 'pass' ? 0 : out.decision === 'block' ? 1 : 3
        } else if (cmd === 'prepare' && bgPrepare) {
          out = ensureAutoBaseline(root, { requirement, force: true })
          code = out.status === 'ready' || out.triggered || out.status === 'running' ? 0 : 3
        } else if (cmd === 'prepare' && fromHead) {
          out = prepareBaselineFromHead(root, { requirement, trigger: 'prepare' })
          code = out.decision === 'pass' ? 0 : out.decision === 'block' ? 1 : 3
        } else {
          const methods = ci && replayMethod ? methodTargets(root,inventory(root),[{id:replayMethod}])
            .map(m=>({...m,traceCallers:root})) : undefined
          const r = runGate(root, {
            methods,
            force: true,
            full: true,
            ci,
            prepare: cmd === 'prepare',
            requirement,
            trigger: streamWorker ? 'background-card' : undefined,
            allowBackgroundHandoff: false,
            replayFile: cmd === 'run' && ci ? replayFile : undefined,
          })
          out = r
          code = r.decision === 'pass' ? 0 : r.decision === 'block' ? 1 : 3
        }
      } else if (cmd === 'review-expectation') {
        if (ci) throw Error('CI 不允许确认业务变更')
        out=reviewExpectation(root,JSON.parse(fs.readFileSync(0,'utf8')))
      } else if (cmd === 'diagnose') {
        out=diagnose(root,fs.readFileSync(0,'utf8'))
        code=out.executed?0:3
      } else if (cmd === 'reset') {
        out = reset(root)
      } else if (cmd === 'doctor') {
        const runner = detect(root)?.runner || null
        const cfg = settingsFor(root)
        const baseline = protectionFor(root)
        out = {
          projectRoot: root,
          host: detectHost(process.env, { surface: 'cli' }),
          runner,
          capabilities: capabilities(cfg.values, !!runner, !!baseline && baseline.runner === runner, cfg.layers),
          settings: { values: cfg.values, sources: cfg.sources },
          l5: (() => {
            const s = l5Summary(root)
            return { defectsTotal: s.defectsTotal, candidatesTotal: s.candidatesTotal, appliedAssets: s.appliedAssets, activeSelectionRules: s.activeSelectionRules }
          })(),
          gateModel: (() => {
            const g = gateModelConfig(root)
            return { enabled: g.enabled, provider: g.provider, authMode: g.authMode, hasApiKey: g.hasApiKey, dataScope: g.dataScope, callsToday: g.callsToday, maxCallsPerDay: g.maxCallsPerDay }
          })(),
          matrix: hostCompatibilityMatrix(),
        }
      } else {
        out = status(root)
      }
      console.log(JSON.stringify(out, null, 2))
      console.error(cmd === 'run' || cmd === 'prepare'
        ? `gate: ${out.decision} (${out.reason})`
        : `gate: ${cmd} done`)
      process.exitCode = code
    } catch (e) {
      out = { decision: 'unevaluated', reason: 'internal-error', error: String(e?.message || e) }
      console.log(JSON.stringify(out, null, 2))
      console.error(`gate: error (${out.error})`)
      process.exitCode = 3
    }
  }
}
