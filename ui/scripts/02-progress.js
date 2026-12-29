  function describeRunRpc(params) {
    const name = params?.name
    const args = params?.arguments || {}
    const defaultBudget = current?.values?.foregroundBudgetMs || null
    if (name === 'project_run') {
      const label = args.delivery ? '正在运行交付检查' : args.feedbackOnly ? '正在运行局部反馈测试' : '正在运行全部测试'
      return { kind: 'run', label, budgetMs: defaultBudget }
    }
    if (name === 'baseline_prepare') return { kind: 'baseline', label: '正在运行并建立保护基线', budgetMs: defaultBudget }
    if (name === 'task_start') return { kind: 'task', label: '正在运行检查并创建任务', budgetMs: defaultBudget }
    if (name === 'task_verify') return { kind: 'task', label: '正在重新验证任务', budgetMs: defaultBudget }
    return { kind: 'run', label: '正在执行测试', budgetMs: defaultBudget }
  }
  function formatElapsed(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000))
    if (sec < 60) return '已运行 ' + sec + ' 秒'
    return '已运行 ' + Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒'
  }
  function beginRunProgress(info) {
    activeRun = info
    syncRunProgress()
  }
  function endRunProgress(id) {
    if (activeRun && activeRun.id === id) {
      activeRun = null
      syncRunProgress()
    }
  }
  function restoreStatusPill() {
    const sp = $('statusPill'), r = current?.lastRun
    if (!sp) return
    if (r) {
      sp.textContent = decisions[r.decision] || triggers[r.trigger] || ''
      const tone = runTone(r)
      sp.className = 'pill' + (tone ? ' pill-' + tone : '')
      sp.hidden = !sp.textContent
    } else sp.hidden = true
  }
  function resolveActiveRun() {
    if (activeRun) return activeRun
    const bg = current?.background
    if (bg?.active) {
      const startedAt = Date.parse(bg.startedAt || '') || Date.now()
      return {
        kind: bg.kind === 'auto-baseline' ? 'baseline' : 'background',
        label: bg.kind === 'auto-baseline' ? '正在后台建立自动保护基线' : '正在后台复验全部测试',
        startedAt,
        budgetMs: bg.budgetMs || null,
      }
    }
    return null
  }
  function applyPrimerBar(barEl, passEl, failEl, lp) {
    if (!barEl) return
    if (lp && lp.total > 0) {
      barEl.classList.remove('is-indeterminate')
      barEl.setAttribute('aria-valuenow', String(lp.percent ?? 0))
      let passPct = lp.passed > 0 ? Math.max(0.8, Math.min(100, (lp.passed / lp.total) * 100)) : 0
      let failPct = lp.failed > 0 ? Math.max(0.8, Math.min(100 - passPct, (lp.failed / lp.total) * 100)) : 0
      if (passPct + failPct > 100) passPct = Math.max(0, 100 - failPct)
      if (passEl) {
        passEl.style.width = passPct.toFixed(2) + '%'
        passEl.dataset.zero = lp.passed > 0 ? '0' : '1'
      }
      if (failEl) {
        failEl.style.width = failPct.toFixed(2) + '%'
        failEl.dataset.zero = lp.failed > 0 ? '0' : '1'
      }
    } else {
      barEl.classList.add('is-indeterminate')
      barEl.removeAttribute('aria-valuenow')
      if (passEl) { passEl.style.width = '0%'; passEl.dataset.zero = '1' }
      if (failEl) { failEl.style.width = '0%'; failEl.dataset.zero = '1' }
    }
  }
  function renderProgressStatItem(cls, text) {
    const wrap = el('span'); wrap.className = cls
    const dot = el('span'); dot.className = 'stat-dot'; dot.setAttribute('aria-hidden', 'true')
    wrap.append(dot, document.createTextNode(text))
    return wrap
  }
  function renderRunProgressTick() {
    const run = !$('console').hidden ? resolveActiveRun() : null
    if (!run) {
      if (runProgressTimer) { clearInterval(runProgressTimer); runProgressTimer = null }
      if ($('runProgress')) $('runProgress').hidden = true
      if ($('runProgressPct')) $('runProgressPct').hidden = true
      if ($('runProgressFile')) $('runProgressFile').hidden = true
      if ($('cancelRun')) $('cancelRun').hidden = true
      if ($('baselineProgress')) $('baselineProgress').hidden = true
      if ($('taskProgress')) $('taskProgress').hidden = true
      restoreStatusPill()
      return false
    }
    const lp = liveProgressData && liveProgressData.active ? liveProgressData : null
    const elapsed = formatElapsed(Date.now() - run.startedAt)
    const meta = elapsed + (run.budgetMs ? ' · 上限 ' + Math.round(run.budgetMs / 1000) + ' 秒' : '')
    applyPrimerBar($('runProgressBar'), $('runProgPass'), $('runProgFail'), lp)
    const pctEl = $('runProgressPct')
    const statsEl = $('runProgressStats')
    const fileEl = $('runProgressFile')
    if (lp && lp.total > 0) {
      if (pctEl) { pctEl.textContent = (lp.percent ?? 0) + '%'; pctEl.hidden = false }
      if (statsEl) {
        if (lp.completed > 0) {
          const nodes = [el('span', `已完成 ${lp.completed} / ${lp.total}`), renderProgressStatItem('stat-ok', `通过 ${lp.passed}`)]
          if (lp.failed > 0) nodes.push(renderProgressStatItem('stat-fail', `失败 ${lp.failed}`))
          statsEl.replaceChildren(...nodes)
        } else {
          statsEl.textContent = `已完成 0 / ${lp.total} · 正在执行首个测试…`
        }
      }
    } else if (lp && lp.completed > 0) {
      if (pctEl) pctEl.hidden = true
      if (statsEl) {
        const nodes = [el('span', `已完成 ${lp.completed} 项`), renderProgressStatItem('stat-ok', `通过 ${lp.passed}`)]
        if (lp.failed > 0) nodes.push(renderProgressStatItem('stat-fail', `失败 ${lp.failed}`))
        statsEl.replaceChildren(...nodes)
      }
    } else {
      if (pctEl) pctEl.hidden = true
      if (statsEl) statsEl.textContent = '正在启动测试…'
    }
    if (fileEl) {
      if (lp?.currentFile) {
        fileEl.textContent = lp.currentFile
        fileEl.title = lp.currentFile
        fileEl.hidden = false
      } else {
        fileEl.textContent = ''
        fileEl.removeAttribute('title')
        fileEl.hidden = true
      }
    }
    $('runProgress').hidden = false
    $('runProgressLabel').textContent = run.label
    $('runProgressMeta').textContent = meta
    const cancelBtn = $('cancelRun')
    if (cancelBtn) cancelBtn.hidden = !(lp?.cancellable && lp.progressId && pendingRun?.requestId === lp.requestId)
    const sp = $('statusPill')
    sp.textContent = '运行中'
    sp.className = 'pill pill-accent'
    sp.hidden = false
    const showBaseline = run.kind === 'baseline' || current?.autoBaseline?.state === 'running'
    if ($('baselineProgress')) {
      $('baselineProgress').hidden = !showBaseline
      if (showBaseline) {
        $('baselineProgressLabel').textContent = run.kind === 'baseline' ? run.label : '正在后台建立自动保护基线'
        $('baselineProgressMeta').textContent = meta
        applyPrimerBar($('baselineProgressBar'), $('baseProgPass'), $('baseProgFail'), lp)
      }
    }
    const showTask = run.kind === 'task'
    if ($('taskProgress')) {
      $('taskProgress').hidden = !showTask
      if (showTask) {
        if ($('taskProgressLabel')) $('taskProgressLabel').textContent = run.label
        if ($('taskProgressMeta')) $('taskProgressMeta').textContent = meta
      }
    }
    return true
  }
  function startLiveProgressPolling() {
    if (liveProgressTimer) return
    const epoch = ++progressEpoch
    const binding = current?.project?.binding
    let querying = false
    const tick = async () => {
      if (!binding || current?.project?.binding !== binding || querying) return
      querying = true
      try {
        const res = await tool('modules_manage', { binding, action: 'run_progress' }, { silent: true })
        if (progressEpoch !== epoch || current?.project?.binding !== binding) return
        if (pendingRun && res?.progress?.requestId !== pendingRun.requestId) return
        liveProgressData = res?.progress || null
        renderRunProgressTick()
        if (!liveProgressData && !pendingRun && !current?.background?.active) stopLiveProgressPolling()
      } catch {} finally { querying = false }
    }
    tick()
    liveProgressTimer = setInterval(tick, 1500)
  }
  function stopLiveProgressPolling() {
    progressEpoch++
    if (liveProgressTimer) { clearInterval(liveProgressTimer); liveProgressTimer = null }
    liveProgressData = null
  }
  function lockRunControls(running) {
    runInFlight = running
    const noRunner = !current?.runner
    for (const id of ['run', 'runDelivery', 'runFeedback', 'prepare', 'resume', 'rebuildBaseline']) {
      const btn = $(id)
      if (!btn) continue
      if (running) btn.disabled = true
      else btn.disabled = ['run', 'runDelivery', 'runFeedback'].includes(id) ? noRunner : false
    }
    const cancelBtn = $('cancelRun')
    if (cancelBtn) {
      cancelBtn.hidden = true
      if (!running) {
        cancelBtn.disabled = false
        if ($('cancelRunLabel')) $('cancelRunLabel').textContent = '停止'
      }
    }
  }
  function syncRunProgress() {
    const active = renderRunProgressTick()
    if (active && !runProgressTimer) {
      runProgressTimer = setInterval(() => {
        if (!renderRunProgressTick()) { clearInterval(runProgressTimer); runProgressTimer = null }
      }, 1000)
    }
  }
