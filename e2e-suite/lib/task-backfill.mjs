import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { protectionFor, runDetail, sleepSync, projectDir } from './project-store.mjs'
import { generateCase, renderGenerated, hash, ignoredFiles, localFile, readExample, renderCase, templateMethod, publicEntry } from './task-assets.mjs'
import { crossCheck } from './expectations.mjs'
import { missingCheck, refuse, recommend } from './task-guidance.mjs'
import { samplingPlan, combinations, historyInputs, mergeHistory, correctedSamples } from './behavior-plan.mjs'
import { candidateRunner } from './candidate.mjs'
import { planBehavior } from './behavior.mjs'
import { checkExample, decodedExample } from './example-input.mjs'
import { repairBrief } from './repair.mjs'
import { diffInputsForMethod } from './diff-inputs.mjs'

const RISK_ORDER = ['none', 'docs-comments', 'refactor', 'unknown', 'arithmetic-change', 'branch-change', 'public-entry']

function mergeRisk(list) {
  let tier = 'none', isMoneyOrStock = false
  for (const r of list) {
    if (!r) continue
    if (r.isMoneyOrStock) isMoneyOrStock = true
    if (RISK_ORDER.indexOf(r.tier) > RISK_ORDER.indexOf(tier)) tier = r.tier
  }
  return { tier, isMoneyOrStock }
}

function methodFaults(task, entry, via) {
  return (task.inheritedFaults || []).filter(f => f.method === entry.id && f.entry === (via ?? entry.file)).map(f => f.args)
}

export function replaceFile(root, file, before, content) {
  const target = localFile(root, file)
  let temp = target + '.' + randomUUID() + '.tmp'
  try {
    const tmpDir = path.join(projectDir(root), 'tmp')
    if (path.parse(path.resolve(tmpDir)).root.toLowerCase() === path.parse(path.resolve(target)).root.toLowerCase()) {
      fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
      temp = path.join(tmpDir, randomUUID() + '.tmp')
    }
  } catch { /* 跨盘符或无法创建临时目录时回退到目标同目录 */ }
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', mode: fs.statSync(target).mode })
    for (let attempt = 1; ; attempt++) {
      if (hash(fs.readFileSync(localFile(root, file))) !== before) throw Error('写入前源码已变化')
      try {
        fs.renameSync(temp, target)
        break
      } catch (e) {
        if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e
        sleepSync(20 * attempt)
      }
    }
  } finally {
    try { fs.rmSync(temp, { force: true }) } catch {}
  }
}

function writeNewAtomic(root, file, content) {
  const target = localFile(root, file, true)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temp = target + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(temp, content, { flag: 'wx' })
    try {
      fs.linkSync(temp, localFile(root, file, true))
    } catch (e) {
      if (['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS'].includes(e.code)) {
        fs.writeFileSync(localFile(root, file, true), content, { flag: 'wx' })
      } else {
        throw e
      }
    }
  } finally {
    try { fs.rmSync(temp, { force: true }) } catch {}
  }
}

export function createBackfillOps(ctx) {
  const { readTask, save, suggest, taskInventory, inspect, policy, required, used, verify } = ctx

  function applyPlans(root, task, config) {
    if (!task.testPlan || task.autoBackfill === false || Math.min(config.level, task.level) < 3) return
    let assets = taskInventory(root, task)
    inspect(root, task, assets)
    const hints = suggest(root, task, assets, config.level)
    const shared = new Map()
    for (const primary of new Set(task.testPlan.map(p => p.sameAs).filter(Boolean))) {
      const group = task.testPlan.filter(p => p.test === primary || p.sameAs === primary)
      const entries = group.map(p => assets.methods.find(m => m.id === p.method))
      if (entries.some((e, i) => !e || !hints.methodIds.includes(e.id) ||
          assets.methods.filter(m => m.id === e.id).length !== 1 ||
          e.inputs.split(',').length !== task.rules[primary].domains.length || !e.inputs.trim() ||
          !(hints.recommendations.some(r => r.test === group[i].test) ||
            task.added.some(a => a.test === group[i].test && a.origin === 'plan' && a.matrixDigest)))) {
        refuse('consistency-unavailable', '跨模块条件需两个可验证的独立纯函数与未占用的测试名。', 'review-checks', 'task_get')
      }
      const rule = task.rules[primary]
      const asyncCall = entries.some(e => /\basync\b/.test(fs.readFileSync(localFile(root, e.file), 'utf8').split('\n')[e.definition.line - 1]))
      const routes = entries.map(e => task.runner === 'node-test' ? publicEntry(root, task.files, assets, e) : undefined)
      const faultInputs = entries.flatMap((e, i) => methodFaults(task, e, routes[i]))
      const diffs = entries.map((e, i) => diffInputsForMethod(root, task, e, rule, 64, task.checks.find(c => c.test === group[i].test)?.behavior))
      const diffInputs = []
      for (let i = 0; i < 64; i++) for (const d of diffs) if (d.inputs[i]) diffInputs.push(d.inputs[i])
      const risk = { ...mergeRisk(diffs.map(d => d.risk)), hasHistoryFaults: faultInputs.length > 0 }
      const sampling = samplingPlan(config.budgetMs / task.testPlan.length, asyncCall, rule.perCallUs, risk)
      const byMethod = entries.map((e, i) => historyInputs(root, task, assets, e, routes[i], rule, sampling.limit))
      const history = mergeHistory(byMethod, 256)
      const batch = { ...combinations(rule, sampling.limit, sampling.sampleLimit, history, { diffInputs, faultInputs }), sampling, primary }
      for (const p of group) shared.set(p.test, batch)
    }
    // Keep an explicit opening example executable even when an independently written
    // case occupies its name. Reuse the normal exclusive writer and the same full run.
    for (const anchor of task.anchors || []) {
      if (task.added.some(a=>a.test===anchor.test || a.exampleFor===anchor.test) ||
          !assets.tests.some(t=>t.names.includes(anchor.test)) || !hints.methodIds.includes(anchor.method)) continue
      // A conflicting handwritten case is diagnosed by verify. Do not add a second
      // failing test or freeze a disputed result into the project.
      if (crossCheck(root,{runner:task.runner,anchors:[anchor]},new Set([anchor.test]),config.budgetMs).length) continue
      const key=hash(JSON.stringify(anchor)).slice(0,16)
      const test=task.runner==='pytest'?'tests/test_example_'+key+'.py::test_example_'+key:'example-'+key
      if (assets.tests.some(t=>t.names.includes(test))) continue
      const [rec]=recommend(root,assets,task.runner,[test])
      if (!rec || task.checks.some(c=>c.test===test)) continue
      backfill(root,task,{...rec,method:anchor.method,matrix:{examples:anchor.samples.map(s=>[s.args,s.expected])}},
        assets,config,undefined,true,anchor)
      assets=taskInventory(root,task)
      inspect(root,task,assets)
    }
    for (const plan of task.testPlan) {
      const rec = hints.recommendations.find(r => r.test === plan.test)
      if (!rec || !hints.methodIds.includes(plan.method)) continue
      const entry = assets.methods.find(m => m.id === plan.method)
      if (!entry || assets.methods.filter(m => m.id === plan.method).length !== 1) continue
      const rule = plan.strategy === 'property' ? task.rules[plan.test] : null
      const anchor=task.anchors?.find(a=>a.test===plan.test && a.method===plan.method)
      if (plan.strategy==='examples' && anchor) {
        backfill(root,task,{...rec,method:plan.method,matrix:{examples:anchor.samples.map(s=>[s.args,s.expected])}},assets,config,undefined,true)
        assets=taskInventory(root,task)
        inspect(root,task,assets)
        continue
      }
      if (entry.inputs.split(',').length !== (rule?.domains.length ?? 1) || !entry.inputs.trim()) continue
      const asynchronous = /\basync\b/.test(fs.readFileSync(localFile(root, entry.file), 'utf8').split('\n')[entry.definition.line - 1])
      let generated = shared.get(plan.test)
      const via = task.runner === 'node-test' && task.files.length > 1 ? publicEntry(root, task.files, assets, entry) : undefined
      if (!generated && rule) {
        const faultInputs = methodFaults(task, entry, via)
        const checkBehavior = task.checks.find(c => c.test === plan.test)?.behavior || ''
        const { inputs: diffInputs, risk: rawRisk } = diffInputsForMethod(root, task, entry, rule, 64, checkBehavior)
        const risk = { ...rawRisk, hasHistoryFaults: faultInputs.length > 0 }
        const sampling = samplingPlan(config.budgetMs / task.testPlan.length, asynchronous, rule?.perCallUs, risk)
        const history = historyInputs(root, task, assets, entry, via, rule, sampling.limit)
        generated = { ...combinations(rule, sampling.limit, sampling.sampleLimit, history, { diffInputs, faultInputs }), sampling }
      }
      if (generated?.missingFaults) {
        refuse('fault-budget-exceeded', '本次抽样无法容纳全部域内故障点，请拆分验收范围或调整预算。',
          'review-budget', 'task_get', { test: plan.test, missingFaults: generated.missingFaults })
      }
      const matrix = generated ? { examples: generated.examples } : { auto: true }
      backfill(root, task, { ...rec, method: plan.method, matrix, via }, assets, config, generated, true)
      // 最后一个文件由紧接着的完整验收重新枚举和检查。
      if (plan !== task.testPlan.at(-1)) {
        assets = taskInventory(root, task)
        inspect(root, task, assets)
      }
    }
  }

  function backfill(root, task, args, assets, config, generated, integrated = false, supplement) {
    let check = supplement ? {test:args.test,behavior:'开工样例'} : missingCheck(task, assets, args.test)
    let isBoundarySupplement = false
    if (!check) {
      const gap = !integrated && task.assessment?.boundaryGaps?.find(g => g.method === args.method)
      const trimmedTest = typeof args.test === 'string' ? args.test.trim() : ''
      const dupTest = !trimmedTest || trimmedTest.length > 500 ||
        task.protectedCases.includes(trimmedTest) || task.existing.includes(trimmedTest) ||
        task.added.some(a => a.test === trimmedTest) || assets.tests.some(t => t.names.includes(trimmedTest))
      const methodEntries = assets.methods.filter(m => m.id === args.method)
      const validEntry = methodEntries.length === 1 && task.files.includes(methodEntries[0].file) &&
        templateMethod(task.runner, methodEntries[0])
      if (gap && !dupTest && validEntry) {
        const hasIndependent = (args.args !== undefined && args.expected !== undefined) ||
          (Array.isArray(args.matrix?.examples) && args.matrix.examples.length > 0)
        if (args.matrix?.auto === true || !hasIndependent) {
          refuse('independent-expectation-required',
            '边界补测必须提供独立业务预期（matrix.examples 或 args+expected），不能从当前实现自动推导。',
            'supply-examples', 'task_backfill')
        }
        check = { behavior: '边界补测：' + gap.detail, test: trimmedTest, status: 'pending' }
        isBoundarySupplement = true
      }
    }
    if (!check) {
      const { eligibleChecks } = suggest(root, task, assets, task.level)
      refuse('ineligible-check', '只能补充未覆盖的本任务验收条件。已有同名用例请复用，其他条件请核对 task_get 的 eligibleChecks。',
        'review-checks', 'task_get', { eligibleChecks }, eligibleChecks.length > 0)
    }
    const declared = task.methods.find(m => m.id === args.method)
    const methodEntries = assets.methods.filter(m => m.id === args.method)
    const validBoundaryMethod = isBoundarySupplement && methodEntries.length === 1 &&
      task.files.includes(methodEntries[0].file) && templateMethod(task.runner, methodEntries[0])
    if (!validBoundaryMethod && (!declared || declared.sideEffects !== false ||
        !assets.methods.some(m => m.id === args.method && templateMethod(task.runner, m)))) {
      const { methodIds } = suggest(root, task, assets, task.level)
      refuse('ineligible-method', '只有明确声明无副作用的方法可使用自动模板。请核对 task_get 的完整方法 ID，复杂用例请单独编写。',
        'review-methods', 'task_get', { methodIds }, methodIds.length > 0)
    }
    let matrix
    if (args.matrix !== undefined) {
      const entry = assets.methods.find(m => m.id === args.method)
      if (integrated && args.manualMatrix && task.runner === 'node-test' && task.files.length > 1) {
        args = { ...args, via: publicEntry(root, task.files, assets, entry) }
      }
      const line = fs.readFileSync(localFile(root, entry.file), 'utf8').split('\n')[entry.definition.line - 1]
      // 只有提交中绑定的有界整数与布尔规则可超过外部样例上限。
      if (generated && generated.examples.length > 64) {
        matrix = { samples: generated.examples.map(([args, expected]) => ({ args, expected })),
          summary: { count: generated.examples.length, partitions: [], explicit: 0 } }
      } else {
        matrix = planBehavior(args, check, { async: /\basync\b/.test(line), budgetMs: config.budgetMs,
          risky: task.history.some(h => h.regressions.length) || /金额|折扣|计费|计价|运费|积分|配额|price|charge|quota/i.test(check.behavior + ' ' + (declared?.purpose || '')) })
      }
    }
    if (generated) {
      matrix.summary.exhaustive = generated.size === matrix.samples.length
      if (generated.pairs) matrix.summary.pairs = generated.pairs
      if (generated.reused) matrix.summary.reused = generated.reused
      if (generated.diffMatched) matrix.summary.diffMatched = generated.diffMatched
      if (generated.faultReused) matrix.summary.faultReused = generated.faultReused
      if (generated.businessMatched) matrix.summary.businessMatched = generated.businessMatched
      matrix.summary.sampling = generated.sampling.reason
      if (generated.sampling.tier) matrix.summary.riskTier = generated.sampling.tier
      matrix.summary.strategy = 'property'
      matrix.summary.source = 'commit'
      matrix.summary.remaining = Number.isSafeInteger(generated.size) ? generated.size - matrix.samples.length : null
    }
    if (args.via !== undefined && (!matrix || !task.files.includes(args.via))) throw Error('via 仅可引用本任务授权的公开入口并与 matrix 一起使用')
    const preview = matrix ? { behavior: matrix.summary, ...(matrix.spans ? { spans: matrix.spans } : { samples: matrix.samples }) } : checkExample(args)
    let content
    try {
      content = generateCase(root, task.runner, assets, check, matrix ? { ...args, samples: matrix.samples, spans: matrix.spans } : args)
      if (ignoredFiles(root, [args.file]).size) throw Error('忽略文件不能作为补测目标')
    } catch (e) {
      const item = suggest(root, task, assets, task.level).recommendations.find(x => x.test === args.test)
      const file = item?.file ?? null
      refuse('invalid-test-target', e.message + (file ? '。请使用独立文件 ' + file : '。请核对测试路径与用例 ID。'),
        'review-target', 'task_get', { test: args.test, file }, !!file && file !== args.file)
    }
    const target = localFile(root, args.file, true)
    if (args.previewOnly) return { ...ctx.report(task), preview: { ...preview, file: args.file, method: args.method, test: args.test } }
    // 先争用下一版本，避免两个并发补测都写入后只有一个被记录。
    task.state = 'pending'
    task.reason = 'backfill-in-progress'
    if (matrix?.samples && task.testPlan?.some(p => p.test === args.test && p.method === args.method && p.strategy === 'property') && !generated) {
      task.originals ??= Object.create(null)
      task.originals[args.file] = matrix.samples
    }
    const exampleFor=supplement?.test || (integrated && !args.manualMatrix &&
      task.anchors?.find(a=>a.test===args.test && a.method===args.method &&
        JSON.stringify(args.matrix?.examples)===JSON.stringify(a.samples.map(s=>[s.args,s.expected])))?.test)
    task.pendingTest = { ...(exampleFor?{exampleFor}:{}), ...(supplement?{exampleSupplement:true}:{}), file: args.file, method: args.method, test: check.test, digest: hash(content),
      ...(generated?.primary ? { matrixDigest: hash(JSON.stringify(generated.examples)), sharedRule: generated.primary } : {}),
      origin: isBoundarySupplement ? 'boundary-supplement' : generated || (integrated && !args.manualMatrix) ? 'plan' : integrated ? 'combined' : 'explicit',
      ...(isBoundarySupplement ? { boundarySupplement: true } : {}),
      ...(matrix ? { behavior: matrix.summary, via: args.via, taggedInputs: true } : {}) }
    const writer = task.writer = { id: randomUUID(), pid: process.pid, startedAt: Date.now() }
    const marker = ctx.writerPath ? ctx.writerPath(root, task) : null
    if (marker) {
      fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 })
      fs.writeFileSync(marker, '', { flag: 'wx', mode: 0o600 })
    }
    try {
      save(root, task)
      writeNewAtomic(root, args.file, content)
      task.added.push(task.pendingTest)
      if (isBoundarySupplement || supplement) {
        task.boundaryChecks = [...new Set([...(task.boundaryChecks || []), check.test])]
      }
      delete task.pendingTest
      delete task.writer
      task.frozen[args.file] = hash(content)
      task.reason = 'awaiting-verification'
      return save(root, task, integrated ? undefined : assets)
    } finally {
      if (marker && writer) {
        try { fs.unlinkSync(marker) } catch {}
      }
    }
  }

  function recheck(root, session, task, current, minLevel) {
    const baseline = protectionFor(root)
    const config = policy(root, session, baseline)
    if (baseline?.id !== task.baselineId || config.level < minLevel ||
        (minLevel === 4 && used(task) >= config.limit) || readTask(root, task.id).revision !== task.revision ||
        inspect(root, task, taskInventory(root, task)).files !== current.files) throw Error('候选复核期间任务、授权或工作区变化')
  }

  function correct(root, session, task, args, assets) {
    const added = task.added.find(t => t.file === args.file)
    if (!added || task.frozen[added.file] !== added.digest || task.protectedCases.includes(added.test) ||
        task.existing.includes(added.test)) throw Error('只允许纠正本任务生成的测试')
    if (args.fromPlan !== undefined && (args.fromPlan !== true || args.decode !== undefined ||
        args.literalStrings !== undefined || args.argTypes !== undefined || args.expectedType !== undefined)) throw Error('业务纠错只能使用已绑定的规则')
    if (added.behavior && !args.fromPlan) throw Error('多样本测试保留原断言，不适用单例解码纠错')
    if (added.passedRun || task.history.some(h => runDetail(root, h.runId).passed?.includes(added.test))) {
      throw Error('用例已经通过验证，禁止自动纠错')
    }
    const entry = assets.methods.find(m => m.id === added.method)
    if (!entry || !task.methods.some(m => m.id === added.method && m.sideEffects === false)) throw Error('方法绑定已失效')
    const original = fs.readFileSync(localFile(root, added.file), 'utf8')
    if (args.fromPlan) {
      const last = task.history.at(-1)
      const samples = task.originals?.[added.file]
      const rule = task.rules?.[added.test]
      const current = inspect(root, task, assets)
      if (!samples || !rule || rule.method !== added.method || !last?.related.includes(added.test) ||
          last.sourceDigest !== current.files || task.snapshot.files !== current.files ||
          last.missing.length || last.regressions.length || last.unrelated.length ||
          task.history.some(h => h.correction?.file === added.file)) throw Error('缺少独立业务依据、最新失败或稳定快照')
      const evidence = runDetail(root, last.runId)
      if (!evidence.policy?.strict || evidence.scope !== 'full' || evidence.pending ||
          !evidence.failing?.includes(added.test)) throw Error('缺少完整失败证据')
      const render = rows => renderGenerated(root, task.runner,
        { ...assets, tests: assets.tests.filter(t => t.file !== added.file) }, added, { ...added, samples: rows })
      if (hash(original) !== added.digest || render(samples) !== original) throw Error('生成矩阵与登记摘要不一致')
      const { fixed, changed } = correctedSamples(rule, samples)
      const content = render(fixed)
      const config = policy(root, session, protectionFor(root))
      const names = candidateRunner(root, assets, config.budgetMs)(added.file, new Map([[added.file, content]]))
      if (names?.length !== 1 || names[0] !== added.test) {
        refuse('candidate-failed', '独立预期未通过，保留原测试并核对实现或运行环境。', 'review-evidence', 'task_get', {}, false)
      }
      recheck(root, session, task, current, 3)
      const change = { file: added.file, test: added.test, method: added.method, reason: required(args.reason),
        before: added.digest, after: hash(content), previousRun: last.runId, source: task.ruleDigest, changed }
      return applyCorrection(root, session, task, original, content, change)
    }
    const example = readExample(original)
    const render = values => renderCase(task.runner, entry, added.test, { ...values, file: added.file })
    if (hash(original) !== added.digest || render(example) !== original) throw Error('原始生成模板与登记摘要不一致')
    const fixed = decodedExample(example, args.decode)
    checkExample({ ...args, ...fixed })
    const content = render(fixed)
    const change = { file: added.file, test: added.test, method: added.method, reason: required(args.reason),
      decode: args.decode, before: added.digest, after: hash(content), previousRun: task.history.at(-1)?.runId }
    return applyCorrection(root, session, task, original, content, change)
  }

  function applyCorrection(root, session, task, original, content, change) {
    // 发布的中间版本永久保留原始模板。中断后只承认两个已知摘要。
    task.pendingCorrection = { original, change }
    task.state = 'pending'
    task.reason = 'correction-in-progress'
    task.writer = { id: randomUUID(), pid: process.pid, startedAt: Date.now() }
    const marker = ctx.writerPath ? ctx.writerPath(root, task) : null
    if (marker) {
      fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 })
      fs.writeFileSync(marker, '', { flag: 'wx', mode: 0o600 })
    }
    try {
      save(root, task)
      replaceFile(root, change.file, change.before, content)
      return finishCorrection(root, session, task)
    } finally {
      if (marker) {
        try { fs.unlinkSync(marker) } catch {}
      }
    }
  }

  function finishCorrection(root, session, task, requestHash, brief) {
    const { change } = task.pendingCorrection
    let digest = null
    try {
      const target = localFile(root, change.file)
      if (fs.existsSync(target)) digest = hash(fs.readFileSync(target))
    } catch { digest = null }
    delete task.pendingCorrection
    delete task.writer
    if (digest === change.before || digest === null) {
      task.reason = 'correction-not-applied'
      const saved = save(root, task)
      return brief ? repairBrief(saved, brief.binding, null, null, { reason: task.reason }) : saved
    }
    if (digest !== change.after) {
      task.reason = 'correction-not-applied'
      save(root, task)
      throw Error('纠错文件与记录不一致，已解除锁定，请核对文件：' + change.file)
    }
    const added = task.added.find(t => t.file === change.file)
    added.digest = task.frozen[change.file] = digest
    if (change.source) {
      added.behavior.source = 'commit'
      delete task.originals[change.file]
    }
    return verify(root, session, task, { correction: change, requestHash, brief })
  }

  return { applyPlans, backfill, recheck, correct, finishCorrection, replaceFile }
}
