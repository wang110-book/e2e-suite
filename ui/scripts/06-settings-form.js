  function editor(forceReset = false) {
    const scope = 'project'
    if (!forceReset && settingsDirty && scope === editorScope) {
      if (editorRevision !== current.revision) {
        $('dirtyBadge').textContent = '设置已在其他窗口更改，请重新载入'
        $('reloadSettings').hidden = false
        $('save').disabled = true
      }
      return
    }
    editorScope = scope
    editorRevision = current.revision
    $('reloadSettings').hidden = true
    $('discardPolicy').hidden = true
    $('save').disabled = false
    $('dirtyBadge').textContent = '有未保存修改'
    draftId = operationId()
    settingsDirty = false
    $('fields').replaceChildren()
    $('hint').textContent = '仅对当前项目生效，覆盖个人全局默认。插件对项目仓库 100% 只读，收工自动检查常开。'
    $('save').textContent = '保存设置'
    $('gateModelBox').hidden = false
    $('reset').hidden = false
    const layerOrder = ['defaults', 'global', 'shared', 'project']
    const parentInfo = key => {
      let val = current.layers.defaults?.[key], src = 'defaults'
      for (const l of layerOrder) {
        if (l === scope) break
        if (current.layers[l]?.[key] !== undefined) { val = current.layers[l][key]; src = l }
      }
      const prefix = src === 'defaults' ? '默认' : '跟随' + scopes[src]
      return { val, src, prefix }
    }
    for (const [key, [label, choices, desc]] of Object.entries(fields)) {
      const input = el(choices ? 'select' : 'input')
      const field = el('label')
      field.className = 'row field'
      const title = el('span')
      const head = el('div'); head.className = 'field-head'
      head.append(el('span', label))
      const tag = el('span', valueText(key, current.values[key]) + ' · ' + scopes[current.sources[key]])
      tag.className = 'source-tag'
      head.append(tag)
      title.append(head)
      if (desc) title.append(el('small', desc))
      input.id = key
      if (choices) {
        const { val: pVal, prefix } = parentInfo(key)
        input.add(new Option(prefix + '（' + valueText(key, pVal) + '）', ''))
        for (const [code, text] of Object.entries(choices)) input.add(new Option(text, key === 'foregroundBudgetMs' ? (code === 'unlimited' ? '2147483647' : String(Number(code) * 1000)) : code))
      }
      const value = current.layers[scope]?.[key]
      if (choices && value !== undefined && ![...input.options].some(o => o.value === String(value))) {
        input.add(new Option('当前值（' + valueText(key, value) + '）', String(value)))
      }
      input.value = value === undefined ? '' : key === 'foregroundBudgetMs' ? String(value) : String(value)
      const onEdit = () => { draftId = operationId(); preview() }
      input.oninput = onEdit
      input.onchange = onEdit
      field.append(title, input)
      $('fields').append(field)
    }
    preview()
    $('changes').replaceChildren()
    const changes = current.changes[scope] || []
    if (!changes.length) return
    const changeSummary = c => {
      const keys = [...new Set([...Object.keys(c.before || {}), ...Object.keys(c.after || {})])]
        .filter(k => JSON.stringify(c.before?.[k]) !== JSON.stringify(c.after?.[k]))
      const parts = keys.slice(0, 2).map(k => `${fields[k]?.[0] || k}：${valueText(k, c.before?.[k])} → ${valueText(k, c.after?.[k])}`)
      return (c.reverts ? '撤销 · ' : '') + (parts.join('；') || '设置更新') + (keys.length > 2 ? ` 等 ${keys.length} 项` : '')
    }
    const fold = el('details'); fold.className = 'fold-sub'; fold.id = 'settingsHistoryFold'
    fold.append(el('summary', `设置历史（共 ${changes.length} 次）`))
    const bar = el('div'); bar.className = 'row'; bar.style.margin = '4px 0 6px'
    const undo = el('button', '撤销最近一次变更'); undo.type = 'button'; undo.className = 'sm plain link'
    undo.onclick = async () => {
      const latest = changes[0]
      const lines = []
      for (const key of new Set([...Object.keys(latest.before), ...Object.keys(latest.after)])) {
        if (latest.before[key] === latest.after[key]) continue
        lines.push((fields[key]?.[0] || key) + '：' + valueText(key, latest.after[key]) + ' → ' + valueText(key, latest.before[key]))
      }
      const ok = await confirmAction({ title: '撤销最近一次设置变更？', body: (lines.length ? lines.join('\n') : '将恢复上一版本的设置。'), confirmLabel: '确认撤销' })
      if (ok) change('settings_revert', { changeId: latest.id }, operationId())
    }
    bar.append(undo)
    fold.append(bar)
    $('changes').append(fold)
    let cPage = 1
    const perPage = 5
    const renderPage = () => {
      fold.querySelectorAll('.c-item, .c-pager').forEach(n => n.remove())
      const pages = Math.max(1, Math.ceil(changes.length / perPage))
      const items = changes.slice((cPage - 1) * perPage, cPage * perPage)
      for (const c of items) {
        const item = el('details'); item.className = 'fold-sub c-item'
        item.append(el('summary', `${when(c.at).slice(5)} · ${changeSummary(c)}`))
        for (const key of new Set([...Object.keys(c.before || {}), ...Object.keys(c.after || {})])) {
          if (c.before[key] === c.after[key]) continue
          item.append(stat(fields[key]?.[0] || key, valueText(key, c.before[key]) + ' → ' + valueText(key, c.after[key])))
        }
        fold.append(item)
      }
      if (pages > 1) {
        const pager = el('div'); pager.className = 'pager-bar c-pager'
        const prev = el('button', '上一页'); prev.type = 'button'; prev.className = 'sm'; prev.disabled = cPage <= 1
        prev.onclick = () => { cPage--; renderPage() }
        const nextB = el('button', '下一页'); nextB.type = 'button'; nextB.className = 'sm'; nextB.disabled = cPage >= pages
        nextB.onclick = () => { cPage++; renderPage() }
        pager.append(prev, el('small', `第 ${cPage} / ${pages} 页`), nextB)
        fold.append(pager)
      }
    }
    renderPage()
  }
  function preview() {
    const scope = 'project'
    const changed = []
    let dirty = false
    let invalid = false
    for (const input of $('fields').querySelectorAll('select,input:enabled')) {
      const key = input.id
      if (!input.validity.valid) { invalid = true; dirty = true; continue }
      const savedVal = current.layers[scope]?.[key]
      const savedStr = savedVal === undefined ? '' : String(savedVal)
      if (String(input.value) !== savedStr) dirty = true
      let value, source
      for (const layer of ['defaults','global','shared','project']) {
        const v = layer === scope ? input.value : current.layers[layer]?.[key]
        if (v === '' || v === undefined) continue
        value = layer === scope && key === 'foregroundBudgetMs' ? Number(v) : v
        source = layer
      }
      if (String(value) !== String(current.values[key]) || source !== current.sources[key]) {
        changed.push(fields[key][0] + ' → ' + valueText(key, value) + '（' + scopes[source] + '）')
      }
    }
    settingsDirty = dirty
    $('dirtyBadge').hidden = !dirty
    $('discardPolicy').hidden = !settingsDirty
    $('preview').textContent = invalid
      ? '请选择合法的等待时间档位'
      : changed.length ? '预计生效 · ' + changed.join('，') : ''
    updateTabIndicators()
  }
