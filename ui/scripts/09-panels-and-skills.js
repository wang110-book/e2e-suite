  function renderGateDiag(gs) {
    const sum = $('gateDiagSummary')
    const body = $('gateDiagBody')
    body.replaceChildren()
    if (!gs) { sum.textContent = '工作区与门禁诊断'; body.append(el('small', '暂无诊断信息')); return }
    const dirtyCount = gs.dirty?.length || 0
    const qKeys = gs.quarantine ? Object.keys(gs.quarantine) : []
    sum.textContent = '工作区与门禁诊断' + (dirtyCount ? ' · ' + dirtyCount + ' 个待检改动' : ' · 无待检改动') + (qKeys.length ? ' · ' + qKeys.length + ' 项隔离' : '')
    if (gs.changeSurface?.jointE2eSuggested) {
      const banner = el('div')
      banner.className = 'banner'
      const txt = el('span', '检测到前后端同时改动，建议执行联动测试')
      const go = el('button', '查看测试技能')
      go.type = 'button'; go.className = 'sm primary'
      go.onclick = () => tab('assetsTab')
      banner.append(txt, go)
      body.append(banner)
    }
    body.append(stat('最近全绿记录', gs.everGreen ? when(gs.everGreen) : '暂无'))
    if (dirtyCount) {
      const wrap = el('details'); wrap.className = 'fold-sub'
      wrap.open = dirtyCount <= 8
      wrap.append(el('summary', '待检改动文件 · ' + dirtyCount))
      const dirtySub = el('small', '上次通过检查后有改动的文件，验证通过后自动清空')
      dirtySub.className = 'muted'
      dirtySub.style.display = 'block'
      const list = el('div'); list.className = 'scroll-list'
      for (const f of gs.dirty.slice(0, 60)) {
        const row = el('div'); row.className = 'list-item'
        row.append(fileLink(f))
        list.append(row)
      }
      if (dirtyCount > 60) list.append(el('small', '其余 ' + (dirtyCount - 60) + ' 个文件省略'))
      wrap.append(dirtySub, list)
      body.append(wrap)
    }
    if (qKeys.length) {
      body.append(el('h3', '抖动隔离用例 · ' + qKeys.length))
      for (const name of qKeys) {
        const infoQ = gs.quarantine[name]
        body.append(stat(name, '抖动 ' + (infoQ.flakyHits || 0) + ' 次 · 连续绿 ' + (infoQ.greenStreak || 0)))
      }
    }
    if (gs.logTail?.length) {
      const d = el('details'); d.className = 'fold-sub'
      d.append(el('summary', '门禁日志尾部 · ' + gs.logTail.length + ' 行'))
      const pre = el('pre', gs.logTail.join('\n'))
      pre.className = 'mono code-block'
      d.append(pre)
      body.append(d)
    }
  }

  let lastDiagnosedRunId = null
  let pendingSkillReview = null

  function renderQaPanels(qa) {
    const card = $('blindSpotCard')
    const brief = qa?.blindSpotBrief
    if (!card) return
    const visible = brief && brief.items?.length && !brief.dismissed
    card.hidden = !visible
    if (!visible) return
    $('blindSpotCount').textContent = `${brief.items.length} 条${brief.delivered ? ' · 已提交' : ''}`
    const list = $('blindSpotList'); list.replaceChildren()
    for (const item of brief.items.slice(0, 5)) {
      const line = el('div'); line.className = 'row stat'
      line.append(pill(item.severity === 'high' ? '高危' : '中危', item.severity === 'high' ? 'danger' : 'warn'), el('span', `${item.file} · ${item.reason}`))
      list.append(line)
    }
    $('sendBlindSpot').textContent = hostCapabilities?.message ? '发到当前对话补测' : '复制补测指令'
    $('sendBlindSpot').onclick = async () => {
      const ok = await confirmSendToChat(brief.oneShotPrompt || '请补齐当前阶段高价值覆盖盲区。', { actionLabel: '发送补测指令', allowClipboardFallback: true })
      if (!ok) return
      perform(async () => {
        const res = await bound('qa_assist', { action: 'consume_brief' })
        if (res.prompt) await deliverToChat(res.prompt, { allowClipboardFallback: true })
        current.qa = await bound('qa_assist', { action: 'status' })
        renderQaPanels(current.qa)
      })
    }
    $('dismissBlindSpot').onclick = () => perform(async () => {
      await bound('qa_assist', { action: 'dismiss_brief' })
      current.qa = await bound('qa_assist', { action: 'status' })
      renderQaPanels(current.qa)
    })
  }

  function renderFamily(family) {
    const box = $('familyPanel')
    const chatBtn = $('sendFamilyChat')
    if (!box) return
    box.replaceChildren()
    if (!family || !family.members?.length) {
      chatBtn.hidden = true
      box.append(el('small', '未发现可用的测试技能家族成员。'))
      return
    }
    chatBtn.hidden = !hostCapabilities?.message
    const phaseLabels = { env:'环境准备', design:'用例设计', exec:'黑盒执行', assert:'断言核对', report:'报告渲染', custom:'专项扩展' }
    const tierLabels = { project:'项目层', global:'全局层', builtin:'内置按需' }
    const toolbar = el('div'); toolbar.className = 'skill-toolbar'
    const phases = ['', ...new Set(family.members.map(m => m.phase))]
    const chips = el('div'); chips.className = 'chip-row'
    for (const ph of phases) {
      const b = el('button', ph ? phaseLabels[ph] || ph : '全部')
      b.type = 'button'; b.className = 'sm'
      b.setAttribute('aria-pressed', String(activeFamilyPhase === ph))
      b.onclick = () => { activeFamilyPhase = ph; renderFamily(family) }
      chips.append(b)
    }
    const presetBar = el('div'); presetBar.className = 'chip-row'
    for (const [preset, label] of [['all','全部开启'],['backend','纯后端精简'],['core','仅核心门禁']]) {
      const b = el('button', label); b.type = 'button'; b.className = 'sm'
      b.onclick = () => perform(async () => {
        await bound('modules_manage', { action: 'skill_preset', preset, scope: 'project' })
        await refreshOverview()
        notify(`已应用「${label}」技能预设`, 'ok')
      })
      presetBar.append(b)
    }
    toolbar.append(chips, presetBar)
    box.append(toolbar)
    if (family.conflicts?.length) {
      const warn = el('div'); warn.className = 'banner banner-warn'
      warn.append(el('span', '依赖提示：' + family.conflicts.join('；')))
      box.append(warn)
    }
    const searchRow = el('div'); searchRow.className = 'row'; searchRow.style.margin = '8px 0'
    const searchInput = el('input'); searchInput.placeholder = '搜索技能名称或描述…'; searchInput.id = 'skillSearchInput'
    searchInput.style.flex = '1'; searchInput.value = window.__skillSearch || ''
    searchRow.append(searchInput)
    box.append(searchRow)
    const list = (activeFamilyPhase ? family.members.filter(m => m.phase === activeFamilyPhase) : family.members)
      .filter(m => !window.__skillSearch || (m.name + ' ' + (m.description || '')).toLowerCase().includes(window.__skillSearch.toLowerCase()))
    if (!list.length) { box.append(el('small', '没有匹配的成员。')); return }

    // 按当前页扁平切分每页 8 条，跨 tier 分页显示但每行保留 tier 标识
    const PAGE_SIZE = 8
    const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE))
    window.__skillPage = Math.min(Math.max(1, window.__skillPage || 1), totalPages)
    const pageItems = list.slice((window.__skillPage - 1) * PAGE_SIZE, window.__skillPage * PAGE_SIZE)

    const listWrap = el('div'); listWrap.className = 'skill-list'
    for (const m of pageItems) {
      const row = el('div'); row.className = 'skill-row' + (m.enabled === false ? ' is-disabled' : '')
      const main = el('div'); main.className = 'skill-main'
      const titleWrap = el('div'); titleWrap.className = 'skill-title'
      titleWrap.append(el('strong', m.name), pill(phaseLabels[m.phase] || m.phase, m.phase === 'exec' ? 'accent' : ''))
      main.append(titleWrap)
      const metaParts = [m.description].filter(Boolean)
      if (metaParts.length) {
        const meta = el('div', metaParts.join(' · '))
        meta.className = 'skill-meta'; meta.title = metaParts.join(' · ')
        main.append(meta)
      }
      const ctrl = el('div'); ctrl.className = 'inline'
      if (m.managed) {
        const rm = el('button', '卸载'); rm.type = 'button'; rm.className = 'sm plain danger-btn'
        rm.onclick = async () => {
          const ok = await confirmAction({ title: `卸载「${m.name}」？`, body: '将删除该托管副本的技能文件与家族契约，此操作不可撤销。', confirmLabel: '确认卸载' })
          if (!ok) return
          perform(async () => {
            await bound('modules_manage', { action: 'skill_uninstall', name: m.name, tier: m.tier })
            await refreshOverview()
            notify(`已卸载技能「${m.name}」`, 'ok')
          })
        }
        ctrl.append(rm)
      }
      const toggle = el('input'); toggle.type = 'checkbox'; toggle.className = 'switch'
      toggle.checked = m.enabled !== false
      toggle.setAttribute('aria-label', `${m.enabled === false ? '启用' : '停用'} ${m.name}`)
      toggle.onchange = async () => {
        const ok = await perform(async () => {
          await bound('modules_manage', { action: toggle.checked ? 'skill_enable' : 'skill_disable', name: m.name, tier: m.tier || 'builtin', scope: 'project' })
          await refreshOverview()
          notify(`已${toggle.checked ? '启用' : '停用'}「${m.name}」`, 'ok')
        })
        if (!ok) toggle.checked = m.enabled !== false
      }
      ctrl.append(toggle)
      row.append(main, ctrl)
      listWrap.append(row)
    }
    box.append(listWrap)
    const pager = el('div'); pager.className = 'pager-bar'
    const prevB = el('button', '上一页'); prevB.type = 'button'; prevB.className = 'sm'; prevB.disabled = window.__skillPage <= 1
    prevB.onclick = () => { window.__skillPage--; renderFamily(family) }
    const nextB = el('button', '下一页'); nextB.type = 'button'; nextB.className = 'sm'; nextB.disabled = window.__skillPage >= totalPages
    nextB.onclick = () => { window.__skillPage++; renderFamily(family) }
    pager.append(prevB, el('small', `第 ${window.__skillPage} / ${totalPages} 页（共 ${list.length} 项）`), nextB)
    box.append(pager)
    searchInput.addEventListener('input', () => { window.__skillSearch = searchInput.value; window.__skillPage = 1; renderFamily(family); const elInp = $('skillSearchInput'); if (elInp) { elInp.focus(); elInp.setSelectionRange(elInp.value.length, elInp.value.length) } })
  }

  function wireSkillImport() {
    const fileInput = $('importSkillFile')
    if (fileInput && !fileInput.dataset.wired) {
      fileInput.dataset.wired = '1'
      fileInput.onchange = () => {
        const f = fileInput.files?.[0]
        if (!f) return
        const reader = new FileReader()
        reader.onload = () => {
          $('importSkillContent').value = String(reader.result || '')
          if (!$('importSkillName').value.trim()) {
            $('importSkillName').value = f.name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-')
          }
        }
        reader.readAsText(f, 'utf8')
      }
    }
    const reviewBtn = $('reviewImportSkill')
    const invalidateSkillReview = () => {
      pendingSkillReview = null
      $('confirmImportSkill').hidden = true
      $('importSkillReport').hidden = true
    }
    for (const id of ['importSkillName', 'importSkillScope', 'importSkillContent']) {
      const node = $(id)
      if (node && !node.dataset.invalidateWired) {
        node.dataset.invalidateWired = '1'
        node.addEventListener('input', invalidateSkillReview)
        node.addEventListener('change', invalidateSkillReview)
      }
    }
    if (reviewBtn && !reviewBtn.dataset.wired) {
      reviewBtn.dataset.wired = '1'
      reviewBtn.onclick = () => perform(async () => {
        const name = $('importSkillName').value.trim()
        const content = $('importSkillContent').value
        const scope = $('importSkillScope').value
        if (!name) { $('importSkillName').focus(); return notify('请先填写技能名称', true) }
        if (!content.trim()) { $('importSkillContent').focus(); return notify('请先填写或上传技能内容', true) }
        const res = await bound('modules_manage', { action: 'skill_review', name, content, scope })
        pendingSkillReview = res
        const out = $('importSkillReport'); out.hidden = false; out.replaceChildren()
        out.append(stat('审查来源', res.source === 'deterministic' ? '本地确定性审查' : '模型辅助 + 本地硬闸门'))
        out.append(stat('推断归属', `${res.contract.phase}${res.contract.after ? ' · after ' + res.contract.after : ''}`))
        if (res.securityIssues?.length) {
          const b = el('div'); b.className = 'banner banner-danger'
          b.append(el('span', '安全拦截：' + res.securityIssues.map(i => i.message).join('；')))
          out.append(b)
        }
        if (res.cycleConflicts?.length) {
          const b = el('div'); b.className = 'banner banner-danger'
          b.append(el('span', '环冲突：' + res.cycleConflicts.join('；')))
          out.append(b)
        }
        if (res.overlaps?.length) {
          const b = el('div'); b.className = 'banner banner-warn'
          b.append(el('span', '重叠提示：' + res.overlaps.map(o => o.name).join('、')))
          out.append(b)
        }
        if (res.evidenceWarnings?.length) out.append(el('small', res.evidenceWarnings.join(' ')))
        out.append(el('pre', res.diffPreview || res.adaptedContent))
        $('confirmImportSkill').hidden = false
        $('confirmImportSkill').disabled = !!res.blocked
      })
    }
    const confirmBtn = $('confirmImportSkill')
    if (confirmBtn && !confirmBtn.dataset.wired) {
      confirmBtn.dataset.wired = '1'
      confirmBtn.onclick = () => {
        if (!pendingSkillReview || pendingSkillReview.blocked) return
        perform(async () => {
          const { name, scope, contract } = pendingSkillReview
          const content = $('importSkillContent').value
          await bound('modules_manage', { action: 'skill_import', name, scope, contract, content, sourceLabel: 'panel' })
          pendingSkillReview = null
          $('importSkillReport').hidden = true
          $('confirmImportSkill').hidden = true
          $('importSkillName').value = ''
          $('importSkillContent').value = ''
          $('importSkillFile').value = ''
          await refreshOverview()
          notify(`已将技能「${name}」复制并纳入${scope === 'global' ? '全局层' : '项目层'}`, 'ok')
        })
      }
    }
  }
  wireSkillImport()

  async function runModelAnalysis(params, container) {
    if (gateModelDrafts.project || (gateModelScope === 'global' && gateModelDrafts.global)) {
      return notify('请先保存或放弃当前生效的模型设置草稿。', true)
    }
    const cfg = current.gateModel
    if (!cfg?.enabled || (cfg.maxCallsPerDay > 0 && cfg.remainingCallsToday <= 0)) {
      return notify('请检查「分析模型」开关和今日剩余次数。', true)
    }
    let origin = ''
    try { origin = new URL(cfg.baseUrl).origin }
    catch { return notify('模型 Base URL 无效，请先在设置中检查并保存。', true) }
    const data = params.prompt ? '输入的问题' : '强制脱敏后的报错尾部、代码差异与失败测试片段'
    if (!await confirmAction({title:'发送给分析模型？',body:'将把' + data + '发送至 ' + origin +
      '，使用模型 ' + (cfg.model || '默认模型') + '。本次请求可能产生费用。',confirmLabel:'发送分析'})) return
    perform(async () => {
      const res = await bound('gate_model', { action: 'analyze', ...params })
      container.replaceChildren()
      const box = el('div')
      if (res.ok) {
        box.className = 'analysis-box'
        box.append(el('strong', `分析模型结果 · ${formatDuration(res.latencyMs ?? 0)}`))
        box.append(el('pre', res.analysis || res.text || ''))
      } else {
        box.className = 'banner banner-warn'
        box.append(el('span', '分析已安全降级：' + (res.error || '不可用') + '（门禁判定不受影响）'))
      }
      container.append(box)
      const gm = await bound('gate_model', { action: 'get' })
      current.gateModel = gm
      if (!modelDirty) renderGateModel(gm)
      for (const button of document.querySelectorAll('[data-analysis]')) {
        button.disabled = gm.maxCallsPerDay > 0 && gm.remainingCallsToday <= 0
        button.textContent = button.dataset.analysis + '（' + quotaText(gm) + '）'
      }
    })
  }
