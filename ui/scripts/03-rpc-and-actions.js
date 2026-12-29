  function rpc(method, params, opts = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence
      const owner = 'rpc-' + id
      const needsApproval = method === 'tools/call'
      const running = ['project_run','task_start','task_verify','baseline_prepare'].includes(params?.name)
      const start = Date.now()
      const epoch = viewEpoch
      if (running) beginRunProgress({ id, ...describeRunRpc(params), startedAt: start })
      const progress = needsApproval && !opts.silent && setTimeout(() => {
        if (epoch !== viewEpoch) return
        if (!running) return notify(params.name === 'project_pick_folder' && !params.arguments?.choice
          ? '请在系统窗口中选择文件夹。' : '正在等待客户端响应，如有权限提示请确认。', 'loading', owner)
        notify('正在执行测试，若客户端弹出授权提示请确认。', 'loading', owner)
      }, 450)
      const clearTimers = () => {
        clearTimeout(progress)
        clearTimeout(timer)
        if (running) endRunProgress(id)
        if (statusOwner === owner && $('statusBar').classList.contains('loading')) notify('')
      }
      const timer = setTimeout(() => {
        requests.delete(id)
        clearTimers()
        reject(Error(running ? '还未收到结果，请刷新运行记录后再决定是否重试。' : needsApproval ? '等待超时，请刷新重试。' : '连接超时，请重新打开面板。'))
      }, running ? 1320000 : needsApproval ? 120000 : 7000)
      if (transportMode === 'chatgpt-skybridge') {
        let pending
        if (method === 'tools/call') {
          pending = Promise.resolve().then(() => window.openai.callTool(params.name, params.arguments || {}))
            .then(normalizeSkybridgeResult)
        } else if (method === 'ui/message') {
          const prompt = params?.content?.[0]?.text || ''
          pending = Promise.resolve().then(() => window.openai.sendFollowUpMessage({ prompt })).then(() => ({}))
        } else {
          pending = Promise.resolve({})
        }
        pending.then(result => {
          clearTimers()
          resolve(result)
        }, err => {
          clearTimers()
          reject(Object.assign(Error(err?.message || '请求失败'), { code: err?.code }))
        })
        return
      }
      requests.set(id, response => {
        clearTimers()
        if (response.error) reject(Object.assign(Error(response.error.message || '请求失败'), { code: response.error.code }))
        else resolve(response.result)
      })
      send({ id, method, params })
    })
  }
  function applyHostContext(ctx) {
    if (!ctx) return
    const root = document.documentElement.style
    if (ctx.theme === 'light' || ctx.theme === 'dark') {
      root.colorScheme = ctx.theme
    }
    const vars = ctx.styles?.variables
    if (vars && typeof vars === 'object') {
      const map = {
        '--color-background-primary': '--paper',
        '--color-background-secondary': '--soft',
        '--color-background-tertiary': '--surface',
        '--color-text-primary': '--ink',
        '--color-text-secondary': '--muted',
        '--color-text-tertiary': '--faint',
        '--color-border-primary': '--line',
        '--color-border-secondary': '--line-strong',
        '--color-text-success': '--ok',
        '--color-text-danger': '--danger',
        '--color-text-warning': '--warn',
        '--border-radius-md': '--radius',
      }
      const nextVars = new Set()
      for (const [from, to] of Object.entries(map)) {
        if (vars[from]) {
          root.setProperty(to, vars[from])
          nextVars.add(to)
        }
      }
      if (vars['--color-background-accent'] && vars['--color-text-on-accent']) {
        root.setProperty('--accent', vars['--color-background-accent'])
        root.setProperty('--on-accent', vars['--color-text-on-accent'])
        nextVars.add('--accent'); nextVars.add('--on-accent')
      }
      for (const prev of appliedHostVars) {
        if (!nextVars.has(prev)) root.removeProperty(prev)
      }
      appliedHostVars.clear()
      for (const key of nextVars) appliedHostVars.add(key)
      if (vars['--font-sans']) document.body.style.fontFamily = vars['--font-sans']
    } else if (ctx.theme === 'light' || ctx.theme === 'dark') {
      for (const prev of appliedHostVars) root.removeProperty(prev)
      appliedHostVars.clear()
    }
  }
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.data?.jsonrpc !== '2.0') return
    const m = event.data
    if ('result' in m || 'error' in m) {
      const resolve = requests.get(m.id)
      requests.delete(m.id)
      resolve?.(m)
    } else if (m.method === 'ui/notifications/host-context-changed') {
      applyHostContext(m.params)
    } else if (m.method === 'ui/notifications/tool-result' && ready && !busy && !polling) {
      const value = m.params?.structuredContent
      if (value?.project && current && value.project.binding === current.project.binding &&
          value.lastRun?.id !== current.lastRun?.id) {
        pollOnce()
      } else if ((value?.projects && !value.candidates) || (current && value?.project && current.project.binding !== value.project.binding)) {
        loadProjects()
      }
    } else if (m.method === 'ping' || m.method === 'ui/resource-teardown') {
      if (m.id !== undefined) send({ id: m.id, result: {} })
    }
  })

  // Explicit backdrop light-dismiss for <dialog closedby="closerequest"> so native <select> popups never auto-dismiss
  const confirmDialog = $('confirmDialog')
  // MCP Apps can run in allow-scripts frames without form submission privileges.
  for (const option of confirmDialog.querySelectorAll('button')) {
    option.onclick = () => confirmDialog.close(option.value)
  }
  const outsideDialog = (e, d) => {
    const r = d.getBoundingClientRect()
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
  }
  let pressedOutsideDialog = false
  confirmDialog.addEventListener('pointerdown', e => {
    pressedOutsideDialog = confirmDialog.open && outsideDialog(e, confirmDialog)
  })
  confirmDialog.addEventListener('pointerup', e => {
    if (pressedOutsideDialog && confirmDialog.open && outsideDialog(e, confirmDialog)) confirmDialog.close('')
    pressedOutsideDialog = false
  })
  function confirmAction({ title, body, confirmLabel = '确认', danger = false }) {
    if (confirmDialog.open) return Promise.resolve(false)
    return new Promise(resolve => {
      const opener = document.activeElement
      $('confirmTitle').textContent = title
      $('confirmBody').textContent = body
      const btn = $('confirmSubmit')
      btn.textContent = confirmLabel
      btn.className = danger ? 'danger-fill' : 'primary'
      pressedOutsideDialog = false
      const onClose = () => {
        const accepted = confirmDialog.returnValue === 'confirm'
        confirmDialog.returnValue = ''
        confirmDialog.removeEventListener('close', onClose)
        if (opener?.isConnected && typeof opener.focus === 'function') opener.focus({ preventScroll: true })
        resolve(accepted)
      }
      confirmDialog.addEventListener('close', onClose)
      confirmDialog.showModal()
    })
  }

  function flashCopied(btn, duration = 1500) {
    if (!btn || !btn.isConnected) return
    if (btn.dataset.copyTimer) clearTimeout(Number(btn.dataset.copyTimer))
    const hasOnlyText = !btn.children.length
    if (!btn.dataset.origLabel && hasOnlyText) btn.dataset.origLabel = btn.textContent
    if (hasOnlyText) btn.textContent = '✓ 已复制'
    btn.classList.add('copy-ok')
    btn.dataset.copyTimer = String(setTimeout(() => {
      btn.classList.remove('copy-ok')
      if (hasOnlyText && btn.dataset.origLabel !== undefined) btn.textContent = btn.dataset.origLabel
      delete btn.dataset.copyTimer
    }, duration))
  }
  async function copyText(text, label = '已复制', triggerBtn = null) {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text)
      else throw Error('no clipboard')
    } catch {
      const area = document.createElement('textarea')
      area.value = text
      area.style.cssText = 'position:fixed;opacity:0;pointer-events:none'
      document.body.append(area)
      area.select()
      let copied = false
      try { copied = document.execCommand('copy') } catch { /* Clipboard may be blocked by the host. */ }
      if (!copied) {
        area.readOnly = true
        area.style.cssText = 'position:fixed;top:12px;left:5%;width:90%;z-index:50'
        area.onblur = () => area.remove()
        area.focus(); area.select()
        return notify('客户端限制了复制，请手动复制已选文字。', true)
      }
      area.remove()
    }
    if (triggerBtn) flashCopied(triggerBtn)
    notify(label, 'ok')
  }
  function toFileUri(root, relPath) {
    const cleaned = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '')
    const base = String(root || '').replace(/\\/g, '/').replace(/\/+$/, '')
    const full = cleaned ? base + '/' + cleaned : base
    const encoded = full.split('/').map((seg, i) => i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)).join('/')
    return /^[A-Za-z]:\//.test(encoded) ? 'file:///' + encoded : 'file://' + encoded
  }
  async function openWorkspaceFile(relPath) {
    if (!current?.project?.root || !relPath) return
    const isAg = hostLabel(current.host) === 'Antigravity'
    if (isAg && canToggleAuxPane) {
      try {
        const res = await rpc('com.google.antigravity/toggle-aux-pane', {
          tabType: 'fileView', uri: toFileUri(current.project.root, relPath),
        })
        if (!res?.isError) return
        canToggleAuxPane = false
      } catch (e) {
        if (e.code === -32601) canToggleAuxPane = false
      }
    }
    await copyText(relPath, '已复制路径：' + relPath)
  }
  function chatTargetName() {
    const h = hostLabel(current?.host)
    return h && h !== '本地工作区' ? h + ' 当前对话' : '当前对话'
  }
  function confirmSendToChat(text, { actionLabel = '发送消息', allowClipboardFallback = false, bodyOverride = '' } = {}) {
    const target = chatTargetName()
    if (!hostCapabilities?.message && !allowClipboardFallback) {
      notify('当前视图不支持直接发送到' + target, true)
      return Promise.resolve(false)
    }
    const preview = text.length > 420 ? text.slice(0, 420) + '…' : text
    if (hostCapabilities?.message) {
      return confirmAction({
        title: `确认${actionLabel}到 ${target}？`,
        body: bodyOverride || `接收方：${target}（主对话窗口，不是「分析模型」）\n\n即将发送的内容：\n${preview}`,
        confirmLabel: '确认发送',
      })
    }
    return confirmAction({
      title: `确认复制${actionLabel}到剪贴板？`,
      body: `当前视图不支持直接发送到 ${target}，确认后将复制以下内容供你粘贴到 ${target}：\n\n${preview}`,
      confirmLabel: '确认复制',
    })
  }
  async function deliverToChat(text, { allowClipboardFallback = false } = {}) {
    const target = chatTargetName()
    if (hostCapabilities?.message) {
      try {
        await rpc('ui/message', { role: 'user', content: [{ type: 'text', text }] })
        notify('已发送到 ' + target, 'ok')
        return true
      } catch (e) {
        notify('发送失败：' + (e.message || '未知错误'), true)
        return false
      }
    }
    if (allowClipboardFallback) {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text).catch(() => {})
      notify('已复制到剪贴板，可粘贴到 ' + target, 'ok')
      return true
    }
    notify('当前视图不支持直接发送到' + target, true)
    return false
  }
  async function sendToChat(text, opts = {}) {
    const ok = await confirmSendToChat(text, opts)
    if (!ok) return false
    return deliverToChat(text, opts)
  }

  async function tool(name, args = {}, opts = {}) {
    if (!args.view && ['project_overview','task_assets','project_run'].includes(name)) args = { ...args, view: 'full' }
    const r = await rpc('tools/call', { name, arguments: args }, opts)
    if (r.isError) throw Error(r.content?.[0]?.text || '工具调用失败')
    return r.structuredContent || JSON.parse(r.content[0].text)
  }
