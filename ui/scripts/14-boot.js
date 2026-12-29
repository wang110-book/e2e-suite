  $('checkUpdate').onclick = () => openUpdateModal()
  $('updateLater').onclick = () => { if (!updatingPlugin) $('updateDialog').close() }
  $('closeBaselineDialog').onclick = () => $('baselineDialog').close()
  $('closeTestCaseDialog').onclick = () => $('testCaseDialog').close()
  if ($('closeUpdateDialog')) $('closeUpdateDialog').onclick = () => { if (!updatingPlugin) $('updateDialog').close() }
  $('updateDialog').addEventListener('cancel', e => { if (updatingPlugin) e.preventDefault() })
  $('openBaselineDetail').onclick = () => openBaselineDetailModal()
  $('jumpPolicyGlobal').onclick = (e) => { e.preventDefault(); e.stopPropagation(); openGlobalSettingsView('policy') }
  $('settings').addEventListener('click', e => {
    const sum = e.target.closest('summary')
    if (!sum) return
    const card = sum.parentElement
    const map = { gateModelBox: 'model' }
    if (map[card.id]) card.dataset.globalKey = map[card.id]
  })
  $('refresh').onclick = () => current
    ? perform(refreshOverview)
    : loadProjects(true)
  $('retry').onclick = () => start()
  $('reset').onclick = () => {
    for (const input of $('fields').querySelectorAll('select,input:enabled')) input.value = ''
    draftId = operationId()
    preview()
    notify(settingsDirty ? '保存后将恢复跟随全局默认设置。' : '当前项目已全部跟随全局/默认设置', settingsDirty ? false : 'ok')
  }
  $('save').onclick = () => {
    const patch = {}
    for (const input of $('fields').querySelectorAll('select,input:enabled')) {
      if (!input.reportValidity()) return
      const key = input.id
      if (input.value === '') patch[key] = null
      else if (key === 'foregroundBudgetMs') patch[key] = Number(input.value)
      else if (key === 'namespaceWarnings' || key === 'autoBaseline') patch[key] = input.value === 'true'
      else patch[key] = input.value
    }
    if (!settingsDirty) return notify('当前门禁策略没有变化', 'ok')
    change('settings_update', { patch }, draftId)
  }

  $('statusBar').addEventListener('pointerenter', () => { toastPaused = true; if (toastTimer) { clearTimeout(toastTimer); toastTimer = null } })
  $('statusBar').addEventListener('pointerleave', () => { toastPaused = false; scheduleToastDismiss() })
  $('statusBar').addEventListener('focusin', () => { toastPaused = true; if (toastTimer) { clearTimeout(toastTimer); toastTimer = null } })
  $('statusBar').addEventListener('focusout', () => { toastPaused = false; scheduleToastDismiss() })

  function observeBodyResize() {
    if (typeof ResizeObserver !== 'function') return
    new ResizeObserver(() => {
      if (resizeRaf) return
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0
        const height = Math.ceil(document.body.getBoundingClientRect().height)
        if (height !== lastReportedHeight) {
          lastReportedHeight = height
          if (transportMode === 'chatgpt-skybridge') window.openai?.notifyIntrinsicHeight?.(height)
          else send({ method: 'ui/notifications/size-changed', params: { height } })
        }
        syncTabScroll()
      })
    }).observe(document.body)
  }
  async function start() {
    $('connectError').hidden = true
    notify('正在连接项目服务…', 'loading')
    try {
      if (isOpenAiSkybridge()) {
        transportMode = 'chatgpt-skybridge'
        clientName = 'ChatGPT'
        hostCapabilities = { message: typeof window.openai.sendFollowUpMessage === 'function' }
        if (window.openai.theme === 'light' || window.openai.theme === 'dark') {
          applyHostContext({ theme: window.openai.theme })
        }
        if (!skybridgeBound) {
          skybridgeBound = true
          window.addEventListener('openai:set_globals', event => {
            const globals = event?.detail?.globals || window.openai
            if (globals?.theme === 'light' || globals?.theme === 'dark') {
              applyHostContext({ theme: globals.theme })
            }
            const value = globals?.toolOutput
            if (ready && !busy && !polling && value?.project && current &&
                value.project.binding === current.project.binding &&
                value.lastRun?.id !== current.lastRun?.id) {
              pollOnce()
            }
          })
        }
        ready = true
        observeBodyResize()
        await loadProjects()
        const initialBinding = window.openai?.toolOutput?.project?.binding
        const matched = initialBinding && listing?.projects?.find(p => p.binding === initialBinding)
        if (matched) await openProject(matched)
        return
      }
      const initRes = await rpc('ui/initialize', { protocolVersion: '2026-01-26', ...app,
        appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] } })
      clientName = initRes?.hostInfo?.name || ''
      hostCapabilities = initRes?.hostCapabilities || {}
      applyHostContext(initRes?.hostContext)
      send({ method: 'ui/notifications/initialized' })
      ready = true
      observeBodyResize()
      await loadProjects()
    } catch (e) {
      notify('')
      hideConnectingShell()
      $('connectErrorText').textContent = e.message || '连接项目服务失败，请重试。'
      $('connectError').hidden = false
    }
  }
  start()
