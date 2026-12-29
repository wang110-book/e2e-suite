  function renderActivity(data) {
    const runs = [...(data.timeline || data.runs.items)].sort((a, b) => Date.parse(a.at || 0) - Date.parse(b.at || 0)).slice(-25)
    const count = runs.length
    $('activity').hidden = !count
    if (!count) return
    $('sampleCount').textContent = '最近 25 次'
    const failures = $('failureHistory')
    failures.hidden = !data.recentFailures?.length
    failures.replaceChildren(el('summary','当前基线 · 近期失败与恢复'))
    if (!failures.hidden) {
      failures.append(el('small','最近 50 次运行中有完整用例证据的严格检查，最多显示 20 项。仅供回顾。'))
      for (const item of data.recentFailures) {
        const row=el('p')
        const status=item.state==='recovered'?'已恢复':item.state==='recurring'?'再次失败':'曾失败'
        row.append(pill(status,item.state==='recovered'?'ok':'warn'),el('span',' '+item.name+' · 失败 '+item.failures+' 次 · 首见 '+when(item.firstAt)+' '+(item.firstCommit||'').slice(0,8)))
        if (item.recurrences) row.append(el('small',' · 复发 '+item.recurrences+' 次'))
        failures.append(row)
      }
    }
    const metrics = $('metrics')
    metrics.replaceChildren()
    const tones = {pass:'ok',block:'danger',unevaluated:'warn'}
    for (const key of Object.keys(tones)) {
      const metric = el('button')
      metric.type = 'button'
      const label = el('small', decisions[key])
      const marker = el('span')
      marker.className = 'dot dot-' + tones[key]
      label.prepend(marker)
      metric.title = '筛选全部记录中的「' + decisions[key] + '」'
      metric.append(label, el('strong', runs.filter(r => r.decision === key).length))
      metric.onclick = () => reviewFilter(key)
      metrics.append(metric)
    }
    const queue = $('reviewQueue')
    queue.hidden = !data.quality?.unreviewed
    queue.textContent = '待复核 ' + (data.quality?.unreviewed || 0)
    const unreviewedCount = data.quality?.unreviewed || 0
    for (const [id, label] of [['bulkReview', `模型批量复核（${unreviewedCount} 条）`], ['bulkReviewHistory', `模型批量复核（${unreviewedCount}）`]]) {
      const btn = $(id)
      if (!btn) continue
      btn.hidden = !unreviewedCount
      btn.textContent = label
    }
    const track = $('timeline'), hint = $('timelineHint')
    track.replaceChildren()
    track.hidden = count < 2
    const maxDuration = Math.max(1,...runs.map(r => Number.isFinite(r.durationMs) ? r.durationMs : 0))
    const caption = count > 1 ? '耗时趋势 · 最长 ' + formatDuration(maxDuration) : '积累两次运行后显示耗时趋势'
    hint.textContent = caption
    for (const r of [...runs].reverse()) {
      const bar = el('button')
      bar.type = 'button'
      bar.className = tones[r.decision] || ''
      const ratio = Number.isFinite(r.durationMs) && r.durationMs > 0 ? Math.sqrt(r.durationMs / maxDuration) : 0
      bar.style.setProperty('--bar', Math.max(8, Math.round(52 * ratio)) + 'px')
      bar.title = [when(r.at), decisions[r.decision], results[r.testResult],
        Number.isFinite(r.durationMs) ? formatDuration(r.durationMs) : ''].filter(Boolean).join(' · ')
      bar.setAttribute('aria-label',bar.title)
      bar.onmouseenter = bar.onfocus = () => { hint.textContent = bar.title }
      bar.onmouseleave = bar.onblur = () => { hint.textContent = caption }
      bar.onclick = () => inspectRun(r.id)
      track.append(bar)
    }
    track.scrollLeft = track.scrollWidth
  }

  function updateTabIndicators() {
    const q = current?.quality
    const hBadge = $('badge-history')
    if (q?.unreviewed > 0) { hBadge.textContent = String(q.unreviewed); hBadge.hidden = false }
    else hBadge.hidden = true
    const aBadge = $('badge-assets')
    if (aBadge) aBadge.hidden = true
    $('dot-settings').hidden = !settingsDirty && !modelDirty
  }

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
    pollCount = 0
  }
  async function pollOnce() {
    if (document.hidden || busy || polling || !current?.project?.binding) return
    polling = true
    try {
      await refreshOverview({ fromPoll: true })
    } catch {
      stopPolling()
    } finally {
      polling = false
    }
  }
  function syncPolling() {
    if (!current?.background?.active || $('console').hidden) { stopPolling(); return }
    if (pollTimer) return
    pollTimer = setInterval(() => {
      if (document.hidden || busy || polling || !current?.background?.active || $('console').hidden) return
      pollCount++
      if (pollCount > 330) { stopPolling(); notify('已暂停轮询，请刷新以确认后台结果。'); return }
      pollOnce()
    }, 4000)
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && current?.background?.active) pollOnce()
  })
