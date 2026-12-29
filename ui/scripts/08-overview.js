  function taskInfo(task) {
    const view = $('taskInfo')
    if (!view) return
    if ($('verifyTask')) $('verifyTask').hidden = !task
    if ($('characterize')) $('characterize').hidden = task?.bootstrap?.status !== 'unprotected'
    if (!task) {
      const empty = el('article')
      empty.className = 'task-card empty-state'
      const hintP = el('p', '需要限定改动范围和验收条件时，可新建任务。')
      hintP.className = 'muted'
      empty.append(el('h2','尚无开发任务'),
        el('p','新建任务并填写验收条件，在这里查看每条验收条件的通过进度。'), hintP)
      view.replaceChildren(empty)
      return
    }
    const states = {planned:'待开发',pending:task.reason==='historical-dependency'?'存在关联风险，待复核':task.reason==='boundary-review'?'存在未覆盖边界，待复核':'待处理',repairable:'可在任务内修复',verified:'上次验收通过','completed-with-history':'本次检查通过，仍有历史失败'}
    const stateTones = {verified:'ok','completed-with-history':'warn',repairable:'warn',pending:'warn'}
    const labels = {passed:'通过',failed:'失败',pending:'待验证',unknown:'证据不足'}
    const labelTones = {passed:'ok',failed:'danger',pending:'',unknown:'warn'}
    const reasons = {'no-improvement':'连续两次无改善，已停止修复','budget-exhausted':'修复次数已用完',
      'missing-evidence':'缺少用例执行证据','unrelated-failures':'仍有历史失败，完整入口未通过',
      'historical-dependency':'本次需求可能依赖仍失败的功能。请核对失败输入，补充边界用例后完整复验。',
      'boundary-review':'已有方法改动涉及未覆盖边界。请核对是否为误改，或按独立业务预期补充边界测试后完整复验，勿依据当前实现猜测预期值。',
      'unexpected-failures':'出现基线外失败，需核对','characterization-required':'没有历史用例，请在改动实现前新增特征测试。',
      'characterization-overlap':'特征测试与需求用例重名，请分别命名。','characterization-incomplete':'特征验证不足，未建立保护。',
      'manual-repair':'请检查失败原因，当前不能自动修复','repair-in-progress':'正在修复或等待恢复。请先刷新，确认进程已退出后再完整复验。',
      'backfill-in-progress':'补测待核实，请先完整复验',
      'correction-in-progress':'测试纠错待核实，请先完整复验','correction-not-applied':'测试纠错未写入，请检查原文件',
      'all-verified':'需求与原有用例均已通过','awaiting-verification':'需要完整复验','task-failures':'本轮有关联失败'}
    const checks = Array.isArray(task.checks) ? task.checks : []
    const history = Array.isArray(task.history) ? task.history : []
    const protectedCases = Array.isArray(task.protectedCases) ? task.protectedCases : []
    const files = Array.isArray(task.files) ? task.files : []
    const methods = Array.isArray(task.methods) ? task.methods : []
    const card = el('article')
    card.className = 'task-card'
    const head = el('div')
    head.className = 'row'
    head.append(pill(states[task.state] || task.state || '进行中', stateTones[task.state] || ''), el('small', when(task.updated)))
    const passedChecks = checks.filter(c => c.status === 'passed').length
    card.append(head, el('h2', task.title), el('p', reasons[task.reason] || task.reason || ''))
    if (checks.length) {
      const pct = Math.round((passedChecks / checks.length) * 100)
      const track = el('div'); track.className = 'progress-track'
      const fill = el('div'); fill.className = 'progress-fill'
      if (fill.style?.setProperty) fill.style.setProperty('width', pct + '%')
      track.append(fill)
      const ratio = el('small', '验收进度：' + passedChecks + ' / ' + checks.length + ' 项通过')
      ratio.className = 'task-summary'
      card.append(track, ratio)
    }
    view.replaceChildren(card)
    const latest = history.at(-1)
    if (task.reason === 'repair-in-progress') {
      const note = el('small','以下为上次记录，当前补丁尚未完成验收。')
      note.className = 'dirty-note'
      view.append(note)
    }

    // 1. Primary: Acceptance conditions right under the heading
    view.append(el('h2','验收条件'))
    if (checks.length) {
      for (const c of checks) {
        const item = el('div'); item.className = 'check-item'
        const row = el('div'); row.className = 'check-head'
        row.append(el('strong', c.behavior), pill(labels[c.status] || c.status || '待验证', labelTones[c.status] || ''))
        const testName = el('small', c.test || '')
        testName.className = 'mono'
        item.append(row, testName)
        view.append(item)
      }
    } else {
      const emptyChecks = el('small', '暂无验收条件')
      emptyChecks.className = 'muted'
      view.append(emptyChecks)
    }

    // 2. Core summary stats
    if (latest?.progress && latest.runId === task.assessment?.runId) {
      const change = latest.progress
      view.append(stat('最近一次复验', change.status === 'incomplete' ? '证据不足，暂无法比较' :
        '恢复 ' + (change.cleared?.length || 0) + ' 项 · 新增关联失败 ' + (change.introduced?.length || 0) + ' 项'))
    }
    if (task.bootstrap) view.append(stat('初始用例 0 项', task.bootstrap.status === 'characterized' ? '原实现特征已验证' : '受限任务 · 缺少历史保护'))
    const a = task.assessment
    if (a) {
      view.append(stat('需求验收', labels[a.requirements] || '待验证'), stat('原有功能保护', labels[a.protection] || '待验证'), stat('完整入口', labels[a.health] || '待验证'))
      for (const [k, label] of Object.entries({regressions:'原有功能回归',dependencies:'可能影响当前需求',historical:'历史失败',recovered:'历史用例已恢复',recurring:'本任务内再次失败',unexpected:'新增未关联失败'})) {
        if (a[k]?.length) view.append(stat(label, a[k].join('、')))
      }
      if (a.boundaryGaps?.length) view.append(stat('未覆盖边界', a.boundaryGaps.slice(0, 5).map(g => g.method.split('#').at(-1) + '：' + g.detail).join('；')))
    }
    view.append(stat('已用修复次数', (task.used ?? task.attempts ?? 0) + ' / ' + (task.effectiveLimit ?? task.limit ?? 0)))
    if (files.length) view.append(stat('允许修复', files.join('、')))

    // 3. Collapsible engine telemetry & backfill diagnostics
    const telemetry = el('details')
    telemetry.append(el('summary', '验证统计与补测细节'))
    telemetry.append(
      stat('插件补丁', (task.attempts ?? 0) + ' 次'),
      stat('外部实现变更', (task.externalBatches || 0) + ' 批，其中计入修复 ' + (task.externalAttempts || 0) + ' 次'),
      el('small','按相邻验证之间的文件变化计数，无法判定修改者。首次实现不扣次。')
    )
    const origins = {plan:'计划自动生成',combined:'验收时提供矩阵',explicit:'单独补测',existing:'手写或复用',disabled:'已关闭',level:'权限不足','missing-rule':'缺少明确依据','not-applicable':'计划未适用'}
    if (task.coverageSource) telemetry.append(stat('测试来源', task.coverageSource.split('+').map(k => origins[k] || k).join('、')))
    if (task.resumedTest) telemetry.append(stat('续接补测', task.resumedTest.file))
    if (protectedCases.length) telemetry.append(stat('受保护历史用例', String(protectedCases.length)))
    if (task.recoveredCount) telemetry.append(stat('历史故障测试文件', String(task.recoveredCount)))
    if (task.faultProtection?.inherited) telemetry.append(stat('继承历史故障输入', task.faultProtection.inherited + ' 组'))
    const capturedFaults = history.reduce((n, h) => n + (h.faultEvidence?.length || 0), 0)
    if (capturedFaults) telemetry.append(stat('捕获精确故障输入', capturedFaults + ' 组'))
    const runs = history.filter(h => Number.isFinite(h.elapsedMs))
    if (runs.length) telemetry.append(stat('完整验证耗时', formatDuration(runs.at(-1).elapsedMs) + ' · 累计 ' + formatDuration(runs.reduce((s, r) => s + r.elapsedMs, 0))))
    if (task.behavior) telemetry.append(stat('多样本断言 · 最近一次', task.behavior.passed + ' / ' + task.behavior.planned + ' 项通过'),
      stat('声明域内未抽样', String(task.behavior.gaps ?? '未知')),
      el('small','按组统计，多组可能重复。仅累计整组通过的输入。'))
    const assets = (task.added || []).filter(item => item.behavior)
    if (assets.length) {
      const total = k => assets.reduce((n, item) => n + (item.behavior[k] || 0), 0)
      telemetry.append(stat('优先复用历史输入', total('reused') + ' 项次'), stat('业务关系', total('pairs') + ' 对'))
      if (total('diffMatched') > 0) telemetry.append(stat('变更驱动新增输入', total('diffMatched') + ' 项次'))
      if (total('businessMatched') > 0) telemetry.append(stat('取整与差值新增输入', total('businessMatched') + ' 项次'))
      if (total('faultReused') > 0) telemetry.append(stat('历史故障输入重放', total('faultReused') + ' 项次'))
      const paired = assets.filter(item => item.sharedRule)
      if (paired.length) telemetry.append(stat('跨模块同源规则', paired.map(item => item.test).join('、')),
        el('small','各入口按同一组输入和独立公式验收，结果以本次完整验证为准。'))
    }
    const tiers = {'docs-comments':'仅注释','refactor':'格式调整','unknown':'其他代码变更','arithmetic-change':'算术变更','branch-change':'分支变更','public-entry':'公开入口'}
    for (const item of assets) {
      const mode = item.behavior.strategy === 'property' ? (item.behavior.remaining === 0 ? '组合全量' : '组合抽样') : item.behavior.exhaustive ? '逐值检查' : item.behavior.partitions?.length ? '分段抽样' : '指定样例'
      const tierLabel = tiers[item.behavior.riskTier]
      telemetry.append(stat(item.test, mode + ' · ' + item.behavior.count + ' 项' + (tierLabel ? ' · ' + tierLabel : '')))
    }
    if (task.expectationReview) telemetry.append(el('small','开工时的业务规则与生成预期有差异，请核对 ' + task.expectationReview.file))
    telemetry.append(stat('任务起点', task.commit ? String(task.commit).slice(0, 12) : '未知'))
    view.append(telemetry)

    if (protectedCases.length) {
      const list = el('details')
      list.append(el('summary','原有保护 · ' + protectedCases.length + ' 项'))
      for (const name of protectedCases) list.append(el('p', name))
      view.append(list)
    }
    if (task.protectedFiles?.length) {
      const filesBox = el('details')
      filesBox.append(el('summary','冻结文件 · ' + task.protectedFiles.length + ' 个'))
      for (const file of task.protectedFiles) filesBox.append(el('p', file))
      view.append(filesBox, el('small','请将新增用例放到独立文件，勿向冻结文件追加或覆盖。'))
    }
    if (methods.length) {
      const mBox = el('details')
      mBox.append(el('summary','涉及方法 · ' + methods.length + ' 项'))
      for (const m of methods) {
        mBox.append(stat(m.id, m.purpose || ''), el('small','调用方候选 · ' + (m.callers?.join('、') || '未识别')))
        if (m.planned) mBox.append(stat('新增方法', ({planned:'计划中',implemented:'已实现，待验证',verified:'已验证'})[m.status] || m.status))
        if (m.cleanup) mBox.append(stat('清理验证 · ' + (labels[m.cleanupStatus || 'pending'] || '待验证'), m.cleanup))
        if (m.cleanupNote) mBox.append(el('small', m.cleanupNote))
      }
      view.append(mBox)
    }
    for (const item of [...history].reverse()) {
      const d = el('details')
      d.append(el('summary', when(item.at) + ' · ' + (item.correction ? '纠错复验' : item.edit ? '修复复验' : '完整验证') + ' · ' + (decisions[item.decision] || item.decision || '')),
        el('small', item.runId || ''))
      if (item.correction) d.append(stat('测试纠错', item.correction.file + ' · ' + item.correction.reason),
        item.correction.source ? stat('按开工规则纠正', (item.correction.changed?.length || 0) + ' 项') : stat('解码位置', (item.correction.decode || []).join('、')))
      if (item.conflicts?.length) d.append(stat('预期与独立业务规则冲突', item.conflicts.join('、')))
      const delta = item.changes
      if (delta?.implementation?.length) d.append(stat(({initial:'首次实现',development:'开发变更','external-repair':'外部修复','after-stop':'停止自动修复后的变更'})[delta.kind] || delta.kind, delta.implementation.join('、')))
      if (delta?.outside?.length) d.append(stat('范围外变更，请核对', delta.outside.join('、')))
      if (delta?.testFiles?.length) d.append(stat('外部测试变更', delta.testFiles.join('、')))
      if (item.budget) d.append(stat('当时修复预算', item.budget.used + ' / ' + item.budget.limit))
      if (item.edit?.includedTests) d.append(stat('随补丁复验', item.edit.includedTests.map(t => t.file).join('、')))
      if (item.edit) d.append(stat(item.edit.edits ? '批量修复 · ' + item.edit.edits.length + ' 个文件' : item.edit.file, item.edit.reason))
      for (const p of delta?.patches || []) d.append(stat(p.file, ({applied:'已应用',unchanged:'原文未变',modified:'内容另有变化'})[p.status] || p.status))
      if (item.progress) {
        d.append(stat('与上轮失败对比', ({improved:'失败减少',unchanged:'未改善',incomplete:'证据不足',
          'new-failures':'出现新的关联失败'})[item.progress.status] || item.progress.status))
        if (item.progress.cleared?.length) d.append(stat('已恢复', item.progress.cleared.join('、')))
        if (item.progress.introduced?.length) d.append(stat('新增关联失败', item.progress.introduced.join('、')))
      }
      for (const [key, label] of Object.entries({regressions:'已有功能回归',related:'关联失败',unrelated:'无关失败',missing:'缺少证据'})) {
        if (item[key]?.length) d.append(stat(label, item[key].join('、')))
      }
      view.append(d)
    }
  }
  function highlightElement(node) {
    if (!node) return
    node.classList.remove('guide-highlight')
    void node.offsetWidth
    node.classList.add('guide-highlight')
    node.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    setTimeout(() => { node.classList.remove('guide-highlight') }, 3200)
  }

  function reviewFilterByReason(reason, label) {
    appliedReason = reason
    $('filter').value = ''
    $('sessionOnly').checked = false
    $('day').value = $('module').value = ''
    tab('history')
    loadRecords(0)
  }


  async function getGlobalContext() {
    if (current?.project?.binding) return { binding: current.project.binding, overview: await tool('project_overview', { binding: current.project.binding, view: 'full' }) }
    const projectsPage = await tool('project_overview', { view: 'projects' })
    const candidate = [...(projectsPage.projects || []), ...(projectsPage.candidates || [])][0]
    if (!candidate) return { binding: null, overview: null }
    return { binding: candidate.binding, overview: await tool('project_overview', { binding: candidate.binding, view: 'full' }) }
  }

  function closeGlobalSettings(restore = true) {
    const panel = $('globalSettings')
    if (panel) panel.remove()
    const shouldRefresh = globalSettingsChanged && restore && globalViewReturn === 'console' && Boolean(current?.project?.binding)
    globalSettingsChanged = false
    if (restore) {
      if (globalViewReturn === 'chooser') $('chooser').hidden = false
      else $('console').hidden = false
    }
    globalViewReturn = null
    if (shouldRefresh) refreshOverview().catch(() => {})
  }


  function openTaskFold() {
    tab('history')
    const box = $('taskFoldBox')
    if (box) { box.open = true; box.scrollIntoView({ block: 'start' }) }
  }

  function renderTaskBanner(task) {
    const banner = $('taskBanner')
    if (!banner) return
    const show = task && task.status && !['verified', 'completed'].includes(task.status)
    banner.hidden = !show
    banner.replaceChildren()
    if (!show) return
    banner.append(el('span', `进行中的验收任务：${task.title || task.id}`))
    const btn = el('button', '查看'); btn.type = 'button'; btn.className = 'sm plain link'
    btn.onclick = () => openTaskFold()
    banner.append(btn)
  }

  let tcCache = [], tcFilter = 'all', tcQuery = '', tcPage = 1
  async function renderTestCasesPanel() {
    const box = $('testCasesPanel')
    if (!box || selectedTab !== 'assetsTab') return
    if (!tcCache.length) {
      try { tcCache = (await bound('modules_manage', { action: 'test_cases' })).items || [] } catch { tcCache = [] }
    }
    box.replaceChildren()
    const toolbar = el('div'); toolbar.className = 'tc-toolbar'
    const search = el('input'); search.placeholder = '搜索用例名或文件…'; search.value = tcQuery; search.style.width = '100%'
    const chips = el('div'); chips.className = 'chip-row'
    for (const [key, label] of [['all', '全部'], ['protected', '保护基线内']]) {
      const b = el('button', label); b.type = 'button'; b.className = 'sm'
      b.setAttribute('aria-pressed', String(tcFilter === key))
      b.onclick = () => { tcFilter = key; tcPage = 1; renderTestCasesPanel() }
      chips.append(b)
    }
    const protCount = tcCache.filter(x => x.protected).length
    const filterBar = el('div'); filterBar.className = 'row'
    const countChip = el('span'); countChip.className = 'info-chip'
    countChip.append(UI_ICONS.box(), el('span', '共 ' + tcCache.length + ' 个用例'), el('strong', '基线 ' + protCount))
    filterBar.append(chips, countChip)
    toolbar.append(search, filterBar)
    box.append(toolbar)
    const filtered = tcCache.filter(x => {
      if (tcFilter === 'protected' && !x.protected) return false
      if (tcQuery && !(x.name + ' ' + x.file).toLowerCase().includes(tcQuery.toLowerCase())) return false
      return true
    })

    const PAGE = 10
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE))
    tcPage = Math.min(Math.max(1, tcPage), pages)
    const rows = el('div'); rows.className = 'skill-list'
    for (const item of filtered.slice((tcPage - 1) * PAGE, tcPage * PAGE)) {
      const row = el('button'); row.type = 'button'; row.className = 'record'
      const head = el('div'); head.className = 'record-head'
      head.append(el('strong', item.name), item.protected ? pill('保护基线', 'ok') : pill('普通用例'))
      row.append(head, el('small', item.file || '保护基线用例（路径未知）'))
      row.onclick = () => openTestCaseDetail(item)
      rows.append(row)
    }
    if (!rows.children.length) {
      const empty = el('p', '没有匹配的用例'); empty.className = 'muted'
      empty.style.padding = '18px'; empty.style.textAlign = 'center'
      rows.append(empty)
    }
    box.append(rows)
    const pager = el('div'); pager.className = 'pager-bar'
    const prev = el('button', '上一页'); prev.type = 'button'; prev.className = 'sm'; prev.disabled = tcPage <= 1
    prev.onclick = () => { tcPage--; renderTestCasesPanel() }
    const nxt = el('button', '下一页'); nxt.type = 'button'; nxt.className = 'sm'; nxt.disabled = tcPage >= pages
    nxt.onclick = () => { tcPage++; renderTestCasesPanel() }
    pager.append(prev, el('small', `第 ${tcPage} / ${pages} 页`), nxt)
    box.append(pager)
    search.addEventListener('input', () => { tcQuery = search.value; tcPage = 1; renderTestCasesPanel(); const el2 = $('testCasesPanel')?.querySelector('input'); if (el2) { el2.focus(); el2.setSelectionRange(el2.value.length, el2.value.length) } })
  }

  async function openTestCaseDetail(item) {
    const body = $('testCaseBody')
    const skel = el('div'); skel.className = 'skel-wrap'
    const st = el('div'); st.className = 'skel-status'
    const sp = el('span'); sp.className = 'ui-spinner'; sp.setAttribute('aria-hidden', 'true')
    st.append(sp, el('span', '正在加载用例源码…'))
    const sb = el('div'); sb.className = 'skel-box'
    for (const cls of ['w-90', 'w-75', 'w-60']) { const l = el('div'); l.className = 'skel-line ' + cls; sb.append(l) }
    skel.append(st, sb)
    body.replaceChildren(skel)
    $('testCaseTitle').textContent = item.name.slice(0, 60)
    $('testCaseDialog').showModal?.() || ($('testCaseDialog').open = true)
    try {
      const d = await bound('modules_manage', { action: 'test_case_detail', file: item.file, name: item.name })
      const hero = el('div'); hero.className = 'modal-hero'
      const hHead = el('div'); hHead.className = 'modal-hero-head'
      const hIcon = el('span'); hIcon.className = 'state-icon is-sm ' + (d.protected ? (d.failing ? 'is-warn' : 'is-ok') : 'is-info')
      hIcon.append(UI_ICONS.fileCode())
      const hCopy = el('div'); hCopy.style.minWidth = '0'; hCopy.style.flex = '1'
      hCopy.append(el('h3', item.name), el('small', d.file || '路径未知'))
      hHead.append(hIcon, hCopy)
      const chips = el('div'); chips.className = 'info-chip-row'
      chips.append(pill(d.protected ? (d.failing ? '保护基线内（历史失败）' : '保护基线保护中') : '未加入保护基线', d.protected ? (d.failing ? 'warn' : 'ok') : ''))
      const rChip = el('span'); rChip.className = 'info-chip'
      rChip.append(UI_ICONS.box(), el('span', '运行器'), el('strong', d.runner || 'node-test'))
      chips.append(rChip)
      hero.append(hHead, chips)

      const pre = el('pre'); pre.className = 'mono code-block'; pre.style.maxHeight = '360px'; pre.style.overflow = 'auto'
      pre.textContent = d.snippet || ''
      const foot = el('div'); foot.className = 'panel-footer mt-md'
      const note = el('span'); note.className = 'panel-foot-note is-accent'
      note.append(UI_ICONS.shield(), el('span', '仅只读预览源码，不会修改项目文件'))
      const acts = el('div'); acts.className = 'panel-foot-actions'
      const cp = el('button', '复制文件路径'); cp.type = 'button'; cp.className = 'sm'
      cp.onclick = () => copyText(d.file, '已复制文件路径', cp)
      acts.append(cp)
      foot.append(note, acts)
      body.replaceChildren(hero, pre, foot)
    } catch (e) {
      const card = el('div'); card.className = 'state-card'
      const ic = el('div'); ic.className = 'state-icon is-danger'
      ic.append(UI_ICONS.alert())
      card.append(ic, el('h2', '无法读取用例源码'), el('p', e.message || '请稍后重试。'))
      body.replaceChildren(card)
    }
  }

  async function openBaselineDetailModal() {
    const body = $('baselineBody')
    const skel = el('div'); skel.className = 'skel-wrap'
    const st = el('div'); st.className = 'skel-status'
    const sp = el('span'); sp.className = 'ui-spinner'; sp.setAttribute('aria-hidden', 'true')
    st.append(sp, el('span', '正在加载基线信息…'))
    const sb = el('div'); sb.className = 'skel-box'
    for (const cls of ['h-lg', 'w-75', 'w-60']) { const l = el('div'); l.className = 'skel-line ' + cls; sb.append(l) }
    skel.append(st, sb)
    body.replaceChildren(skel)
    $('baselineDialog').showModal?.() || ($('baselineDialog').open = true)
    try {
      const [{ detail: cur }, { history }] = await Promise.all([
        bound('modules_manage', { action: 'baseline_detail' }),
        bound('modules_manage', { action: 'baseline_history' }),
      ])
      body.replaceChildren()
      if (!cur) {
        const card = el('div'); card.className = 'state-card'
        const ic = el('div'); ic.className = 'state-icon is-info'
        ic.append(UI_ICONS.shield())
        card.append(ic, el('h2', '尚未建立保护基线'), el('p', '开启自动基线或手动点击「运行并建立基线」后，将在此记录受保护用例与历史变更。'))
        body.append(card)
      } else {
        const hero = el('div'); hero.className = 'modal-hero'
        const hHead = el('div'); hHead.className = 'modal-hero-head'
        const hIcon = el('span'); hIcon.className = 'state-icon is-sm is-ok'
        hIcon.append(UI_ICONS.shield())
        const hCopy = el('div')
        hCopy.append(el('h3', '当前使用中的保护基线'),
          el('small', String(cur.commit || '').slice(0, 12) + (cur.at ? ' · ' + when(cur.at) : '')))
        hHead.append(hIcon, hCopy)
        const chips = el('div'); chips.className = 'info-chip-row'
        const mkChip = (label, val) => {
          const c = el('span'); c.className = 'info-chip'
          c.append(UI_ICONS.box(), el('span', label), el('strong', val))
          return c
        }
        chips.append(
          mkChip('运行器', cur.runner || '未知'),
          mkChip('总计', cur.total + ' 项'),
          mkChip('跳过', (cur.skipped || 0) + ' 项'),
        )
        chips.append(pill(`${cur.failing.length} 项历史失败`, cur.failing.length ? 'warn' : 'ok'))
        if (cur.recoveredCount) chips.append(pill(`已恢复 ${cur.recoveredCount} 项`, 'ok'))
        hero.append(hHead, chips)
        if (cur.requirement) hero.append(stat('保护说明', cur.requirement))
        body.append(hero)
        renderCaseList(body, cur.caseDetails || [])
      }
      const hFold = el('details'); hFold.className = 'fold-sub'
      hFold.append(el('summary', `历史保护基线（${history.length}）`))
      if (!history.length) hFold.append((() => { const p = el('small', '暂无历史基线记录'); p.className = 'muted'; return p })())
      for (const h of history) {
        const hb = el('button', `${when(h.archivedAt || h.at).slice(0, 16)} · ${String(h.commit || '').slice(0, 8)} · ${h.total} 项 / ${h.failing} 失败 · ${h.reason === 'reset' ? '已重置' : '已替换'}`)
        hb.type = 'button'; hb.className = 'history-row-btn'
        hb.onclick = async () => {
          try {
            const { detail: old } = await bound('modules_manage', { action: 'baseline_detail', id: h.historyId })
            if (old) {
              const hero = el('div'); hero.className = 'modal-hero'
              const hHead = el('div'); hHead.className = 'modal-hero-head'
              const hIcon = el('span'); hIcon.className = 'state-icon is-sm is-info'
              hIcon.append(UI_ICONS.clock())
              const hCopy = el('div')
              hCopy.append(el('h3', '历史保护基线（已归档，仅供参考）'),
                el('small', String(old.commit || '').slice(0, 12) + ' · 建立于 ' + when(old.at)))
              hHead.append(hIcon, hCopy)
              const chips = el('div'); chips.className = 'info-chip-row'
              const mkChip = (label, val) => { const c = el('span'); c.className = 'info-chip'; c.append(UI_ICONS.box(), el('span', label), el('strong', val)); return c }
              chips.append(mkChip('运行器', old.runner || '未知'), mkChip('规模', old.total + ' 项'))
              hero.append(hHead, chips)
              const back = el('button', '返回当前基线'); back.type = 'button'; back.className = 'sm ghost-btn mb-sm'
              back.style.marginBottom = '10px'
              back.onclick = () => openBaselineDetailModal()
              body.replaceChildren(back, hero)
              renderCaseList(body, old.caseDetails || [])
            }
          } catch (e) {
            notify('读取历史基线失败：' + e.message, true)
          }
        }
        hFold.append(hb)
      }
      body.append(hFold)
    } catch (e) {
      const card = el('div'); card.className = 'state-card'
      const ic = el('div'); ic.className = 'state-icon is-danger'
      ic.append(UI_ICONS.alert())
      card.append(ic, el('h2', '读取基线信息失败'), el('p', e.message || '请稍后重试。'))
      body.replaceChildren(card)
    }
  }

  function renderCaseList(container, caseDetails) {
    const wrap = el('details'); wrap.className = 'fold-sub'
    wrap.append(el('summary', `基线用例列表（${caseDetails.length}）`))
    const listBox = el('div'); listBox.className = 'scroll-list'
    const renderRows = q => {
      listBox.replaceChildren()
      const list = caseDetails.filter(x => !q || x.name.toLowerCase().includes(q.toLowerCase()))
      for (const x of list.slice(0, 200)) {
        const row = el('div'); row.className = 'modal-case-row'
        const name = el('span', x.name.slice(0, 80)); name.className = 'modal-case-name'
        row.append(name, pill(x.status === 'failing' ? '历史失败' : x.status === 'recovered' ? '已恢复' : '通过', x.status === 'failing' ? 'warn' : 'ok'))
        listBox.append(row)
      }
    }
    const search = el('input'); search.placeholder = '搜索基线用例…'; search.style.width = '100%'; search.style.marginBottom = '6px'; search.style.background = 'var(--paper)'
    search.oninput = () => renderRows(search.value)
    wrap.append(search, listBox)
    renderRows('')
    container.append(wrap)
  }

  async function openGlobalSettingsView(focusKey = '') {
    if (busy) return
    const existing = $('globalSettings')
    if (existing) {
      const target = focusKey ? existing.querySelector('[data-section="' + focusKey + '"]') : existing
      if (target) { if (target.tagName === 'DETAILS') target.open = true; highlightElement(target) }
      return
    }
    globalViewReturn = $('chooser').hidden === false ? 'chooser' : 'console'
    globalSettingsChanged = false
    let ctx
    try { ctx = await getGlobalContext() } catch (e) { return notify('无法读取全局配置：' + e.message, true) }
    if (!ctx.binding || !ctx.overview) return notify('请先添加或选择一个项目后再配置全局默认', true)
    hideConnectingShell()
    $('chooser').hidden = true
    $('console').hidden = true
    const panel = el('section'); panel.id = 'globalSettings'
    const head = el('div'); head.className = 'row heading'
    const titleWrap = el('div')
    titleWrap.append(el('h2', '全局设置'), el('p', '所有项目的默认配置；单个项目可在各自的「设置」中单独覆盖。'))
    titleWrap.lastChild.className = 'muted section-sub'
    titleWrap.lastChild.style.marginTop = '4px'
    const backBtn = el('button', '返回'); backBtn.type = 'button'; backBtn.id = 'closeGlobalSettings'
    backBtn.onclick = () => closeGlobalSettings(true)
    head.append(titleWrap, backBtn)
    panel.append(head)
    const body = el('div'); body.className = 'global-body'
    panel.append(body)
    document.querySelector('main').append(panel)

    // 1. Global policy form
    const policyCard = el('div'); policyCard.className = 'section-card'; policyCard.dataset.section = 'policy'
    policyCard.append(el('h3', '全局检查策略'))
    const polHint = el('p', '未单独配置的项目将继承以下策略。'); polHint.className = 'section-sub'
    policyCard.append(polHint)
    const polFields = el('div')
    const gInputs = {}
    const refreshRevision = async () => (await tool('project_overview', { binding: ctx.binding, view: 'full' })).revision
    for (const [key, [label, choices, desc]] of Object.entries(fields)) {
      const input = el(choices ? 'select' : 'input')
      input.id = 'g_' + key
      input.title = desc || label
      if (choices) {
        input.add(new Option('默认（' + valueText(key, ctx.overview.layers.defaults[key]) + '）', ''))
        for (const [code, text] of Object.entries(choices)) input.add(new Option(text, key === 'foregroundBudgetMs' ? (code === 'unlimited' ? '2147483647' : String(Number(code) * 1000)) : code))
      }
      const gv = ctx.overview.layers.global?.[key]
      if (choices && gv !== undefined && ![...input.options].some(o => o.value === String(gv))) {
        input.add(new Option('当前值（' + valueText(key, gv) + '）', String(gv)))
      }
      input.value = gv === undefined ? '' : String(gv)
      input.placeholder = key === 'foregroundBudgetMs' ? (ctx.overview.layers.defaults.foregroundBudgetMs / 60000) + ' 分钟' : '内置默认：' + valueText(key, ctx.overview.layers.defaults[key])
      const wrap = el('label'); wrap.className = 'row field'
      wrap.append(el('span', label), input)
      polFields.append(wrap)
      gInputs[key] = input
    }
    const polBar = el('div'); polBar.className = 'panel-footer mt-md'
    const polMsg = el('span', '修改后立即作为新项目及继承项目的默认策略'); polMsg.className = 'panel-foot-note is-accent'
    const polActions = el('div'); polActions.className = 'panel-foot-actions'
    const polSave = el('button', '保存全局检查策略'); polSave.type = 'button'; polSave.className = 'primary'
    polSave.onclick = () => {
      const patch = {}
      const prevGlobal = ctx.overview.layers.global || {}
      let hasChange = false
      for (const [key, input] of Object.entries(gInputs)) {
        if (input.value === '') {
          patch[key] = null
          if (prevGlobal[key] !== undefined) hasChange = true
          continue
        }
        let val = input.value
        if (key === 'foregroundBudgetMs') val = Number(val)
        else if (key === 'namespaceWarnings' || key === 'autoBaseline') val = val === 'true'
        patch[key] = val
        if (prevGlobal[key] !== val) hasChange = true
      }
      if (!hasChange) {
        polMsg.textContent = '全局门禁策略没有变化。'
        notify('全局门禁策略没有变化', 'ok')
        return
      }
      perform(async () => {
        const rev = await refreshRevision()
        await tool('settings_update', { binding: ctx.binding, scope: 'global', revision: rev, operationId: operationId(), patch })
        const nextGlobal = { ...prevGlobal }
        for (const [k, v] of Object.entries(patch)) {
          if (v === null) delete nextGlobal[k]
          else nextGlobal[k] = v
        }
        ctx.overview.layers.global = nextGlobal
        globalSettingsChanged = true
        polMsg.textContent = '已保存全局门禁策略。'
        notify('全局门禁策略已保存', 'ok')
      })
    }
    polActions.append(polSave)
    polBar.append(polMsg, polActions)
    policyCard.append(polFields, polBar)
    body.append(policyCard)

    // 2. Global gate model
    const modelCard = el('details'); modelCard.className = 'section-card'; modelCard.open = true; modelCard.dataset.section = 'model'
    const modelSummary = el('summary', '全局分析模型')
    modelCard.append(modelSummary)
    const modelDiv = el('div')
    modelCard.append(modelDiv)
    body.append(modelCard)
    renderGateModel(ctx.overview.gateModel, {
      scope: 'global', container: modelDiv, isGlobal: true, summaryEl: modelSummary, ctxBinding: ctx.binding,
      onMutated: () => { globalSettingsChanged = true },
      reloadModel: async () => {
        const ov = await tool('project_overview', { binding: ctx.binding, view: 'full' })
        current && (current.gateModel = ov.gateModel)
        return ov.gateModel
      },
    })

    if (focusKey) {
      const target = body.querySelector('[data-section="' + focusKey + '"]')
      if (target) {
        if (target.tagName === 'DETAILS') target.open = true
        setTimeout(() => highlightElement(target), 60)
      }
    } else {
      panel.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }

  function populate(value, { preserveFilters = false, fromPoll = false } = {}) {
    const switchingProject = current?.project.binding !== value.project?.binding
    if (switchingProject) {
      leaveProject()
      $('requirement').value = ''
      $('modeHelp').hidden = true
      $('explainModes').setAttribute('aria-expanded','false')
      if ($('assets')) {
        const emptyAssets = el('p', '输入关键词或直接点击「查找」，浏览可复用的测试与共享方法。')
        emptyAssets.className = 'muted'
        $('assets').replaceChildren(emptyAssets)
      }
      if ($('moreAssets')) $('moreAssets').hidden = true
      assetOffset = 0; assetNext = null; lastAssetQuery = ''; assetTotals = { methods: 0, tests: 0 }
      if ($('assetQuery')) $('assetQuery').value = ''
      selectedRunId = null
      settingsDirty = modelDirty = false
      gateModelScope = 'project'
      gateModelDrafts = { project: null, global: null }
      lastModelTestResult = null
      snapshotGateModelDraft = null
      pinnedTask = null
      lastDiagSig = lastFamilySig = lastQualitySig = lastQaSig = lastModelSig = ''
      hideTaskList()
      activeFamilyPhase = ''
      pendingSkillReview = null
      lastDiagnosedRunId = null
      $('importSkillName').value = ''
      $('importSkillContent').value = ''
      $('importSkillFile').value = ''
      $('importSkillReport').hidden = true
      $('importSkillReport').replaceChildren()
      $('confirmImportSkill').hidden = true
      for (const item of $('console').querySelectorAll('details.fold-sub')) {
        item.open = false
      }
      for (const id of ['policySection', 'testCasesBox', 'taskFoldBox']) {
        if ($(id)) $(id).open = true
      }
      for (const id of ['gateModelBox', 'skillsLibBox']) {
        if ($(id)) $(id).open = false
      }
    }
    if (!value.project) { resetChooser(value); current = undefined; return }
    current = value
    previousProject = {
      binding: value.project.binding,
      workspace: listing?.projects.find(p => p.binding === value.project.binding || value.project.root.startsWith(p.root + (p.root.includes('\\') ? '\\' : '/')))?.binding || value.project.binding,
    }
    hideConnectingShell()
    $('chooser').hidden = true
    $('console').hidden = false
    $('hostName').textContent = hostLabel(value.host)
    $('title').textContent = value.project.name
    $('path').textContent = value.project.root
    if (!fromPoll || value.message) notify(value.message || '')
    const { lastRun: r, values: v, capabilities: c } = current

    if (value.task?.id === pinnedTask?.id) pinnedTask = null
    taskInfo(pinnedTask || value.task)
    renderTaskBanner(value.task)
    if (selectedTab === 'assetsTab') { tcCache = []; renderTestCasesPanel() }
    if ($('recentTasks')) $('recentTasks').hidden = !value.task
    if ($('startTaskChat')) $('startTaskChat').hidden = !!value.task || !hostCapabilities?.message

    const flow = value.taskFlow
    const TASK_FLOW_LABELS = ['继承历史故障输入', '捕获精确故障输入', '变更驱动新增输入', '历史故障输入重放', '单次耗时 均值 / P95']
    if ($('taskFlow')) $('taskFlow').replaceChildren(...(flow ? [
      stat('任务操作', flow.calls + ' 次'), stat('工具拒绝', flow.rejected + ' 次'),
      stat('重复同类拒绝', flow.repeated + ' 次'), stat('重试获受理', flow.recovered + ' 次'),
      stat('操作累计耗时', formatDuration(flow.durationMs)),
      ...(flow.trend ? [stat('单次耗时 均值 / P95', formatDuration(flow.trend.avgMs) + ' / ' + formatDuration(flow.trend.p95Ms))] : []),
      ...Object.entries({runnerMs:'测试与构建进程',startupMs:'启动至首个测试进程',workersMs:'测试进程活动窗口',drainMs:'末个测试进程退出后',
        gitMs:'资产与快照 Git 操作',indexMs:'读取与索引',recordMs:'运行记录保存',saveMs:'任务保存',
        parsedFiles:'解析文件',reusedFiles:'复用解析结果'}).filter(([key]) => flow.cost?.[key] != null)
        .map(([key, label]) => stat(label, key.endsWith('Ms') ? formatDuration(flow.cost[key]) : flow.cost[key] + ' 次')),
      ...Object.entries(flow.reasons || {}).map(([code, count]) => stat(reasons[code] || code, count + ' 次')),
      el('small','仅统计本项目任务写入及验证请求，含测试执行时间。重试获受理不代表验收通过。刷新后更新。')
    ] : [el('small','暂无可读取的统计记录')]))

    // Overview primary card
    $('result').textContent = r ? outcome(r) : value.runner ? '还没有运行过测试' : '没找到测试入口'
    $('result').dataset.state = r?.decision === 'block' ? 'failed' : r?.testResult || ''
    const tone = runTone(r)
    $('runCard').dataset.tone = tone || 'accent'
    $('resultIcon').className = 'state-icon ' + (tone ? 'is-' + tone : 'is-accent')
    $('resultIcon').replaceChildren(
      tone === 'ok' ? UI_ICONS.check() :
      tone === 'danger' ? UI_ICONS.xCircle() :
      tone === 'warn' ? UI_ICONS.alert() :
      UI_ICONS.play()
    )
    $('latestDetail').hidden = !r?.id
    $('lastLabel').title = r?.id || ''
    renderActivity(value)
    const sp = $('statusPill')
    if (r) {
      sp.textContent = decisions[r.decision] || triggers[r.trigger] || ''
      const tone = runTone(r)
      sp.className = 'pill' + (tone ? ' pill-' + tone : '')
      sp.hidden = !sp.textContent
    } else sp.hidden = true
    $('details').textContent = r ? info(r) : value.runner ? '已识别 ' + value.runner + '，可直接运行。' : '请选择包含测试配置的子目录，或在此项目中配置测试命令。'
    $('lookInside').hidden = !!value.runner
    $('explainModes').hidden = !value.runner
    $('runDelivery').hidden = $('runFeedback').hidden = !value.runner
    $('run').hidden = !value.runner
    $('lookInside').className = 'primary'
    if (!value.runner && r) $('details').textContent += '。当前未识别测试入口，请浏览子目录。'
    // 展示后端返回的具体原因 messages（如入口与保护基线不一致）及下一步建议
    if (r?.messages?.length) $('details').textContent = info(r) + ' — ' + r.messages.slice(0, 2).join(' ')
    const rebuildBtn = $('rebuildBaseline')
    if (rebuildBtn) rebuildBtn.hidden = !(r?.reason === 'runner-changed' || r?.referenceOnly)
    $('lastLabel').textContent = r ? '最近一次测试' : '测试状态'
    if (r?.pending && /timeout/.test(r.reason)) $('details').textContent += '。可在「设置 → 等待上限」中延长等待时间。'
    const noRunner = !value.runner
    $('run').disabled = $('runDelivery').disabled = $('runFeedback').disabled = runInFlight || noRunner
    if (value.liveProgress?.active) { liveProgressData = value.liveProgress; startLiveProgressPolling() }
    else if (value.background?.active) { startLiveProgressPolling() }
    else if (!runInFlight) { stopLiveProgressPolling() }
    $('askFailure').hidden = !(hostCapabilities?.message && r && (r.decision === 'block' || r.testResult === 'failed'))

    const b = value.protection, q = value.quality, bg = value.background, gs = value.gateStatus
    $('pending').textContent = bg?.active ? '完成后将自动刷新结果' : bg?.error || (r?.pending ? '验证未完成' : '')
    $('resume').hidden = !!bg?.active || !r?.pending || r.module !== '.' || r.trigger === 'background' || !/(?:-timeout|^retry-pending)$/.test(r.reason)
    syncRunProgress()
    syncPolling()

    const ab = value.autoBaseline
    $('protection').textContent = b ? [b.commit.slice(0, 10), b.total + ' 项', b.skipped + ' 跳过', b.failing + ' 项历史失败未确认恢复', b.requirement].filter(Boolean).join(' · ')
      : ab?.state === 'running' ? '正在后台按当前提交 (' + (ab.commit || '').slice(0, 10) + ') 自动建立保护基线…'
      : ab?.state === 'skipped' ? '自动基线已跳过（当前提交暂无可执行用例）'
      : '尚未建立修改前基线'
    $('prepareOptions').hidden = !!b || ab?.state === 'running' || !['node-test','pytest','vitest','jest'].includes(value.runner)
    $('resetGateWrap').hidden = !value.host?.surfaces?.mcpAppsUi || !(b || gs?.hasBaseline || gs?.everGreen || gs?.dirty?.length || (gs?.quarantine && Object.keys(gs.quarantine).length))

    const diagSig = JSON.stringify(gs || null)
    if (!fromPoll || diagSig !== lastDiagSig) { lastDiagSig = diagSig; renderGateDiag(gs) }

    if (q) {
      const qualSig = JSON.stringify([q, value.reasonBreakdown || null])
      if (!fromPoll || qualSig !== lastQualitySig) {
        lastQualitySig = qualSig
        const qNodes = [
          stat('收工等待 P95', q.p95Ms == null ? '暂无数据' : formatDuration(q.p95Ms) + ' · ' + q.stopSamples + ' 次'),
          stat('人工误拦 / 人工复核', q.reviewed ? q.falseBlocks + ' / ' + q.reviewed + ' · ' + (100 * q.falseBlockRate).toFixed(1) + '%' : '暂无人工样本'),
          stat('模型误拦 / 模型复核', q.modelReviewed ? q.modelFalseBlocks + ' / ' + q.modelReviewed : '暂无模型样本'),
          stat('未复核拦截', q.samples ? q.unreviewed : '暂无数据'),
          stat('已报告漏测 / 假绿', q.missed + q.falseGreen ? q.missed + ' / ' + q.falseGreen : '暂无数据'),
        ]
        qNodes[0].title = '最近 50 次自动收工检查中，95% 的检查等待时长不超过这个时间'
        qNodes[1].title = '人工确认为误拦的次数占已复核拦截的比例'
        qNodes[2].title = '被门禁拦截但还没人工确认原因的运行次数'
        if (value.reasonBreakdown?.length) {
          const label = el('p', '近期未一次通过的常见原因（点击可查看对应记录）：')
          label.className = 'section-sub'
          label.style.marginTop = '8px'
          const list = el('div'); list.className = 'reason-list'; list.id = 'reasonBreakdown'
          for (const item of value.reasonBreakdown.slice(0, 8)) {
            const b = el('button', `${reasons[item.reason] || item.reason} · ${item.count}`)
            b.type = 'button'; b.className = 'sm'
            b.title = '筛选运行记录里这条原因的历史记录'
            b.onclick = () => {
              $('filter').value = ''
              reviewFilterByReason(item.reason, reasons[item.reason] || item.reason)
            }
            list.append(b)
          }
          qNodes.push(label, list)
        }
        $('quality').replaceChildren(...qNodes)
      }
    }

    const isWorkspaceRoot = value.project.workspaceBound === true
    const automatic = c.automatic && value.host?.surfaces?.stopHook && isWorkspaceRoot
    const native = automatic && value.host.host === 'antigravity'
    const agUnknownRoot = !isWorkspaceRoot && c.automatic && value.host?.surfaces?.stopHook &&
      value.host.host === 'antigravity' && !value.host?.surfaces?.rootsBinding
    const metaCell = (label, value, title) => {
      const cell = el('div'); cell.className = 'meta-cell'
      const vEl = el('strong', value)
      if (title) vEl.title = title
      cell.append(el('small', label), vEl)
      return cell
    }
    const activeMode = v.gateMode || 'smart'
    const sumGrid = el('div'); sumGrid.className = 'meta-grid-2'
    sumGrid.append(
      metaCell('测试工具', value.runner || '未识别'),
      metaCell('运行模式', gateModeNames[activeMode] || '智能模式'),
      metaCell('等待上限', valueText('foregroundBudgetMs', v.foregroundBudgetMs)),
      metaCell('基线保护', b ? `已建立 · ${b.total} 项` : '尚未建立')
    )
    $('summary').replaceChildren(sumGrid)
    const mb = $('modeBar')
    if (mb) {
      mb.replaceChildren()
      const modeDefs = [
        ['smart', '智能模式', '快检 · 闭环'],
        ['standard', '标准模式', '受影响 · 全量'],
        ['strict', '严格模式', '全量 · 严拦'],
      ]
      for (const [code, label, sub] of modeDefs) {
        const btn = el('button')
        btn.type = 'button'
        btn.className = 'mode-step' + (activeMode === code ? ' current' : '')
        btn.dataset.mode = code
        btn.setAttribute('aria-pressed', String(activeMode === code))
        btn.append(el('span', label), el('small', sub))
        btn.title = gateModeDescs[code]
        btn.onclick = () => {
          if (busy || activeMode === code) return
          perform(async () => {
            await bound('settings_update', { scope: 'project', revision: current.revision, operationId: operationId(), patch: { gateMode: code } })
            await refreshOverview()
            notify(`已切换到${label}`, 'ok')
          })
        }
        mb.append(btn)
      }
    }
    if ($('modeDesc')) $('modeDesc').textContent = gateModeDescs[activeMode] || ''
    const workspaceHint = agUnknownRoot
      ? 'Antigravity 未向面板传递工作区根列表；若此目录已作为当前会话工作区打开，回复结束时仍会自动收工检查。'
      : !isWorkspaceRoot && value.host?.surfaces?.stopHook
        ? '此目录非当前会话挂载的工作区；在客户端将其作为工作区打开后才会在回复结束时自动检查。'
        : ''
    $('limits').textContent = (native ? '收工自动检查常开；插件对项目仓库 100% 只读。' : workspaceHint) + (c.reasons || []).join(' ')

    const hv = $('hostInfo')
    hv.replaceChildren()
    const srvVer = value.serverVersion || app.appInfo.version
    const verMismatch = srvVer !== app.appInfo.version
    $('envStatusBox').open = verMismatch
    hv.append(
      stat('版本一致性', verMismatch ? `面板 v${app.appInfo.version} / 后端 v${srvVer} 不一致，请重启宿主` : `v${srvVer} · 面板与后端一致`),
      stat('客户端', `${hostLabel(value.host)}${value.host?.surfaces?.mcpAppsUi ? ' · 支持面板' : ''}`),
      stat('自动收工检查', value.host?.surfaces?.stopHook ? '已接入 Stop 钩子（常开）' : '未接入（按需运行）'),
      stat('项目来源', value.project.workspaceBound ? '当前工作区目录' : '手动选择目录'),
      stat('设置作用域', '当前项目设置（全局默认在顶栏「全局设置」）'),
    )
    if ($('sessionFilter')) $('sessionFilter').hidden = false

    if (!preserveFilters) {
      $('sessionOnly').checked = false
      $('filter').value = ''
      appliedFilters = {}
      $('day').value = $('module').value = ''
      appliedReason = null
      historyOffset = 0
      historyOffsetStack = []
      renderFilterChips()
      renderHistoryPage(value.runs)
      syncHistoryPager()
    } else if (!Object.values(appliedFilters).some(Boolean) && !appliedReason && historyOffset === 0) {
      renderHistoryPage(value.runs)
      syncHistoryPager()
    }
    $('recent').hidden = !value.runs.items.length
    $('recentRuns').replaceChildren()
    for (const rItem of value.runs.items.slice(0, 3)) {
      const item = buildRecordButton(rItem)
      item.removeAttribute('aria-current')
      item.onclick = () => inspectRun(rItem.id)
      $('recentRuns').append(item)
    }
    const famSig = JSON.stringify(value.family || null)
    if (!fromPoll || famSig !== lastFamilySig) { lastFamilySig = famSig; renderFamily(value.family) }
    const qaSig = JSON.stringify(value.qa || null)
    if (!fromPoll || qaSig !== lastQaSig) { lastQaSig = qaSig; renderQaPanels(value.qa) }
    const modelSig = JSON.stringify(value.gateModel || null)
    if (!modelDirty && (!fromPoll || (modelSig !== lastModelSig && !document.activeElement?.closest?.('#gateModelPanel')))) {
      lastModelSig = modelSig
      renderGateModel(value.gateModel)
    }
    editor(switchingProject)
    updateTabIndicators()
    if (!fromPoll) tab(selectedTab)
  }
