  function readUiFlag(key) {
    try { return JSON.parse(localStorage.getItem('e2e-suite-ui:' + key) || 'null') } catch { return null }
  }
  function writeUiFlag(key, value) {
    try { localStorage.setItem('e2e-suite-ui:' + key, JSON.stringify(value)) } catch {}
  }
  function bound(name, args, opts = {}) { return tool(name, { binding: current.project.binding, ...args }, opts) }
  function boundWith(binding, name, args, opts = {}) {
    if (!binding) throw Error('缺少有效的项目上下文，请重新打开面板')
    return tool(name, { binding, ...args }, opts)
  }
  async function refreshOverview({ fromPoll = false } = {}) {
    const epoch = viewEpoch
    const binding = current.project.binding
    const opts = fromPoll ? { silent: true } : {}
    const page = await boundWith(binding,'project_overview', {}, opts)
    if (epoch !== viewEpoch || page.project?.binding !== binding) return
    const filtering = Object.values(appliedFilters).some(Boolean) || Boolean(appliedReason) || historyOffset > 0
    const task = pinnedTask && await boundWith(binding,'task_get',{id:pinnedTask.id, view:'full'}, opts)
    const filtered = filtering
      ? await boundWith(binding,'runs_list', { offset: historyOffset, limit: HISTORY_PAGE_SIZE, ...appliedFilters, ...(appliedReason ? { reason: appliedReason } : {}) }, opts)
      : null
    if (epoch !== viewEpoch) return
    if (task) pinnedTask = task
    populate(page, {preserveFilters:true, fromPoll})
    if (filtered) { renderHistoryPage(filtered); syncHistoryPager() }
    if (selectedRunId && selectedTab === 'history') {
      const fresh = await bound('run_detail', {id:selectedRunId}, opts)
      if (epoch !== viewEpoch || fresh.id !== selectedRunId) return
      const hasDraft = !!$('detail').querySelector('.review-box select')?.value || !!$('detail').querySelector('.review-box input')?.value
      const hasAnalysis = !!$('detail').querySelector('.analysis-box')
      if (fresh.review || (!hasDraft && !(fromPoll && hasAnalysis))) renderRunDetail(fresh)
    }
  }

  function lockActions(locked) {
    const selector = '#run,#runDelivery,#runFeedback,#resume,#prepare,#resetGate,#createTask,#verifyTask,#characterize,#recentTasks,#searchAssets,#moreAssets,#more,#applyFilter,#clearFilters,#filter,#sessionOnly,#save,#reset,#reloadSettings,#discardPolicy,#saveProposal,#switch,#add,#useFolder,#back,#returnProject'
    for (const btn of document.querySelectorAll(selector)) {
      if (locked) {
        if (btn.dataset.wasDisabled === undefined) btn.dataset.wasDisabled = String(btn.disabled)
        btn.disabled = true
      } else if (btn.dataset.wasDisabled !== undefined) {
        btn.disabled = btn.dataset.wasDisabled === 'true'
        delete btn.dataset.wasDisabled
      }
    }
    for (const btn of document.querySelectorAll('#gateModelPanel button[type=button],#globalSettings button[type=button],.review-box button[type=button]')) {
      if (btn.dataset.analysis) continue
      if (locked) {
        if (btn.dataset.wasDisabled === undefined) btn.dataset.wasDisabled = String(btn.disabled)
        btn.disabled = true
      } else if (btn.dataset.wasDisabled !== undefined) {
        btn.disabled = btn.dataset.wasDisabled === 'true'
        delete btn.dataset.wasDisabled
      }
    }
    if (!locked && current) {
      const noRunner = !current.runner
      $('run').disabled = $('runDelivery').disabled = $('runFeedback').disabled = runInFlight || noRunner
      $('save').disabled = !$('reloadSettings').hidden
    }
  }
  async function perform(action, opts = false) {
    const quiet = typeof opts === 'boolean' ? opts : !!opts?.quiet
    const trigger = typeof opts === 'object' && opts?.trigger ? opts.trigger : null
    if (busy || !ready) return false
    busy = true
    const focused = document.activeElement
    const loadingBtn = trigger || (!quiet && focused?.tagName === 'BUTTON' && focused.id !== 'refresh' && focused.closest('#console,#chooser') ? focused : null)
    activeTrigger = loadingBtn
    if (loadingBtn) loadingBtn.classList.add('btn-loading')
    if (!quiet) lockActions(true)
    $('console').setAttribute('aria-busy', 'true')
    $('refresh').disabled = true
    $('dismissMsg').hidden = true
    try { await action(); return true }
    catch (e) {

      if (/绑定已失效|路径已变化|ENOENT/.test(e.message)) {
        added.clear()
        current = undefined
        previousProject = null
        stopPolling()
        $('console').hidden = true
        try { resetChooser(await projectList()) }
        catch { $('chooser').hidden = true }
        notify('项目目录已变化，请重新选择。', true)
      } else if (/inputSchema validation|unknown tool|不支持的 view/i.test(e.message)) {
        notify('客户端仍在使用旧版工具，请刷新插件并重新打开「测试门禁」。', true)
      } else notify(e.message, true)
      return false
    } finally {
      busy = false
      if (activeTrigger) { activeTrigger.classList.remove('btn-loading'); activeTrigger = null }
      if (!quiet) lockActions(false)
      $('console').setAttribute('aria-busy', 'false')
      $('refresh').disabled = false
      if ($('statusBar').classList.contains('loading')) notify('')
      $('dismissMsg').hidden = !$('message').textContent
      if (focused?.isConnected && document.activeElement === document.body) focused.focus({preventScroll:true})
    }
  }
  function formatSettingReceipt(res) {
    const c = res?.change
    if (!c) return res?.message || '设置已保存，下次调度生效。'
    const diffs = []
    for (const key of new Set([...Object.keys(c.before || {}), ...Object.keys(c.after || {})])) {
      if (c.before?.[key] === c.after?.[key]) continue
      diffs.push((fields[key]?.[0] || key) + ': ' + valueText(key, c.before?.[key]) + ' → ' + valueText(key, c.after?.[key]))
    }
    const diffsText = diffs.length > 3 ? diffs.slice(0, 3).join('；') + ' 等 ' + diffs.length + ' 项' : diffs.join('；')
    const parts = [
      c.reverts ? '设置已撤销' : '设置已保存',
      res.project?.name || '',
      c.scope ? (scopes[c.scope] || c.scope) : '',
      diffsText,
    ].filter(Boolean)
    return parts.join(' · ') + '（下次调度生效）'
  }
  function change(name, data, id) {
    const args = { scope: editorScope, revision: editorRevision, operationId: id, ...data }
    return perform(async () => {
      const res = await bound(name, args)
      settingsDirty = false
      populate(res)
      if (res?.change) notify(formatSettingReceipt(res), 'ok')
    })
  }
  async function runTests(opts = {}, singleUse = false) {
    if (runInFlight || !ready) return
    const run = startProjectRun()
    try {
      const r = await boundWith(run.binding,'project_run', { ...opts, requestId:run.requestId, view: 'panel' })
      if (!ownsRun(run)) return
      if (r?.cancelled) {
        notify(r.message || '已手动停止本次测试运行')
        await refreshOverview()
        return
      }
      const page = r.page || await boundWith(run.binding,'project_overview', {})
      if (!ownsRun(run) || page.project?.binding !== run.binding) return
      if (singleUse) {
        settingsDirty = false
      }
      tab('overview')
      populate(page)
      if (!r.runId) notify(r.messages?.join(' ') || outcome(r), true)
      else notify('')
    } catch (e) {
      if (ownsRun(run)) notify(e.message || '运行失败', true)
    } finally {
      finishProjectRun(run)
    }
  }
  async function loadRecords(offset, opts = {}) {
    return perform(async () => {
      const resetting = offset === 0 && !opts.popOffset
      if (resetting) {
        historyOffset = 0
        historyOffsetStack = []
        appliedFilters = { sessionOnly: $('sessionOnly').checked }
        if ($('filter').value === 'unreviewed') appliedFilters.unreviewed = true
        else if ($('filter').value) appliedFilters.decision = $('filter').value
        if ($('module').value.trim()) appliedFilters.module = $('module').value.trim()
        if ($('day').value) {
          const date = new Date($('day').value + 'T00:00:00')
          if (Number.isFinite(date.getTime())) {
            appliedFilters.from = date.getTime()
            appliedFilters.until = date.setDate(date.getDate() + 1)
          } else {
            return notify('运行日期格式无效', true)
          }
        }
        renderFilterChips()
      }
      const targetOffset = resetting ? 0 : offset
      const args = { offset: targetOffset, limit: HISTORY_PAGE_SIZE, ...appliedFilters, ...(appliedReason ? { reason: appliedReason } : {}) }
      const page = await bound('runs_list', args)
      if (!resetting) {
        if (opts.pushOffset !== undefined) historyOffsetStack.push(opts.pushOffset)
        else if (opts.popOffset && historyOffsetStack.length) historyOffsetStack.pop()
        historyOffset = targetOffset
      }
      selectedRunId = null
      for (const b of $('records').querySelectorAll('.record')) b.removeAttribute('aria-current')
      renderHistoryPage(page)
      syncHistoryPager()
      notify(page.unreadable ? '部分历史记录无法读取。' : '')
    })
  }
  function searchAssetsPage(append = false) {
    const view = $('assets')
    if (!view) return
    perform(async () => {
      const query = append ? lastAssetQuery : ($('assetQuery')?.value.trim() || '')
      if (!append) { lastAssetQuery = query; assetOffset = 0 }
      const assets = await bound('task_assets', { ...(query ? { query } : {}), offset: assetOffset })
      if (!append) {
        view.replaceChildren()
        assetTotals = { methods: 0, tests: 0 }
      }
      if (!append && !assets.methods.length && !assets.tests.length) {
        const empty = el('p','没有匹配的测试或方法，请检查关键词或清空后查看全部。')
        empty.className = 'empty-state'
        view.append(empty)
        if ($('moreAssets')) $('moreAssets').hidden = true
        return notify('')
      }
      if (assets.methods.length) {
        let mGroup = $('assetMethods')
        if (!mGroup) {
          mGroup = el('div'); mGroup.id = 'assetMethods'
          mGroup.append(el('h2', '方法 · 0'))
          view.append(mGroup)
        }
        assetTotals.methods += assets.methods.length
        mGroup.querySelector('h2').textContent = '方法 · ' + assetTotals.methods
        for (const m of assets.methods) {
          const row = el('div'); row.className = 'asset-row'
          const head = el('div'); head.className = 'row'
          const cp = el('button', m.id); cp.type = 'button'; cp.className = 'plain link sm mono'
          cp.onclick = () => copyText(m.id, '已复制方法 ID', cp)
          head.append(cp, el('small', m.purpose || m.inputs || ''))
          row.append(head, el('small', '调用方候选 · ' + (m.callers?.join('、') || '未识别')))
          mGroup.append(row)
        }
      }
      if (assets.tests.length) {
        let tGroup = $('assetTests')
        if (!tGroup) {
          tGroup = el('div'); tGroup.id = 'assetTests'
          tGroup.append(el('h2', '测试文件 · 0'))
          view.append(tGroup)
        }
        assetTotals.tests += assets.tests.length
        tGroup.querySelector('h2').textContent = '测试文件 · ' + assetTotals.tests
        for (const t of assets.tests) {
          const row = el('div'); row.className = 'asset-row'
          row.append(fileLink(t.file), el('small', t.names?.join('、') || '未识别静态用例名'))
          tGroup.append(row)
        }
      }
      assetNext = assets.page?.next ?? null
      assetOffset = assetNext ?? 0
      if ($('moreAssets')) $('moreAssets').hidden = assetNext === null
      notify(assetNext !== null ? '已加载当前页，可继续加载更多。' : '搜索完成。')
    })
  }

  const paths = value => [...new Set(value.split(/\r?\n/).map(s => s.trim().replace(/\\/g,'/')).filter(Boolean))]

  function hideTaskList() {
    if ($('taskList')) {
      $('taskList').hidden = true
      $('taskList').replaceChildren()
    }
    if ($('recentTasks')) $('recentTasks').setAttribute('aria-expanded','false')
  }
  if ($('recentTasks')) $('recentTasks').onclick = () => {
    const box = $('taskList')
    if (!box) return
    if (!box.hidden) return hideTaskList()
    perform(async () => {
      const page = await bound('project_overview',{view:'tasks'})
      box.replaceChildren(el('small',current.sessionAvailable ? '本次会话最近创建的 20 项任务' : '本项目中未绑定独立会话的最近 20 项任务'))
      box.hidden = false
      $('recentTasks')?.setAttribute('aria-expanded','true')
      for (const task of page.items) {
        const button = el('button')
        button.type = 'button'
        button.className = 'record'
        button.setAttribute('aria-current',String(task.id === (pinnedTask || current.task)?.id))
        button.append(el('strong',task.title),el('small',when(task.updated) + ' · ' + task.id.slice(-8)))
        button.onclick = () => perform(async () => {
          pinnedTask = await bound('task_get',{id:task.id,view:'full'})
          taskInfo(pinnedTask)
          hideTaskList()
          notify('')
        })
        box.append(button)
      }
    })
  }
  function discard(label) {
    return confirmAction({title:'放弃未保存的' + label + '？',body:'继续后将清除当前输入。',confirmLabel:'放弃修改',danger:true})
  }
  async function editScope() {
    editor()
    tab('settings')
  }
  function reviewHasDraft() {
    const sel = $('detail').querySelector('.review-box select')
    const inp = $('detail').querySelector('.review-box input')
    return !!(sel?.value || inp?.value)
  }
  function hasDraft() {
    return settingsDirty || modelDirty || taskDirty || reviewHasDraft()
  }

  // Event bindings
  $('copyPath').onclick = () => copyText(current.project.root,'已复制项目路径', $('copyPath'))
  $('explainModes').onclick = () => {
    $('modeHelp').hidden = !$('modeHelp').hidden
    $('explainModes').setAttribute('aria-expanded', String(!$('modeHelp').hidden))
  }
  $('reviewQueue').onclick = () => reviewFilter('unreviewed')
  async function bulkReviewRuns(btn) {
    if (busy) return
    const label = btn.textContent
    btn.disabled = true
    btn.textContent = '正在让分析模型复核…'
    try {
      await perform(async () => {
        const res = await bound('qa_assist', { action: 'bulk_review' })
        if (!res || res.ok === false) {
          notify(res?.reason === 'disabled' ? '未启用分析模型，请先到「全局设置 → 分析模型」配置并启用' : '批量复核失败：' + (res?.reason || '未知原因'), true)
          return
        }
        const parts = [`已让分析模型复核 ${res.applied} 条`]
        const insufficient = res.items?.filter(item => item.reason === 'insufficient-evidence').length
        if (insufficient) parts.push(`${insufficient} 条证据不足，保留人工复核`)
        if (res.skipped) parts.push(`未写入 ${res.skipped} 条`)
        if (res.remaining) parts.push(`剩余未复核 ${res.remaining} 条`)
        if (res.stopReason === 'daily-budget-exceeded') parts.push('每日模型额度已用完，可明天再试或到全局设置调高额度')
        else if (res.stopReason === 'model-unavailable') parts.push('模型服务暂不可用，已停止后续复核')
        notify(parts.join('；'), res.skipped && !res.applied ? true : 'ok')
        await refreshOverview()
      }, { trigger: btn })
    } finally {
      btn.disabled = false
      btn.textContent = label
    }
  }
  $('bulkReview').onclick = () => bulkReviewRuns($('bulkReview'))
  $('bulkReviewHistory').onclick = () => bulkReviewRuns($('bulkReviewHistory'))
  $('latestDetail').onclick = () => inspectRun(current.lastRun.id)
  $('reloadSettings').onclick = async () => { if (await discard('检查策略')) editor(true) }
  $('discardPolicy').onclick = () => { editor(true); notify('已放弃未保存修改', 'ok') }
  const navIcons = {
    overview:'M3 3h7v7H3ZM14 3h7v7h-7ZM3 14h7v7H3ZM14 14h7v7h-7Z',
    history:'M3 12a9 9 0 1 1 3 6M3 6v6h6m3-5v6l4 2',
    task:'M9 4H5v17h14V4h-4M9 2h6v5H9ZM8 13l3 3 5-6',
    assetsTab:'m12 3 10 5-10 5L2 8Zm-10 9 10 5 10-5M2 16l10 5 10-5',
    settings:'M3 6h5m4 0h9M3 18h9m4 0h5M10 4a2 2 0 1 0 0 4 2 2 0 1 0 0-4Zm4 12a2 2 0 1 0 0 4 2 2 0 1 0 0-4Z'
  }
  $('dismissMsg').onclick = () => notify('')
  for (const button of document.querySelectorAll('[data-tab]')) {
    button.removeAttribute('aria-pressed')
    button.prepend(icon(navIcons[button.dataset.tab]))
    button.onclick = () => tab(button.dataset.tab)
  }
  const tablist = document.querySelector('nav[role=tablist]')
  tablist.addEventListener('scroll', syncTabScroll, { passive: true })
  window.addEventListener('resize', syncTabScroll)
  tablist.addEventListener('keydown', e => {
    const tabs = [...tablist.querySelectorAll('[role=tab]')]
    const idx = tabs.indexOf(document.activeElement)
    if (idx < 0) return
    let nextIdx = -1
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = tabs.length - 1
    if (nextIdx >= 0) {
      e.preventDefault()
      tab(tabs[nextIdx].dataset.tab, true)
    }
  })

  $('search').oninput = renderList
  $('search').addEventListener('keydown', e => {
    const visible = [...$('projects').querySelectorAll('.directory button')]
    if (e.key === 'Escape' && $('search').value) { e.preventDefault(); $('search').value = ''; renderList() }
    else if (e.key === 'ArrowDown' && visible.length) { e.preventDefault(); visible[0].focus() }
    else if (e.key === 'Enter' && visible.length === 1) { e.preventDefault(); visible[0].click() }
  })
  $('projects').addEventListener('keydown', e => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const items = [...$('projects').querySelectorAll('.directory button')]
    const idx = items.indexOf(document.activeElement)
    if (idx < 0) return
    e.preventDefault()
    if (e.key === 'ArrowDown') items[Math.min(idx + 1, items.length - 1)].focus()
    else if (idx === 0) $('search').focus()
    else items[idx - 1].focus()
  })
  $('records').addEventListener('keydown', e => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const items = [...$('records').querySelectorAll('.record')]
    const idx = items.indexOf(document.activeElement)
    if (idx < 0) return
    e.preventDefault()
    const nextIdx = e.key === 'ArrowDown' ? Math.min(idx + 1, items.length - 1) : Math.max(idx - 1, 0)
    if (nextIdx !== idx) { items[nextIdx].focus(); openRunDetail(items[nextIdx].dataset.runId) }
  })
  $('switch').onclick = async () => {
    if (hasDraft() && !await discard('内容')) return
    closeGlobalSettings(false)
    loadProjects(true)
  }
  $('returnProject').onclick = () => { if (previousProject) openProject(previousProject) }
  $('add').onclick = () => {
    if (listing.canPick) return pick()
    if (listing.projects.length === 1) return browse(listing.projects[0])
    browsing = true
    showChooser(listing)
  }
  $('back').onclick = () => {
    if (trail.length > 1) return browse(trail.at(-2), true)
    if (trail.length && listing.projects.length > 1) { trail = []; showChooser(listing) }
    else resetChooser(listing)
  }
  $('useFolder').onclick = () => {
    const p = folderPage.parent
    if (![...listing.projects, ...listing.candidates].some(item => item.binding === p.binding)) {
      const origin = trail[0].binding
      const workspace = added.get(origin)?.workspace || listing.projects.find(root =>
        root.binding === origin || trail[0].root.startsWith(root.root + (root.root.includes('\\') ? '\\' : '/')))?.binding
      added.set(p.binding, { ...p, workspace })
    }
    openProject(p)
  }

  $('allRuns').onclick = () => reviewFilter('')
  $('lookInside').onclick = async () => {
    if (!hasDraft() || await discard('内容')) browse(current.project)
  }
  $('run').onclick = () => runTests({})
  $('runDelivery').onclick = () => runTests({ delivery: true })
  $('runFeedback').onclick = () => runTests({ feedbackOnly: true })
  $('askFailure').onclick = () => {
    const r = current?.lastRun
    if (!r) return
    sendToChat(`请帮我排查项目「${current.project.name}」最近一次测试失败：${outcome(r)}（${reasons[r.reason] || r.reason || ''}，运行 ID：${r.id || '未知'}）。`, { actionLabel: '发送失败排查请求' })
  }
  if ($('verifyTask')) $('verifyTask').onclick = () => perform(async () => {
    const { id, revision } = pinnedTask || current.task
    await bound('task_verify', { id, revision })
    await refreshOverview()
    notify('任务验证结束，请核对各项验收结果。')
  })
  if ($('startTaskChat')) $('startTaskChat').onclick = () => sendToChat(`请在项目「${current.project.name}」中创建一个开发任务：我会说明要实现的功能、允许修改的文件和验收条件，请先调用 task_start。`, { actionLabel: '发送创建任务指令' })
  if ($('searchAssets')) $('searchAssets').onclick = () => searchAssetsPage(false)
  if ($('moreAssets')) $('moreAssets').onclick = () => searchAssetsPage(true)
  if ($('assetQuery')) $('assetQuery').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); searchAssetsPage(false) } })
  $('sendFamilyChat').onclick = () => {
    const fam = current?.family
    if (!fam) return
    const ph = activeFamilyPhase
    const members = ph ? fam.members.filter(m => m.phase === ph).map(m => m.name) : fam.plan
    sendToChat(`请对项目「${current.project.name}」按以下 e2e-suite 技能编排顺序执行测试（先确认后再逐个加载）：${members.join(' → ')}`, { actionLabel: '发送技能编排指令' })
  }
  $('prepare').onclick = async () => {
    if (runInFlight || !ready) return
    const run = startProjectRun()
    try {
      const r = await boundWith(run.binding,'baseline_prepare', { requestId:run.requestId, requirement: $('requirement').value, fromHead: true })
      if (!ownsRun(run)) return
      if (r?.cancelled) { notify(r.message || '已停止建立基线'); return }
      await refreshOverview()
      if (!ownsRun(run)) return
      notify(r.messages?.join(' ') || reasons[r.reason] || outcome(r), r.decision !== 'pass' ? true : 'ok')
    } catch (e) {
      if (ownsRun(run)) notify(e.message || '建立基线失败', true)
    } finally {
      finishProjectRun(run)
    }
  }
  if ($('cancelRun')) $('cancelRun').onclick = async () => {
    const run = pendingRun, progress = liveProgressData
    if (!run || !ownsRun(run) || !progress?.cancellable || progress.requestId !== run.requestId) return
    const btn = $('cancelRun')
    const lbl = $('cancelRunLabel')
    btn.disabled = true
    if (lbl) lbl.textContent = '正在停止…'
    try {
      const res = await boundWith(run.binding,'modules_manage', { action: 'cancel_run', id:progress.progressId })
      if (!ownsRun(run)) return
      if (!res.cancelled) { btn.disabled = false; if (lbl) lbl.textContent = '停止' }
      notify(res?.message || (res?.cancelled ? '已发送停止指令' : '当前没有正在运行的测试'))
    } catch (e) {
      if (!ownsRun(run)) return
      notify('停止失败：' + e.message, true)
      btn.disabled = false
      if (lbl) lbl.textContent = '停止'
    }
  }
  $('resetGate').onclick = async () => {
    const ok = await confirmAction({
      title: '重置项目基线与门禁缓存？',
      body: '将清除当前项目的保护基线、绿史、脏标记和抖动隔离记录（不影响代码文件和运行历史）。',
      confirmLabel: '确认重置', danger: true,
    })
    if (!ok) return
    perform(async () => {
      const res = await bound('project_reset', {})
      populate(res.page || await bound('project_overview', {}), { preserveFilters: true })
      notify('已重置项目门禁基线与缓存', 'ok')
    })
  }
  $('rebuildBaseline').onclick = async () => {
    const ok = await confirmAction({
      title: '按当前测试入口重建保护基线？',
      body: '将重置当前保护基线，并按当前测试入口重新运行建立新的保护基线。代码文件不会被修改。',
      confirmLabel: '确认重建并运行',
    })
    if (!ok) return
    await perform(async () => {
      await bound('project_reset', {})
      const res = await bound('project_run', {})
      populate(await bound('project_overview', { view: 'full' }), { preserveFilters: true })
      notify(res?.decision === 'pass' ? '保护基线已按当前入口重建并运行通过' : '已重新运行，请查看结果详情', res?.decision === 'pass' ? 'ok' : true)
    })
  }
  $('resume').onclick = () => perform(async () => {
    const job = await bound('project_resume', { id: current.lastRun.id })
    $('resume').hidden = true
    current.background = { active: true, kind: 'background', parentRunId: current.lastRun.id, startedAt: new Date().toISOString(), ...job }
    syncRunProgress()
    syncPolling()
    notify('')
    $('pending').textContent = '完成后将自动刷新结果'
  })
  $('configure').onclick = () => { editScope(); tab('settings'); highlightElement($('policySection')) }
