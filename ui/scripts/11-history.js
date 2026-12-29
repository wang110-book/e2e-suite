  function isRuleDeterminedRun(run) {
    if (!run) return false
    const isBlock = run.decision === 'block'
    const isCleanPass = run.decision === 'pass' && run.testResult === 'passed'
    const isLargeChange = run.decision === 'unevaluated' && run.reason === 'large-change'
    const isCoverageReduced = run.decision === 'unevaluated' && run.reason === 'coverage-reduced'
    return !isBlock && !isCleanPass && !isLargeChange && !isCoverageReduced
  }

  function buildRecordButton(r) {
    const item = el('button')
    item.type = 'button'
    item.className = 'record'
    item.dataset.runId = r.id
    if (selectedRunId === r.id) item.setAttribute('aria-current', 'true')
    const head = el('div'); head.className = 'record-head'
    const title = el('span'); title.className = 'record-title'
    const dot = el('span'); dot.className = 'dot dot-' + (runTone(r) || 'muted')
    title.append(dot, el('span', outcome(r)))
    const metaRight = el('span'); metaRight.className = 'record-meta'
    if (r.review) {
      const rvPill = pill(verdictShortLabel(r.review.verdict, r) || '已复核', r.review.verdict === 'confirmed' ? 'ok' : 'warn')
      if (r.review.note) rvPill.title = String(r.review.note).trim()
      metaRight.append(rvPill)
    } else if (r.decision === 'block') {
      metaRight.append(pill('待复核', 'warn'))
    } else if (isRuleDeterminedRun(r)) {
      const gatePill = pill('门禁已判')
      gatePill.title = reasons[r.reason] || r.reason || '门禁规则直接判定'
      metaRight.append(gatePill)
    }
    if (Number.isFinite(r.durationMs)) {
      const dur = el('small', formatDuration(r.durationMs))
      dur.className = 'record-dur'
      metaRight.append(dur)
    }
    head.append(title, metaRight)
    const sub = el('small', [relativeTime(r.at) || when(r.at), r.trigger === 'stop' ? '自动收工检查' : triggers[r.trigger] || '', r.runner,
      { full:'全部测试', subset:'部分测试', none:'未执行' }[r.scope],
      r.reason === 'green' ? '' : reasons[r.reason] || r.reason,
      r.module === '.' ? '' : r.module].filter(Boolean).join(' · '))
    sub.title = when(r.at)
    item.append(head, sub)
    const noteText = r.review?.note ? String(r.review.note).trim() : ''
    if (noteText) {
      const noteEl = el('small', '复核：' + noteText)
      noteEl.className = 'record-note'
      noteEl.title = noteText
      item.append(noteEl)
    }
    return item
  }

  function renderRunDetail(run) {
    selectedRunId = run.id
    for (const btn of $('records').querySelectorAll('.record')) {
      btn.setAttribute('aria-current', String(btn.dataset.runId === run.id))
    }
    const panel = $('detail')
    panel.replaceChildren()

    const head = el('div'); head.className = 'detail-header'
    const headLeft = el('div'); headLeft.className = 'detail-header-left'
    const rTone = runTone(run)
    const dIcon = el('span'); dIcon.className = 'state-icon is-sm ' + (rTone ? 'is-' + rTone : 'is-info')
    dIcon.append(rTone === 'ok' ? UI_ICONS.check() : rTone === 'danger' ? UI_ICONS.xCircle() : rTone === 'warn' ? UI_ICONS.alert() : UI_ICONS.info())
    const headCopy = el('div'); headCopy.className = 'detail-header-copy'
    const titleWrap = el('div'); titleWrap.className = 'detail-title-row'
    const h2 = el('strong', '运行详情'); h2.className = 'detail-title'
    titleWrap.append(h2, pill(outcome(run), rTone))
    const subInfo = el('small', info(run)); subInfo.className = 'muted'
    headCopy.append(titleWrap, subInfo)
    headLeft.append(dIcon, headCopy)
    const toolBtns = el('div'); toolBtns.className = 'detail-toolbar'
    if (run.decision === 'block' || run.testResult === 'failed') {
      const diagBtn = el('button', '失败归因诊断'); diagBtn.type = 'button'; diagBtn.className = 'ghost-btn sm'
      diagBtn.onclick = () => perform(async () => {
        await bound('qa_assist', { action: 'diagnose', runId: run.id })
        current.qa = await bound('qa_assist', { action: 'status' })
        const prevVerdict = $('detail').querySelector('.review-box select')?.value || ''
        const prevNote = $('detail').querySelector('.review-box input')?.value || ''
        lastDiagnosedRunId = run.id
        renderRunDetail(run)
        const nextVerdict = $('detail').querySelector('.review-box select')
        const nextNote = $('detail').querySelector('.review-box input')
        if (nextVerdict && prevVerdict) nextVerdict.value = prevVerdict
        if (nextNote && prevNote) {
          nextNote.value = prevNote
          nextNote.dispatchEvent(new Event('input'))
        }
        notify('已完成失败归因诊断', 'ok')
      })
      toolBtns.append(diagBtn)
    }
    if (hostCapabilities?.message && (run.decision === 'block' || run.testResult === 'failed')) {
      const ask = el('button', '发到当前对话排查'); ask.type = 'button'; ask.className = 'ghost-btn sm'
      ask.onclick = () => {
        const failing = (run.attempts || []).flatMap(a => a.failing || []).slice(0, 10)
        sendToChat(`请帮我排查项目「${current.project.name}」的测试运行 ${run.id}：${outcome(run)}（${reasons[run.reason] || run.reason || ''}）。${failing.length ? '失败用例：' + failing.join('、') : ''}`, { actionLabel: '发送失败排查请求' })
      }
      toolBtns.append(ask)
    }
    const copyId = el('button', '复制 ID'); copyId.type = 'button'; copyId.className = 'ghost-btn sm'
    copyId.onclick = () => copyText(run.id, '已复制运行 ID', copyId)
    const closeDetailBtn = el('button', '收起'); closeDetailBtn.type = 'button'; closeDetailBtn.className = 'plain sm'
    closeDetailBtn.onclick = (e) => { e.stopPropagation(); collapseRunDetail() }
    toolBtns.append(copyId, closeDetailBtn)
    head.append(headLeft, toolBtns)

    const metaGrid = el('div'); metaGrid.className = 'meta-grid'
    const addMeta = (label, value) => {
      const cell = el('div'); cell.className = 'meta-cell'
      cell.append(el('small', label), el('strong', value))
      metaGrid.append(cell)
    }
    addMeta('触发方式', triggers[run.trigger] || run.trigger || '未知')
    addMeta('耗时', formatDuration(run.durationMs))
    addMeta('模块', run.module === '.' || !run.module ? '项目根目录' : run.module)
    if (run.schedule) addMeta('选择依据', ({
      prepare:'采集修改前基线', strict:'严格全量', affected:'受影响目标', unmapped:'无法完整映射，检查全部',
      'full-requested':'指定全量', 'shared-config':'配置或依赖变化', 'shared-code':'公共代码变化',
      'large-change':'大范围改动', 'subset-fallback':'子集失败，回退全量',
      'new-tests-only':'仅新增独立测试，快验新用例',
      'file-cache-affected':'运行时依赖缓存命中，仅验受影响测试',
      'file-cache-budgeted':'预算优先快验高优受影响测试',
      'smart-hub-smoke':'核心模块编辑，先验核心单测',
      'smart-slow-suite':'慢套件开发态，先验直接关联测试',
      'fast-fail':'快筛优先命中失败，提前拦截'
    })[run.schedule.reason] || run.schedule.reason)
    if (run.repeatOf) addMeta('重复问题', run.repeatOf)
    if (run.parentRunId) addMeta('复验来源', run.parentRunId)
    panel.append(head, metaGrid)

    if (run.messages?.length) {
      const fullMsg = run.messages.join(' ')
      const isOk = runTone(run) === 'ok'
      const callout = el('div'); callout.className = 'detail-callout' + (isOk ? ' is-ok' : '')
      callout.append(isOk ? UI_ICONS.check() : UI_ICONS.info())
      const cBody = el('div'); cBody.className = 'detail-callout-body'
      if (fullMsg.length > 160) {
        const p = el('p', fullMsg.slice(0, 150) + '…')
        const toggle = el('button', '展开完整说明'); toggle.type = 'button'; toggle.className = 'ghost-btn sm'
        let expanded = false
        toggle.onclick = () => {
          expanded = !expanded
          p.textContent = expanded ? fullMsg : fullMsg.slice(0, 150) + '…'
          toggle.textContent = expanded ? '收起说明' : '展开完整说明'
        }
        cBody.append(p, toggle)
      } else {
        cBody.append(el('p', fullMsg))
      }
      callout.append(cBody)
      panel.append(callout)
    }
    if (run.referenceOnly) {
      const callout = el('div'); callout.className = 'detail-callout'
      callout.append(UI_ICONS.alert())
      const cBody = el('div'); cBody.className = 'detail-callout-body'
      cBody.append(el('p', '注意：本次运行入口与保护基线不一致，结果仅供参考，未修改保护基线。'))
      callout.append(cBody)
      panel.append(callout)
    }
    const diagnostic = current?.qa?.recentDiagnoses?.find(item=>item.runId === run.id)
    if (diagnostic) {
      const diag = el('details')
      if (lastDiagnosedRunId === run.id) { diag.open = true; lastDiagnosedRunId = null }
      diag.append(el('summary', diagnostic.source === 'deterministic' ? '本地失败分析' : '模型辅助分析'),
        el('p',diagnostic.summary),stat('可能原因',diagnostic.rootCause),stat('建议',diagnostic.suggestedFixHint))
      panel.append(diag)
    }
    if (run.tail?.trim()) {
      const evidence = el('details')
      const pre = el('pre', run.tail)
      pre.className = 'mono code-block'
      evidence.append(el('summary', run.testResult === 'failed' ? '本次错误输出（节选）' : '本次运行输出（节选）'), pre)
      panel.append(evidence)
    }

    // Top-priority failures & alerts block
    const failingNames = (run.attempts || []).flatMap(a => a.failing || [])
    const problems = (run.attempts || []).map(a => a.problem || a.error).filter(Boolean)
    const alertCount = failingNames.length + problems.length + (run.changedAssertions?.length || 0) +
      (run.assetChanges?.length || 0) + (run.missingCases?.length || 0)
    if (alertCount) {
      const fBox = el('details'); fBox.className = 'failure-box'; fBox.open = true
      const fSum = el('summary')
      const fTitle = el('span', '失败与异常摘要')
      fTitle.append(' ', pill(alertCount + ' 项', 'danger'))
      fSum.append(fTitle)
      fBox.append(fSum)

      const buildFailureGroup = (title, items, { defaultOpen = false, searchable = false, copyTextFn, renderItem } = {}) => {
        if (!items?.length) return
        const grp = el('details'); grp.className = 'fold-sub failure-group'; grp.open = defaultOpen
        const sum = el('summary')
        const headSpan = el('span'); headSpan.className = 'fail-group-head'
        headSpan.append(el('span', title), pill(items.length + ' 项', 'danger'))
        sum.append(headSpan)
        grp.append(sum)

        const list = el('div'); list.className = 'scroll-list'
        const toolbar = el('div'); toolbar.className = 'fail-toolbar'
        let searchInput = null
        let countNote = null
        const drawRows = q => {
          const kw = String(q || '').trim().toLowerCase()
          const matched = kw
            ? items.map((item, idx) => ({ item, idx })).filter(({ item }) => String(typeof item === 'string' ? item : (item?.file || item)).toLowerCase().includes(kw))
            : items.map((item, idx) => ({ item, idx }))
          list.replaceChildren()
          if (!matched.length) {
            const empty = el('p', '没有匹配的项目'); empty.className = 'muted'
            empty.style.padding = '10px 4px'
            list.append(empty)
          } else {
            for (const { item, idx } of matched) list.append(renderItem(item, idx))
          }
          if (countNote) countNote.textContent = kw ? `匹配 ${matched.length} / ${items.length}` : `共 ${items.length} 项`
        }
        if (searchable && items.length > 8) {
          searchInput = el('input'); searchInput.type = 'search'; searchInput.className = 'fail-search'
          searchInput.placeholder = `筛选${title}…`
          searchInput.setAttribute('aria-label', `筛选${title}`)
          searchInput.oninput = () => drawRows(searchInput.value)
          countNote = el('small', `共 ${items.length} 项`); countNote.className = 'muted'
          toolbar.append(searchInput, countNote)
        }
        if (copyTextFn && items.length > 1) {
          const copyAll = el('button', '复制全部'); copyAll.type = 'button'; copyAll.className = 'ghost-btn sm'
          copyAll.onclick = () => copyText(copyTextFn(), `已复制全部${title}`, copyAll)
          toolbar.append(copyAll)
        }
        if (toolbar.childElementCount) grp.append(toolbar)
        grp.append(list)
        drawRows('')
        fBox.append(grp)
      }

      buildFailureGroup('运行异常', problems, {
        defaultOpen: true,
        copyTextFn: () => problems.join('\n'),
        renderItem: (msg, idx) => {
          const row = el('div'); row.className = 'fail-row'
          const n = el('span', '#' + (idx + 1)); n.className = 'fail-idx'
          const txt = el('span', msg); txt.className = 'fail-name is-danger'
          row.append(n, txt)
          return row
        },
      })
      buildFailureGroup('失败用例', failingNames, {
        defaultOpen: failingNames.length <= 8,
        searchable: true,
        copyTextFn: () => failingNames.join('\n'),
        renderItem: (name, idx) => {
          const row = el('div'); row.className = 'fail-row'
          const n = el('span', '#' + (idx + 1)); n.className = 'fail-idx'
          const nm = el('span', name); nm.className = 'fail-name is-danger'
          const cp = el('button', '复制'); cp.type = 'button'; cp.className = 'ghost-btn sm'
          cp.onclick = () => copyText(name, '已复制失败用例名', cp)
          row.append(n, nm, cp)
          return row
        },
      })
      buildFailureGroup('原测试断言变更', run.changedAssertions || [], {
        defaultOpen: (run.changedAssertions?.length || 0) <= 5,
        searchable: true,
        copyTextFn: () => (run.changedAssertions || []).join('\n'),
        renderItem: (name, idx) => {
          const row = el('div'); row.className = 'fail-row'
          const n = el('span', '#' + (idx + 1)); n.className = 'fail-idx'
          const nm = el('span', name); nm.className = 'fail-name'
          row.append(n, nm)
          return row
        },
      })
      buildFailureGroup('测试资产变化', run.assetChanges || [], {
        defaultOpen: (run.assetChanges?.length || 0) <= 5,
        renderItem: (d, idx) => {
          const row = el('div'); row.className = 'fail-row'
          const n = el('span', '#' + (idx + 1)); n.className = 'fail-idx'
          const reason = el('span', d.reason === 'samples' ? '输入或预期变化 · ' + d.previous + ' → ' + d.current + ' 项' : d.reason === 'range' ? '覆盖区间缩减' : '调用入口或模板变化')
          reason.className = 'muted'
          row.append(n, fileLink(d.file), reason)
          return row
        },
      })
      buildFailureGroup('缺少受保护用例', run.missingCases || [], {
        defaultOpen: (run.missingCases?.length || 0) <= 5,
        searchable: true,
        copyTextFn: () => (run.missingCases || []).join('\n'),
        renderItem: (name, idx) => {
          const row = el('div'); row.className = 'fail-row'
          const n = el('span', '#' + (idx + 1)); n.className = 'fail-idx'
          const nm = el('span', name); nm.className = 'fail-name'
          const cp = el('button', '复制'); cp.type = 'button'; cp.className = 'ghost-btn sm'
          cp.onclick = () => copyText(name, '已复制用例名', cp)
          row.append(n, nm, cp)
          return row
        },
      })
      panel.append(fBox)
    }

    const delivery = run.schedule?.delivery
    if (delivery) {
      panel.append(stat('交付检查', delivery.status === 'checked' ? '项目回归通过' : reasons[delivery.reason] || delivery.reason || '未取得通过证据'))
      for (const method of delivery.called || []) panel.append(stat('新增测试调用', method))
      if (delivery.file) {
        const w = el('div'); w.className = 'row stat'
        w.append(el('span', '涉及文件'), fileLink(delivery.file))
        panel.append(w)
      }
      for (const file of delivery.added || []) {
        const w = el('div'); w.className = 'row stat'
        w.append(el('span', '新增测试'), fileLink(file))
        panel.append(w)
      }
    }

    // Advisory test hygiene, redundancy & coupling hints (never counted in red alertCount)
    const nsList = Array.isArray(run.nsWarnings) ? run.nsWarnings : []
    const hygList = Array.isArray(run.hygieneWarnings) ? run.hygieneWarnings : []
    const dupList = Array.isArray(run.redundancyWarnings) ? run.redundancyWarnings : []
    const fanInList = Array.isArray(run.couplingMetrics?.testFanIn) ? run.couplingMetrics.testFanIn : []
    const blastList = Array.isArray(run.couplingMetrics?.sourceBlast) ? run.couplingMetrics.sourceBlast : []
    const hygTotal = nsList.length + hygList.length + dupList.length + fanInList.length + blastList.length
    if (hygTotal > 0) {
      const highSmellCodes = new Set(['assertionless-test', 'tautological-assertion', 'focused-test'])
      const hasHighSignal = nsList.length > 0 || hygList.some(w => highSmellCodes.has(w?.code))
      const hBox = el('details'); hBox.className = 'fold-sub'; hBox.open = hasHighSignal
      const hSum = el('summary')
      const hHead = el('span'); hHead.className = 'fail-group-head'
      hHead.append(el('span', '测试卫生与耦合建议'), pill(hygTotal + ' 项 · 仅建议', hasHighSignal ? 'warn' : ''))
      hSum.append(hHead)
      hBox.append(hSum)

      const hList = el('div'); hList.className = 'scroll-list'
      const addAdvisoryRow = (codeLabel, tone, relPath, msg, fix) => {
        const row = el('div'); row.className = 'fail-row'
        const meta = el('div'); meta.style.display = 'flex'; meta.style.flexDirection = 'column'; meta.style.gap = '2px'; meta.style.minWidth = '0'; meta.style.flex = '1'
        const top = el('div'); top.className = 'row'; top.style.gap = '6px'; top.style.flexWrap = 'wrap'
        top.append(pill(codeLabel, tone))
        if (relPath) top.append(fileLink(relPath))
        meta.append(top)
        if (msg) meta.append(el('span', msg))
        if (fix) {
          const fx = el('small', fix); fx.className = 'muted'
          meta.append(fx)
        }
        row.append(meta)
        hList.append(row)
      }
      for (const w of nsList) addAdvisoryRow(w?.code || 'namespace', 'warn', w?.file, w?.msg, w?.fix)
      for (const w of hygList) addAdvisoryRow(w?.code || 'hygiene', highSmellCodes.has(w?.code) ? 'warn' : '', w?.file, w?.msg, w?.fix)
      for (const w of dupList) addAdvisoryRow(w?.code || 'duplicate-test-overlap', '', w?.file, w?.msg, w?.fix)
      for (const item of fanInList) {
        addAdvisoryRow(item?.high ? '高耦合' : '依赖扇入', item?.high ? 'warn' : '', item?.file,
          `运行时依赖 ${item?.depCount ?? '?'} 个文件（${item?.layer || 'other'} 层）`,
          item?.high ? '建议拆分无关依赖，使单元测试聚焦单一模块。' : '')
      }
      for (const item of blastList) {
        addAdvisoryRow(item?.high ? '大爆炸半径' : '影响面', item?.high ? 'warn' : '', item?.file,
          `改动波及 ${item?.affectedTests ?? '?'}/${item?.totalTests ?? '?'} 个测试（${Math.round((item?.blastRatio || 0) * 100)}%）`,
          item?.high ? '共享依赖影响范围较大，建议评估是否需要拆分接口或缩减耦合夹具。' : '')
      }
      hBox.append(hList)
      panel.append(hBox)
    }

    // Review section near top for immediate triage
    const canReviseModelReview = Boolean(run.review?.source === 'gate-model')
    if (run.review && !canReviseModelReview) {
      const rv = el('div'); rv.className = 'card card-soft'
      const rh = el('div'); rh.className = 'row'
      rh.append(el('strong', '复核结果'), pill(verdictLabel(run.review.verdict, run), run.review.verdict === 'confirmed' ? 'ok' : 'warn'))
      rv.append(rh)
      if (run.review.note) rv.append(el('p', run.review.note))
      if (run.review.at) rv.append(el('small', when(run.review.at)))
      panel.append(rv)
    } else if (!isRuleDeterminedRun(run) || canReviseModelReview) {
      const review = el('details'); review.open = run.decision === 'block'
      const box = el('div'); box.className = 'review-box'
      const verdict = el('select'), note = el('input'), count = el('small', '0 / 500'), submit = el('button', canReviseModelReview ? '确认 / 修改复核结论' : '提交复核')
      submit.type = 'button'; submit.className = 'primary'
      const options = run.decision === 'block'
        ? ['confirmed', 'false-block']
        : run.decision === 'pass' && run.testResult === 'passed'
          ? ['confirmed', 'missed', 'false-green']
          : ['confirmed', 'missed']
      verdict.append(new Option('选择结论', ''), ...options.map(k => new Option(verdictLabel(k, run), k)))
      if (canReviseModelReview) { verdict.value = run.review.verdict; note.value = run.review.note || '' }
      verdict.setAttribute('aria-label','复核结论')
      note.setAttribute('aria-label','复核备注')
      note.maxLength = 500
      note.placeholder = '备注（可选）'
      note.value = note.value || ''
      note.oninput = () => { count.textContent = note.value.length + ' / 500' }
      count.textContent = note.value.length + ' / 500'
      const noteRow = el('div'); noteRow.className = 'row'
      noteRow.append(el('small', canReviseModelReview ? '此条为分析模型自动给出，你可以确认或修改后保存；人工提交后将锁定。' : '提交后将保留本次结论，不能重复修改。'), count)

      // Model suggestion prefill button
      if (current?.gateModel?.enabled) {
        const suggestBtn = el('button', '让分析模型建议结论'); suggestBtn.type = 'button'; suggestBtn.className = 'sm'
        suggestBtn.title = '调用分析模型给出建议结论并预填到下拉框，仍需你点击提交才生效'
        suggestBtn.onclick = () => {
          suggestBtn.disabled = true
          suggestBtn.textContent = '正在分析…'
          perform(async () => {
            const s = await bound('qa_assist', { action: 'suggest_review', runId: run.id })
            if (s.verdict && options.includes(s.verdict)) { verdict.value = s.verdict; verdict.dispatchEvent(new Event('change')) }
            if (s.note && s.reason !== 'insufficient-evidence') { note.value = s.note; note.dispatchEvent(new Event('input')) }
            const evLabels = { 'git-diff': '代码 Diff', 'commit-diff': '基线提交 Diff', 'protected-diff': '受保护测试基线 Diff', 'error-tail': '报错堆栈', 'test-snippet': '相关用例源码', 'gate-diagnostics': '门禁诊断与测试配置' }
          const used = Array.isArray(s.evidenceUsed) && s.evidenceUsed.length
            ? s.evidenceUsed.map(k => evLabels[k] || k).join(' + ')
            : ''
          notify(
            s.source === 'model'
              ? (used ? `已结合 ${used} 生成分析模型建议，请核对后点击提交` : '已填入分析模型建议，请核对后点击提交')
              : s.reason === 'rule-determined'
                ? '无需调用模型'
                : s.reason === 'insufficient-evidence'
                  ? (s.note || '缺少可核对的运行证据或输入预算不足，未调用模型')
                  : s.reason === 'reasoning-token-exhausted'
                    ? '模型输出达到上限，请在设置调高最大输出 Token'
                    : s.reason === 'request-timeout'
                      ? `分析模型请求超时（${s.timeoutSec || Math.round((current?.gateModel?.timeoutMs || 900000) / 1000)} 秒），可在设置调大超时`
                      : s.reason === 'request-failed'
                        ? `分析模型请求失败${s.error ? '：' + String(s.error).slice(0, 80) : ''}`
                        : '未能获取模型建议，请手动选择结论',
            s.source === 'model' ? 'ok' : undefined,
          )
          }).finally(() => { if (suggestBtn.isConnected) { suggestBtn.disabled = false; suggestBtn.textContent = '让分析模型建议结论' } })
        }
        box.append(verdict, note, noteRow, suggestBtn, submit)
      } else {
        box.append(verdict, note, noteRow, submit)
      }
      review.append(el('summary', '复核本次运行'), box)
      submit.onclick = async () => {
        if (!verdict.value) return notify('请选择复核结论', true)
        const lockNote = canReviseModelReview ? '将以此结论覆盖模型先前的判断，保存后锁定不可再改。' : '本次结论提交后无法更改。'
        if (!await confirmAction({ title:'提交「' + verdictLabel(verdict.value, run) + '」复核？',
          body:lockNote + (note.value ? '\n备注 · ' + note.value : ''),
          confirmLabel:'确认提交' })) return
        perform(async () => {
          const res = await bound('run_review', { id: run.id, verdict: verdict.value, note: note.value })
          // A completed review may leave the pending queue. Keep its receipt visible.
          try {
            await refreshOverview()
            if (!selectedRunId) renderRunDetail(await bound('run_detail', {id:run.id}))
          } catch {
            renderRunDetail({...run, review:res})
            notify('已记录复核，刷新列表失败，请手动刷新。',true)
            return
          }
          notify('复核已记录', 'ok')
        })
      }
      panel.append(review)
    }


    // Collapsible diagnostic details
    if (run.attempts?.length) {
      const execDet = el('details')
      execDet.append(el('summary', '执行与构建明细 · ' + run.attempts.length + ' 步'))
      for (const [index, attempt] of run.attempts.entries()) {
        execDet.append(el('h3', (attempt.stage === 'build' ? '构建' : '测试') + ' · ' + (index + 1)),
          stat('退出码', attempt.status ?? '未知'))
        const evidence = attempt.evidence
        if (attempt.timing) execDet.append(stat('入口与耗时', (attempt.entry || '') + ' · ' + formatDuration(attempt.timing.elapsedMs)))
        if (attempt.timing?.startupMs != null) execDet.append(stat('启动 / 测试进程窗口 / 收尾',
          [attempt.timing.startupMs, attempt.timing.workersMs, attempt.timing.drainMs].map(formatDuration).join(' / ')))
        if (evidence?.total != null) execDet.append(stat('用例 / 跳过', evidence.total + ' / ' + evidence.skipped))
        for (const target of attempt.targets || []) execDet.append(stat('选中目标', target))
        for (const file of evidence?.missing || []) execDet.append(stat('缺少执行证据', file))
      }
      if (run.commit) execDet.append(stat('运行前 HEAD', String(run.commit).slice(0, 12)))
      if (run.protection?.commit) {
        execDet.append(stat('保护基线', String(run.protection.commit).slice(0, 12)))
        if (run.protection.requirement) execDet.append(stat('要保护的行为', run.protection.requirement))
      }
      panel.append(execDet)
    }
    if (run.policy) {
      const polDet = el('details')
      polDet.append(el('summary', '运行时策略'))
      for (const [key, [label]] of Object.entries(fields)) {
        if (!run.policy.values || !Object.hasOwn(run.policy.values, key)) continue
        polDet.append(stat(label, valueText(key, run.policy.values[key]) + ' · ' + scopes[run.policy.sources[key]]))
      }
      polDet.append(stat('严格判定', run.policy.strict ? '开启' : '关闭'))
      panel.append(polDet)
    }
    if (run.changedFiles?.length) {
      const files = el('details')
      files.append(el('summary', '改动文件 · ' + run.changedFiles.length))
      const flist = el('div'); flist.className = 'scroll-list'
      for (const file of run.changedFiles) flist.append(fileLink(file))
      files.append(flist)
      panel.append(files)
    }
    for (const d of panel.querySelectorAll(':scope > details:not(.failure-box)')) d.classList.add('fold-sub')
    mountDetailUnderRecord(run.id)
  }

  function mountDetailUnderRecord(runId) {
    const panel = $('detail'), home = $('detailHome')
    if (!panel || !home) return
    const record = [...$('records').querySelectorAll('.record')].find(b => b.dataset.runId === runId)
    if (!record) {
      home.hidden = false
      home.append(panel)
      return
    }
    home.hidden = true
    for (const old of $('records').querySelectorAll('.record-detail')) {
      if (old.contains(panel)) home.append(panel)
      old.remove()
    }
    const wrap = document.createElement('div')
    wrap.className = 'record-detail record-detail-inline'
    wrap.dataset.forRun = runId
    wrap.append(panel)
    record.insertAdjacentElement('afterend', wrap)
  }

  function collapseRunDetail() {
    selectedRunId = null
    for (const b of $('records').querySelectorAll('.record')) b.removeAttribute('aria-current')
    const panel = $('detail'), home = $('detailHome')
    for (const old of $('records').querySelectorAll('.record-detail')) old.remove()
    if (panel && home) {
      const empty = el('div', '选择一条运行记录，查看证据并提交复核。')
      empty.className = 'detail-empty'
      panel.replaceChildren(empty)
      home.append(panel)
      home.hidden = true
    }
  }

  async function openRunDetail(runId) {
    if (busy) {
      const start = Date.now()
      while (busy && Date.now() - start < 5000) await new Promise(r => setTimeout(r, 80))
    }
    return perform(async () => {
      const run = await bound('run_detail', { id: runId })
      renderRunDetail(run)
      const wrap = $('records').querySelector('.record-detail')
      if (wrap) wrap.scrollIntoView({ block: 'nearest' })
      notify('')
    }).then(() => { if (selectedRunId === runId) $('detail').focus({preventScroll:true}) })
  }

  function renderFilterChips() {
    const bar = $('activeFilters')
    bar.replaceChildren()
    const items = []
    if ($('filter').value) items.push(['判定：' + $('filter').selectedOptions[0].textContent, () => { $('filter').value = ''; loadRecords(0) }])
    if ($('sessionOnly').checked) items.push(['仅本次会话', () => { $('sessionOnly').checked = false; loadRecords(0) }])
    if ($('day').value) items.push(['日期：' + $('day').value, () => { $('day').value = ''; loadRecords(0) }])
    if ($('module').value.trim()) items.push(['模块：' + $('module').value.trim(), () => { $('module').value = ''; appliedReason = null; loadRecords(0) }])
    if (appliedReason) items.push(['原因：' + (reasons[appliedReason] || appliedReason), () => { appliedReason = null; loadRecords(0) }])
    for (const [label, clearFn] of items) {
      const b = el('button', label + ' ×')
      b.type = 'button'; b.className = 'sm pill pill-accent'
      b.onclick = clearFn
      bar.append(b)
    }
    bar.hidden = !items.length
    $('clearFilters').hidden = !items.length
  }

  function renderHistoryPage(page) {
    historyPageCount = Array.isArray(page?.items) ? page.items.length : 0
    records(page, false)
  }

  function records(page, append = false) {
    const panel = $('detail'), home = $('detailHome')
    if (!append) {
      if (home && panel) home.append(panel)
      for (const old of $('records').querySelectorAll('.record-detail')) old.remove()
      $('records').replaceChildren()
      if (!selectedRunId || !page.items.some(r => r.id === selectedRunId)) {
        selectedRunId = null
        const empty = el('div', '选择记录查看详情')
        empty.className = 'detail-empty'
        $('detail').replaceChildren(empty)
        if (home) home.hidden = true
      }
    }
    for (const r of page.items) {
      const item = buildRecordButton(r)
      item.onclick = () => {
        if (selectedRunId === r.id && $('records').querySelector('.record-detail')) collapseRunDetail()
        else openRunDetail(r.id)
      }
      $('records').append(item)
    }
    if (!$('records').children.length) $('records').append(el('p', '没有匹配的运行记录'))
    if (!append && selectedRunId && $('detail').querySelector('.detail-title')) mountDetailUnderRecord(selectedRunId)
    next = page.next
  }
