  function syncHistoryPager() {
    const info = $('historyPageInfo'), prev = $('historyPrev'), nxt = $('historyNext')
    if (!info || !prev || !nxt) return
    const curPage = historyOffsetStack.length + 1
    info.textContent = `第 ${curPage} 页（本页 ${historyPageCount} 条）`
    prev.disabled = historyOffsetStack.length === 0
    nxt.disabled = next == null
  }
  $('historyPrev').onclick = () => {
    if (!historyOffsetStack.length) return
    const prevOffset = historyOffsetStack[historyOffsetStack.length - 1]
    loadRecords(prevOffset, { popOffset: true })
  }
  $('historyNext').onclick = () => {
    if (next != null) loadRecords(next, { pushOffset: historyOffset })
  }
  $('filter').onchange = $('sessionOnly').onchange = $('day').onchange = () => loadRecords(0)
  $('applyFilter').onclick = () => loadRecords(0)
  $('day').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); loadRecords(0) } })
  $('module').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); loadRecords(0) } })
  $('clearFilters').onclick = () => {
    $('filter').value = ''; $('sessionOnly').checked = false; $('day').value = ''; $('module').value = ''; appliedReason = null
    loadRecords(0)
  }
  $('openGlobalSettings').onclick = () => openGlobalSettingsView()

  let updatingPlugin = false
  let updateCheckSeq = 0
  let updateApplyTimers = []

  function clearUpdateTimers() {
    for (const id of updateApplyTimers) clearTimeout(id)
    updateApplyTimers = []
  }

  function svgIcon(paths, viewBox = '0 0 24 24') {
    const ns = 'http://www.w3.org/2000/svg'
    const s = document.createElementNS(ns, 'svg')
    s.setAttribute('viewBox', viewBox)
    s.setAttribute('fill', 'none')
    s.setAttribute('stroke', 'currentColor')
    s.setAttribute('stroke-width', '2')
    s.setAttribute('stroke-linecap', 'round')
    s.setAttribute('stroke-linejoin', 'round')
    s.setAttribute('aria-hidden', 'true')
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path')
      p.setAttribute('d', d)
      s.append(p)
    }
    return s
  }

  const UPD_ICONS = {
    arrowRight: () => svgIcon(['M5 12h14', 'm13 6 6 6-6 6']),
    check: () => svgIcon(['m5 12 5 5L20 7']),
    shield: () => svgIcon(['M12 3 5 6v6c0 5 3.5 8 7 9 3.5-1 7-4 7-9V6l-7-3Z', 'm9.5 12 1.8 1.8 3.7-3.8']),
    info: () => svgIcon(['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M12 16v-4', 'M12 8h.01']),
    alert: () => svgIcon(['M12 3 2.5 20h19L12 3Z', 'M12 9v4', 'M12 17h.01']),
    clock: () => svgIcon(['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M12 6v6l4 2']),
    box: () => svgIcon(['M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z', 'm4 7.5 8 4.5 8-4.5', 'M12 12v9']),
    refresh: () => svgIcon(['M20 11a8 8 0 1 0 2 5.3', 'M20 4v7h-7']),
  }

  function formatBytesCompact(bytes) {
    const n = Number(bytes) || 0
    if (n <= 0) return '0 B'
    if (n < 1024) return n + ' B'
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB'
    return (n / (1024 * 1024)).toFixed(1) + ' MB'
  }

  function formatDateShort(iso) {
    if (!iso) return ''
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    const pad = v => String(v).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

  function setUpdateBadge(visible) {
    const badge = $('updateBadge')
    if (badge) badge.hidden = !visible
  }

  function setUpdateFooter({ note = '仅同步托管文件 · 保留本地数据与基线', laterText = '稍后', laterDisabled = false, apply = null } = {}) {
    const noteEl = $('updateFootNote'), laterBtn = $('updateLater'), applyBtn = $('updateApply')
    if (noteEl) {
      noteEl.replaceChildren(UPD_ICONS.shield(), el('span', note))
      noteEl.hidden = !note
    }
    if (laterBtn) {
      laterBtn.textContent = laterText
      laterBtn.disabled = laterDisabled
    }
    if (applyBtn) {
      if (!apply) {
        applyBtn.hidden = true
        applyBtn.disabled = false
        applyBtn.onclick = null
      } else {
        applyBtn.hidden = false
        applyBtn.disabled = Boolean(apply.disabled)
        applyBtn.textContent = apply.label
        applyBtn.onclick = apply.onClick || null
      }
    }
  }

  function appendRichInline(container, text) {
    const s = String(text || '')
    const pattern = /(\*\*[^*]+\*\*|`[^`]+`)/g
    let last = 0, m
    while ((m = pattern.exec(s)) !== null) {
      if (m.index > last) container.append(document.createTextNode(s.slice(last, m.index)))
      const tok = m[0]
      if (tok.startsWith('**') && tok.endsWith('**')) {
        container.append(el('strong', tok.slice(2, -2)))
      } else if (tok.startsWith('`') && tok.endsWith('`')) {
        const c = el('code', tok.slice(1, -1))
        c.className = 'upd-inline-code'
        container.append(c)
      }
      last = m.index + tok.length
    }
    if (last < s.length) container.append(document.createTextNode(s.slice(last)))
  }

  function renderMarkdownNotes(notes) {
    const box = el('div'); box.className = 'upd-notes'
    const lines = String(notes || '').split(/\r?\n/)
    let ul = null
    for (const raw of lines) {
      const line = raw.trim()
      if (!line) { ul = null; continue }
      const heading = line.match(/^#{1,4}\s+(.+)$/)
      if (heading) {
        ul = null
        const h = el('h4', heading[1].trim()); h.className = 'upd-note-h'
        box.append(h)
        continue
      }
      const bullet = line.match(/^[-*]\s+(.+)$/)
      if (bullet) {
        if (!ul) { ul = el('ul'); ul.className = 'upd-note-list'; box.append(ul) }
        const li = el('li')
        appendRichInline(li, bullet[1])
        ul.append(li)
        continue
      }
      ul = null
      const p = el('p'); p.className = 'upd-note-p'
      appendRichInline(p, line)
      box.append(p)
    }
    if (!box.childNodes.length) {
      const p = el('p', '该版本未附带更新说明。'); p.className = 'upd-note-p'
      box.append(p)
    }
    return box
  }

  function renderUpdateChecking() {
    const body = $('updateBody')
    body.replaceChildren()
    const wrap = el('div'); wrap.className = 'upd-skel-wrap'
    const status = el('div'); status.className = 'upd-skel-status'
    const spin = el('span'); spin.className = 'upd-spinner'; spin.setAttribute('aria-hidden', 'true')
    status.append(spin, el('span', '正在连接 GitHub 检查最新正式版…'))
    const box1 = el('div'); box1.className = 'upd-skel-box'
    for (const cls of ['h-lg', 'w-75']) { const l = el('div'); l.className = 'upd-skel-line ' + cls; box1.append(l) }
    const box2 = el('div'); box2.className = 'upd-skel-box'
    for (const cls of ['w-90', 'w-75', 'w-60']) { const l = el('div'); l.className = 'upd-skel-line ' + cls; box2.append(l) }
    wrap.append(status, box1, box2)
    body.append(wrap)
    setUpdateFooter({ note: '来源：github.com/wang110-book/e2e-suite', laterText: '取消', apply: null })
  }

  function makeSizeChip(label, valueText) {
    const chip = el('span'); chip.className = 'upd-size-chip'
    chip.append(UPD_ICONS.box(), el('span', label), el('strong', valueText))
    return chip
  }

  function renderStateCard({ tone, icon, title, chips = [], desc, code = '', callout = null, actions = [] }) {
    const card = el('div'); card.className = 'upd-state-card'
    const ic = el('div'); ic.className = 'upd-state-icon is-' + tone
    ic.append(icon)
    card.append(ic, el('h2', title))
    if (chips.length) {
      const row = el('div'); row.className = 'upd-size-row'
      for (const chip of chips) row.append(chip)
      card.append(row)
    }
    if (desc) card.append(el('p', desc))
    if (code) { const c = el('code', code); c.className = 'upd-hint-code'; card.append(c) }
    if (callout) {
      const box = el('div'); box.className = 'upd-callout'
      const textWrap = el('div')
      textWrap.append(el('strong', callout.title), el('span', callout.text))
      box.append(UPD_ICONS.info(), textWrap)
      card.append(box)
    }
    if (actions.length) {
      const row = el('div'); row.className = 'upd-state-actions'
      for (const a of actions) row.append(a)
      card.append(row)
    }
    return card
  }

  function makeActionBtn(label, { primary = false, onClick } = {}) {
    const b = el('button', label); b.type = 'button'; b.className = primary ? 'sm primary' : 'sm'
    if (onClick) b.onclick = onClick
    return b
  }

  function renderUpdateError(message, repoUrl) {
    const body = $('updateBody')
    const retry = makeActionBtn('重新检查', { primary: true, onClick: () => runCheckUpdate() })
    body.replaceChildren(renderStateCard({
      tone: 'danger',
      icon: UPD_ICONS.alert(),
      title: '暂时无法获取更新信息',
      desc: message || '连接 GitHub 失败，请检查网络或代理设置后重试。',
      code: repoUrl || 'https://github.com/wang110-book/e2e-suite',
      actions: [retry],
    }))
    setUpdateFooter({ note: '当前已安装版本未作任何改动', laterText: '关闭', apply: null })
  }

  function renderUpdateUpToDate(res) {
    const body = $('updateBody')
    setUpdateBadge(false)
    const isSource = res.updatable === false && res.reason === 'source-repo'
    const curVer = res.currentVersion ? 'v' + res.currentVersion : '未知版本'
    const recheck = makeActionBtn('重新检查', { onClick: () => runCheckUpdate() })
    const chips = []
    if (!isSource) {
      chips.push(makeSizeChip('更新大小', formatBytesCompact(res.counts?.totalBytes || 0)))
      if (res.installedBytes > 0) chips.push(makeSizeChip('当前版本', formatBytesCompact(res.installedBytes)))
    } else if (res.installedBytes > 0) {
      chips.push(makeSizeChip('当前目录', formatBytesCompact(res.installedBytes)))
    }
    body.replaceChildren(renderStateCard({
      tone: isSource ? 'info' : 'ok',
      icon: isSource ? UPD_ICONS.info() : UPD_ICONS.check(),
      title: isSource ? `当前从源码目录运行（${curVer}）` : `当前已是最新正式版 ${curVer}`,
      chips,
      desc: isSource
        ? (res.message || '为避免覆盖开发工作区，插件不会原地修改源码目录；请使用 Git 拉取更新。')
        : '',
      actions: isSource ? [] : [recheck],
    }))
    setUpdateFooter({ note: '来源：github.com/wang110-book/e2e-suite', laterText: '完成', apply: null })
  }

  function renderUpdateAvailable(res, binding) {
    const body = $('updateBody')
    setUpdateBadge(true)
    body.replaceChildren()

    const c = res.counts || { added: 0, updated: 0, deleted: 0, keptLocal: 0, totalBytes: 0 }
    const hero = el('div'); hero.className = 'upd-hero'
    const verRow = el('div'); verRow.className = 'upd-ver-row'
    const pair = el('div'); pair.className = 'upd-ver-pair'
    const oldV = el('span', 'v' + (res.currentVersion || '0.0.0')); oldV.className = 'upd-ver-old'
    const arrow = UPD_ICONS.arrowRight(); arrow.classList.add('upd-ver-arrow')
    const newV = el('span', 'v' + res.latestVersion); newV.className = 'upd-ver-new'
    pair.append(oldV, arrow, newV)

    const stats = el('div'); stats.className = 'upd-stats'
    const sizePill = el('span'); sizePill.className = 'upd-stat is-size'
    sizePill.append(UPD_ICONS.box(), el('span', '更新大小 ' + formatBytesCompact(c.totalBytes || 0)))
    stats.append(sizePill)
    const pushStat = (cls, label) => { const s = el('span', label); s.className = 'upd-stat ' + cls; stats.append(s) }
    if (c.added) pushStat('is-add', `+${c.added} 新增`)
    if (c.updated) pushStat('is-mod', `~${c.updated} 更新`)
    if (c.deleted) pushStat('is-del', `-${c.deleted} 移除`)
    if (c.keptLocal) pushStat('is-keep', `${c.keptLocal} 本地保留`)
    verRow.append(pair, stats)

    const meta = el('div'); meta.className = 'upd-ver-meta'
    const pubDate = formatDateShort(res.generatedAt)
    if (pubDate) {
      const m1 = el('span'); m1.className = 'upd-meta-item'
      m1.append(UPD_ICONS.clock(), el('span', '发布于 ' + pubDate))
      meta.append(m1)
    }
    const m3 = el('span'); m3.className = 'upd-meta-item'
    m3.append(UPD_ICONS.shield(), el('span', '逐文件 SHA-256 校验 · 失败自动回滚'))
    meta.append(m3)

    hero.append(verRow, meta)
    body.append(hero)

    const notesLabel = el('div', '更新说明'); notesLabel.className = 'upd-section-label'
    body.append(notesLabel, renderMarkdownNotes(res.notes))

    if (res.filePreview?.length) {
      const totalChanges = (c.added || 0) + (c.updated || 0) + (c.deleted || 0)
      const details = el('details'); details.className = 'fold-sub upd-files'
      const sum = el('summary', `查看变更文件（${totalChanges || res.filePreview.length} 项）`)
      const list = el('div'); list.className = 'upd-file-list'
      for (const item of res.filePreview) {
        const row = el('div'); row.className = 'upd-file-row'
        const tagCls = item.type === '+' ? 'add' : item.type === '-' ? 'del' : 'mod'
        const tag = el('span', item.type); tag.className = 'upd-ftag ' + tagCls
        const fp = el('span', item.path); fp.className = 'upd-fpath'; fp.title = item.path
        row.append(tag, fp)
        if (item.size > 0 && item.type !== '-') {
          const sz = el('span', formatBytesCompact(item.size)); sz.className = 'upd-fsize'
          row.append(sz)
        }
        list.append(row)
      }
      details.append(sum, list)
      body.append(details)
    }

    setUpdateFooter({
      note: '仅更新插件代码，运行记录与基线完整保留',
      laterText: '稍后提醒',
      apply: {
        label: `立即更新至 v${res.latestVersion}`,
        disabled: false,
        onClick: () => runApplyUpdate(res, binding),
      },
    })
  }

  function renderApplyProgress(activeIndex) {
    const labels = ['核对更新计划与本地目录状态', '从 GitHub 下载变更文件并校验 SHA-256', '原子替换文件并写入本地清单']
    const wrap = el('div'); wrap.className = 'upd-progress'
    for (let i = 0; i < labels.length; i++) {
      const row = el('div')
      row.className = 'upd-prog-step' + (i < activeIndex ? ' is-done' : i === activeIndex ? ' is-active' : '')
      if (i < activeIndex) {
        const ic = UPD_ICONS.check(); ic.classList.add('upd-prog-check'); row.append(ic)
      } else if (i === activeIndex) {
        const sp = el('span'); sp.className = 'upd-spinner'; sp.setAttribute('aria-hidden', 'true'); row.append(sp)
      } else {
        const dot = el('span'); dot.className = 'upd-prog-dot'; dot.setAttribute('aria-hidden', 'true'); row.append(dot)
      }
      row.append(el('span', labels[i]))
      wrap.append(row)
    }
    return wrap
  }

  async function runApplyUpdate(res, binding) {
    if (updatingPlugin) return
    updatingPlugin = true
    const closeBtn = $('closeUpdateDialog')
    if (closeBtn) closeBtn.disabled = true
    const body = $('updateBody')
    const paint = idx => body.replaceChildren(renderApplyProgress(idx))
    paint(0)
    clearUpdateTimers()
    updateApplyTimers.push(setTimeout(() => { if (updatingPlugin) paint(1) }, 220))
    setUpdateFooter({ note: '请勿关闭当前窗口，校验失败会自动回滚', laterText: '正在更新…', laterDisabled: true, apply: { label: '更新中…', disabled: true } })

    try {
      const result = await tool('modules_manage', { binding, action: 'apply_update', planToken: res.planToken })
      clearUpdateTimers()
      if (!result || result.ok === false) {
        renderUpdateError('更新未完成：' + (result?.message || result?.error || '请重新检查更新后再试。'), res.repoUrl)
        return
      }
      setUpdateBadge(false)
      const c = result.counts || { added: 0, updated: 0, deleted: 0, keptLocal: 0 }
      const summary = result.applied
        ? `已同步至 v${result.version || res.latestVersion}：更新 ${c.updated} 个 · 新增 ${c.added} 个 · 移除 ${c.deleted} 个${c.keptLocal ? ` · 保留本地修改 ${c.keptLocal} 个` : ''}。`
        : '当前插件文件与目标版本完全一致，无需重启。'
      const actions = []
      if (result.applied) {
        actions.push(makeActionBtn('立即刷新面板数据', {
          primary: true,
          onClick: async () => {
            try {
              if (current) await refreshOverview()
              notify('已刷新面板数据；后端逻辑与钩子请重启宿主生效。', 'ok')
            } catch (e) {
              notify('刷新失败：' + e.message + '，请重新打开面板。', true)
            }
          },
        }))
      }
      body.replaceChildren(renderStateCard({
        tone: 'ok',
        icon: UPD_ICONS.check(),
        title: result.applied ? `已成功更新至 v${result.version || res.latestVersion}` : '当前已是最新',
        chips: result.applied && c.totalBytes > 0
          ? [makeSizeChip('已同步大小', formatBytesCompact(c.totalBytes))]
          : [],
        desc: summary,
        callout: result.restartPolicy === 'host-restart'
          ? { title: `需要重启 ${result.hostName || '宿主平台'} 以生效`, text: '面板界面数据可立即刷新；后端门禁逻辑与自动检查钩子将在重启后加载新版。' }
          : null,
        actions,
      }))
      setUpdateFooter({ note: '运行记录、设置与保护基线均已完整保留', laterText: '完成', apply: null })
    } catch (e) {
      clearUpdateTimers()
      renderUpdateError('更新异常：' + e.message + '（已自动保护本地文件）。', res.repoUrl)
    } finally {
      updatingPlugin = false
      if (closeBtn) closeBtn.disabled = false
    }
  }

  async function runCheckUpdate() {
    if (updatingPlugin) return
    const seq = ++updateCheckSeq
    renderUpdateChecking()
    try {
      const ctx = await getGlobalContext()
      const binding = ctx?.binding || '__global__'
      const res = await tool('modules_manage', { binding, action: 'check_update' })
      if (seq !== updateCheckSeq) return
      if (!res || res.ok === false) {
        renderUpdateError(res?.message || '检查更新失败，请稍后重试。', res?.repoUrl)
        return
      }
      if (res.updatable === false || res.status !== 'update-available' || !res.planToken) {
        renderUpdateUpToDate(res)
        return
      }
      renderUpdateAvailable(res, binding)
    } catch (e) {
      if (seq !== updateCheckSeq) return
      renderUpdateError(e.message || '网络请求异常，请检查网络或代理设置后重试。')
    }
  }

  function openUpdateModal() {
    const dlg = $('updateDialog')
    if (!dlg) return
    if (typeof dlg.showModal === 'function') { if (!dlg.open) dlg.showModal() } else dlg.open = true
    runCheckUpdate()
  }