  function renderGateModel(cfg, opts = {}) {
    const box = opts.container || $('gateModelPanel')
    const sum = opts.summaryEl || $('gateModelSummary')
    if (!box) return
    const mySeq = String(++gateModelRenderSeq)
    box.dataset.renderSeq = mySeq
    box.replaceChildren()
    const isGlobal = opts.isGlobal || opts.scope === 'global'
    if (!cfg) { sum.textContent = '分析模型'; if (!isGlobal) snapshotGateModelDraft = null; return }
    const call = (name, args, o) => opts.ctxBinding ? boundWith(opts.ctxBinding, name, args, o) : bound(name, args, o)
    const applyModelResult = (nextCfg) => {
      if (current) current.gateModel = nextCfg
      if (typeof opts.onMutated === 'function') opts.onMutated()
      renderGateModel(nextCfg, opts)
      if (!isGlobal && current && selectedRunId && !$('detail').querySelector('.review-box input')?.value) {
        bound('run_detail', { id: selectedRunId }).then(renderRunDetail).catch(() => {})
      }
    }
    sum.textContent = cfg.enabled
      ? `分析模型 · 已启用（${quotaText(cfg)}）`
      : '分析模型 · 未启用'

    const providerHints = {
      'openai-compatible': 'https://api.openai.com/v1',
      'anthropic': 'https://api.anthropic.com',
      'gemini': 'https://generativelanguage.googleapis.com/v1beta',
      'custom-bearer': 'https://your-endpoint.example.com/analyze',
    }
    const renderedScope = opts.scope || (isGlobal ? 'global' : gateModelScope)
    const scopeLabel = renderedScope === 'global' ? '个人全局默认' : '当前项目'
    const otherScope = renderedScope === 'global' ? 'project' : 'global'
    const otherScopeLabel = otherScope === 'global' ? '个人全局默认' : '当前项目'
    const layer = cfg.layers?.[renderedScope] || {}
    const scopeSecret = cfg.secrets?.[renderedScope] || { hasApiKey: false, apiKeyPreview: null }
    const draft = gateModelDrafts[renderedScope]
    let draftCopySecretFrom = draft?.copySecretFrom || null
    const inherited = { ...cfg.layers?.defaults, ...(renderedScope === 'project' ? cfg.layers?.global : {}) }
    const fallbackPrefix = key => (renderedScope === 'project' && cfg.layers?.global?.[key] !== undefined ? '跟随全局' : '默认')
    const fallbackText = (key, val) => fallbackPrefix(key) + '（' + val + '）'

    const enabled = el('select')
    enabled.add(new Option(fallbackText('enabled', inherited.enabled ? '开启' : '关闭'), ''))
    enabled.add(new Option('关闭', 'false'))
    enabled.add(new Option('开启', 'true'))
    enabled.value = draft ? draft.enabled : (layer.enabled === undefined ? '' : String(!!layer.enabled))

    const providerLabels = {
      'openai-compatible': 'OpenAI 兼容接口',
      'anthropic': 'Anthropic',
      'gemini': 'Gemini',
      'custom-bearer': '自定义 Bearer 接口',
    }
    const provider = el('select')
    provider.add(new Option(fallbackText('provider', providerLabels[inherited.provider || 'openai-compatible'] || 'OpenAI 兼容接口'), ''))
    for (const pr of ['openai-compatible', 'anthropic', 'gemini', 'custom-bearer']) provider.add(new Option(providerLabels[pr], pr))
    provider.value = draft ? draft.provider : (layer.provider ?? '')

    const authLabels = { 'api-key': 'API Key（本机保存）', env: '环境变量（推荐）', 'authorized-host': '服务端自动授权' }
    const authMode = el('select')
    authMode.add(new Option(fallbackText('authMode', authLabels[inherited.authMode || 'api-key'] || 'API Key（本机保存）'), ''))
    for (const [val, lbl] of Object.entries(authLabels)) authMode.add(new Option(lbl, val))
    authMode.value = draft ? draft.authMode : (layer.authMode ?? '')

    const baseUrl = el('input'); baseUrl.value = draft ? draft.baseUrl : (layer.baseUrl ?? '')
    const model = el('input'); model.value = draft ? draft.model : (layer.model ?? '')
    model.placeholder = inherited.model && layer.model === undefined ? `${fallbackPrefix('model')}：${inherited.model}` : '模型名'
    const apiKeyEnv = el('input'); apiKeyEnv.value = draft ? draft.apiKeyEnv : (layer.apiKeyEnv ?? '')
    apiKeyEnv.placeholder = inherited.apiKeyEnv && layer.apiKeyEnv === undefined ? `${fallbackPrefix('apiKeyEnv')}：${inherited.apiKeyEnv}` : '环境变量名，如 OPENAI_API_KEY'
    const apiKey = el('input'); apiKey.type = 'password'
    apiKey.value = draft ? draft.apiKey : ''
    const defaultKeyPlaceholder = () => {
      if (draftCopySecretFrom) return `保存时将复制${draftCopySecretFrom === 'project' ? '当前项目' : '全局'}已保存密钥（留空即可）`
      return scopeSecret.hasApiKey ? `当前${scopeLabel}已保存（留空保留）` : 'API Key（只写不回显）'
    }
    apiKey.placeholder = defaultKeyPlaceholder()
    apiKey.autocomplete = 'new-password'

    const parseExclude = str => [...new Set(String(str || '').split(/[\n,;]+/).map(s => s.trim()).filter(Boolean))].slice(0, 50)
    const excludeInput = el('textarea'); excludeInput.rows = 2
    excludeInput.value = draft ? draft.excludePaths : (Array.isArray(layer.excludePaths) ? layer.excludePaths.join('\n') : '')
    excludeInput.placeholder = '每行或逗号分隔，如：config/internal/**\nsecrets/*'

    const reasoningSel = el('select')
    reasoningSel.add(new Option('自动', ''))
    reasoningSel.add(new Option('低', 'low'))
    reasoningSel.add(new Option('中', 'medium'))
    reasoningSel.add(new Option('高', 'high'))
    reasoningSel.value = draft ? (draft.reasoningEffort ?? '') : (layer.reasoningEffort || '')
    reasoningSel.title = '控制模型推理强度，选「自动」时不附带该参数'

    const line = (label, node, desc = '') => {
      const w = el('label'); w.className = 'field row'
      const left = el('span', label)
      if (desc) left.append(el('small', desc))
      w.append(left, node)
      return w
    }

    const maxCalls = el('input'); maxCalls.type = 'number'; maxCalls.min = '1'; maxCalls.max = '500'
    const maxCallsVal = draft ? draft.maxCallsPerDay : (layer.maxCallsPerDay !== undefined ? String(layer.maxCallsPerDay) : '')
    const effMaxCalls = inherited.maxCallsPerDay ?? 0
    maxCalls.value = maxCallsVal === '0' ? '' : maxCallsVal
    maxCalls.placeholder = `${fallbackPrefix('maxCallsPerDay')}：${effMaxCalls === 0 ? '不限次' : effMaxCalls}`
    let maxCallsResetToInherit = Boolean(draft?.maxCallsResetToInherit)
    const unlimitedChk = el('input'); unlimitedChk.type = 'checkbox'; unlimitedChk.className = 'switch'; unlimitedChk.dataset.role = 'unlimited-calls'
    unlimitedChk.checked = draft ? Boolean(draft.unlimitedCalls) : (layer.maxCallsPerDay === 0 || (layer.maxCallsPerDay === undefined && effMaxCalls === 0))
    unlimitedChk.addEventListener('change', () => { maxCallsResetToInherit = false; if (unlimitedChk.checked) maxCalls.value = ''; syncModelDirty() })
    maxCalls.addEventListener('input', () => { maxCallsResetToInherit = false; if (maxCalls.value.trim()) unlimitedChk.checked = false })
    const unlimitedWrap = el('label'); unlimitedWrap.className = 'inline'; unlimitedWrap.style.gap = '6px'
    unlimitedWrap.title = '默认不限制每日调用次数；关闭后按设定次数限额'
    unlimitedWrap.append(unlimitedChk, el('span', '不限次'))
    const maxCallsField = line('每日调用上限', maxCalls)
    maxCallsField.append(unlimitedWrap)

    const msToSecStr = v => v !== undefined && Number.isFinite(Number(v)) ? String(Math.max(1, Math.round(Number(v) / 1000))) : ''
    const secToMs = v => Math.round(Number(v) * 1000)
    const timeoutSec = el('input'); timeoutSec.type = 'number'; timeoutSec.min = '1'; timeoutSec.max = '3600'; timeoutSec.step = '1'
    timeoutSec.value = draft ? (draft.timeoutSec ?? '') : msToSecStr(layer.timeoutMs)
    timeoutSec.placeholder = `${fallbackPrefix('timeoutMs')}：${Math.round((inherited.timeoutMs ?? 900000) / 1000)} 秒`
    const maxOutputTokens = el('input'); maxOutputTokens.type = 'number'; maxOutputTokens.min = '64'; maxOutputTokens.max = '8192'
    maxOutputTokens.value = draft ? draft.maxOutputTokens : (layer.maxOutputTokens !== undefined ? String(layer.maxOutputTokens) : '')
    maxOutputTokens.placeholder = `${fallbackPrefix('maxOutputTokens')}：${inherited.maxOutputTokens ?? 2048}`
    const maxInputChars = el('input'); maxInputChars.type = 'number'; maxInputChars.min = '500'; maxInputChars.max = '128000'
    maxInputChars.value = draft ? (draft.maxInputChars ?? '') : (layer.maxInputChars !== undefined ? String(layer.maxInputChars) : '')
    maxInputChars.placeholder = `${fallbackPrefix('maxInputChars')}：${inherited.maxInputChars ?? 24000} 字`

    const envRow = line('环境变量', apiKeyEnv)
    const keyRow = line('API Key', apiKey, '密钥仅保存于本机配置；推荐改用环境变量')
    const hostAuthNote = el('small', '请求不附带本机密钥，仅适用于已提供授权的服务端。')
    const otherSecret = !scopeSecret.hasApiKey && !draftCopySecretFrom && cfg.hasApiKey && cfg.apiKeySource && !cfg.apiKeySource.startsWith('env:')
    const otherSecretNote = el('small', otherSecret
      ? `当前生效密钥来自${cfg.apiKeySource === 'global' ? '个人全局默认' : '当前项目'}，切换作用域后可查看或清除。`
      : '')
    otherSecretNote.hidden = !otherSecret
    const clearWrap = el('div'); clearWrap.className = 'actions row start'
    const clearKeyBtn = el('button', `清除${renderedScope === 'global' ? '全局' : '当前项目'}密钥`)
    clearKeyBtn.type = 'button'; clearKeyBtn.className = 'sm danger-btn'
    clearWrap.append(clearKeyBtn)
    clearWrap.hidden = !scopeSecret.hasApiKey

    const buildModelPatch = () => {
      const patch = { action: 'configure', scope: renderedScope }
      const inherit = []
      let changed = 0
      const setIfChanged = (key, rawVal, prevVal, convert = v => v, emptyMeansUnset = false) => {
        if (rawVal === '') {
          if (emptyMeansUnset ? (prevVal !== undefined && prevVal !== '') : prevVal !== undefined) {
            inherit.push(key); changed++
          }
          return
        }
        const nextVal = convert(rawVal)
        if (prevVal !== nextVal) { patch[key] = nextVal; changed++ }
      }
      setIfChanged('enabled', enabled.value, layer.enabled, v => v === 'true')
      setIfChanged('provider', provider.value, layer.provider)
      setIfChanged('authMode', authMode.value, layer.authMode)
      setIfChanged('baseUrl', baseUrl.value.trim(), layer.baseUrl, v => v, true)
      setIfChanged('model', model.value.trim(), layer.model, v => v, true)
      if (!envRow.hidden) setIfChanged('apiKeyEnv', apiKeyEnv.value.trim(), layer.apiKeyEnv, v => v, true)
      const nextExclude = parseExclude(excludeInput.value)
      const prevExclude = Array.isArray(layer.excludePaths) ? layer.excludePaths : undefined
      if (JSON.stringify(nextExclude) !== JSON.stringify(prevExclude || [])) {
        if (nextExclude.length) { patch.excludePaths = nextExclude; changed++ }
        else if (prevExclude !== undefined) { inherit.push('excludePaths'); changed++ }
      }
      let maxCallsRaw
      if (unlimitedChk.checked) {
        maxCallsRaw = (maxCallsResetToInherit || (layer.maxCallsPerDay === undefined && effMaxCalls === 0)) ? '' : '0'
      } else {
        maxCallsRaw = maxCalls.value.trim()
      }
      setIfChanged('maxCallsPerDay', maxCallsRaw, layer.maxCallsPerDay, Number)
      setIfChanged('timeoutMs', timeoutSec.value.trim(), layer.timeoutMs, secToMs)
      setIfChanged('maxOutputTokens', maxOutputTokens.value.trim(), layer.maxOutputTokens, Number)
      setIfChanged('maxInputChars', maxInputChars.value.trim(), layer.maxInputChars, Number)
      setIfChanged('reasoningEffort', reasoningSel.value, layer.reasoningEffort)
      if (!keyRow.hidden && apiKey.value.trim()) { patch.apiKey = apiKey.value.trim(); changed++ }
      else if (!keyRow.hidden && draftCopySecretFrom) { patch.copySecretFrom = draftCopySecretFrom; changed++ }
      if (inherit.length) patch.inherit = inherit
      return { patch, changed }
    }

    clearKeyBtn.onclick = async () => {
      const ok = await confirmAction({
        title: `清除${scopeLabel}的 API Key？`,
        body: `将从本机移除「${scopeLabel}」保存的分析模型密钥。`,
        confirmLabel: '确认清除', danger: true,
      })
      if (!ok) return
      if (buildModelPatch().changed > 0 && !await discard('当前作用域的模型草稿')) return
      perform(async () => {
        const nextCfg = await call('gate_model', { action: 'configure', scope: renderedScope, clearApiKey: true })
        gateModelDrafts[renderedScope] = null
        lastModelTestResult = null
        applyModelResult(nextCfg)
        notify(`已清除${scopeLabel}保存的密钥`, 'ok')
      })
    }

    const health = cfg.health || {}
    const healthRow = el('div'); healthRow.className = 'health-strip'
    const schemaRate = health.totalCalls ? Math.round((health.validSchemaCalls || 0) * 100 / health.totalCalls) + '%' : '暂无样本'
    const metricsWrap = el('div'); metricsWrap.className = 'inline'
    metricsWrap.append(
      pill('校验通过率 ' + schemaRate),
      pill('均值 ' + formatDuration(health.avgLatencyMs || 0)),
    )
    if (health.circuitOpen) metricsWrap.append(pill('试探恢复中', 'warn'))
    healthRow.append(metricsWrap)
    if (health.circuitOpen) {
      const resetH = el('button', '重置熔断'); resetH.type = 'button'; resetH.className = 'sm'
      resetH.onclick = () => perform(async () => {
        if (typeof snapshotGateModelDraft === 'function') snapshotGateModelDraft()
        const nextCfg = await call('gate_model', { action: 'reset_health' })
        applyModelResult(nextCfg)
        notify('已重置模型熔断状态', 'ok')
      })
      healthRow.append(resetH)
    }

    const captureDraft = () => ({
      enabled: enabled.value,
      provider: provider.value,
      authMode: authMode.value,
      baseUrl: baseUrl.value,
      model: model.value,
      apiKeyEnv: apiKeyEnv.value,
      apiKey: apiKey.value,
      excludePaths: excludeInput.value,
      maxCallsPerDay: maxCalls.value,
      unlimitedCalls: unlimitedChk.checked,
      maxCallsResetToInherit,
      timeoutSec: timeoutSec.value,
      maxOutputTokens: maxOutputTokens.value,
      maxInputChars: maxInputChars.value,
      reasoningEffort: reasoningSel.value,
      copySecretFrom: draftCopySecretFrom,
    })
    if (!isGlobal) {
      snapshotGateModelDraft = () => {
        if (box.dataset.renderSeq !== mySeq || !box.isConnected) return
        gateModelDrafts[renderedScope] = buildModelPatch().changed > 0 ? captureDraft() : null
      }
    }

    let syncModelDirty = () => {}
    const syncAuth = () => {
      const m = authMode.value || inherited.authMode || 'api-key'
      if (m !== 'api-key' && draftCopySecretFrom) {
        draftCopySecretFrom = null
        apiKey.placeholder = defaultKeyPlaceholder()
      }
      keyRow.hidden = m !== 'api-key'
      clearWrap.hidden = m !== 'api-key' || !scopeSecret.hasApiKey
      otherSecretNote.hidden = m !== 'api-key' || !otherSecret || Boolean(draftCopySecretFrom)
      envRow.hidden = m !== 'env'
      hostAuthNote.hidden = m !== 'authorized-host'
      syncModelDirty()
    }
    const syncProvider = () => {
      const effectiveProvider = provider.value || inherited.provider || 'openai-compatible'
      baseUrl.placeholder = inherited.baseUrl && layer.baseUrl === undefined ? `${fallbackPrefix('baseUrl')}：${inherited.baseUrl}` : (providerHints[effectiveProvider] || 'https://...')
      syncModelDirty()
    }
    authMode.onchange = syncAuth
    provider.onchange = syncProvider
    apiKey.addEventListener('input', () => {
      if (draftCopySecretFrom && apiKey.value.trim()) {
        draftCopySecretFrom = null
        apiKey.placeholder = defaultKeyPlaceholder()
      }
    })
    syncAuth(); syncProvider()

    const adv = el('details')
    adv.append(el('summary', '高级参数（配额 / 超时 / Token / 上下文）'),
      maxCallsField, line('单次超时（秒，默认 900）', timeoutSec),
      line('最大输出 Token', maxOutputTokens), line('单次上下文上限（字符，500–128000）', maxInputChars))
    const keySourceText = !cfg.apiKeySource ? ''
      : cfg.apiKeySource === 'global' ? '个人全局默认'
      : cfg.apiKeySource === 'project' ? '当前项目'
      : cfg.apiKeySource.startsWith('env:') ? '环境变量 ' + cfg.apiKeySource.slice(4)
      : cfg.apiKeySource

    const usageStat = stat('当前生效 / 今日调用', `${cfg.enabled ? '已启用' : '未启用'} · ${usageLabel(cfg)}`)
    const helperRow = el('div'); helperRow.className = 'model-helper-row'
    const helperLeft = el('small', gateModelDrafts[otherScope] ? `「${otherScopeLabel}」尚有未保存草稿，切回后可继续保存或放弃` : '')
    helperLeft.className = 'dirty-note'
    helperLeft.hidden = !gateModelDrafts[otherScope]
    const helperBtns = el('div'); helperBtns.className = 'inline'
    let resetScopeBtn = null
    if (renderedScope === 'project' && Object.keys(layer).length > 0) {
      resetScopeBtn = el('button', '恢复跟随全局'); resetScopeBtn.type = 'button'; resetScopeBtn.className = 'sm'
      resetScopeBtn.onclick = () => {
        enabled.value = ''
        provider.value = ''
        authMode.value = ''
        baseUrl.value = ''
        model.value = ''
        apiKeyEnv.value = ''
        apiKey.value = ''
        excludeInput.value = ''
        maxCalls.value = ''
        maxCallsResetToInherit = true
        unlimitedChk.checked = (inherited.maxCallsPerDay ?? 0) === 0
        timeoutSec.value = ''
        maxOutputTokens.value = ''
        maxInputChars.value = ''
        reasoningSel.value = ''
        draftCopySecretFrom = null
        apiKey.placeholder = defaultKeyPlaceholder()
        syncAuth(); syncProvider()
        notify('已恢复为全局默认，点击保存后生效')
      }
    }
    helperRow.append(helperLeft, helperBtns)
    helperRow.hidden = helperLeft.hidden && !helperBtns.childElementCount

    const modeTip = el('p', '启用后默认发送强制脱敏后的报错尾部、代码差异与失败测试片段。自动触发跟随门禁模式（智能：失败与高危盲区；标准：仅手动；严格：全部自动）。')
    modeTip.className = 'section-sub'

    const nodes = [
      usageStat,
      stat('生效凭据', cfg.hasApiKey ? (cfg.apiKeyPreview || '已配置') + (keySourceText ? `（${keySourceText}）` : '') : '未配置'),
      helperRow, modeTip,
      line('启用分析模型', enabled), line('接口类型', provider), line('认证方式', authMode),
      line('Base URL', baseUrl), line('模型', model), keyRow, clearWrap, otherSecretNote, envRow, hostAuthNote,
      line('推理强度', reasoningSel),
      line('排除敏感路径', excludeInput, '内置已屏蔽 .env*、*secret*、*.key、*.pem 等敏感文件，且强制脱敏'),
      healthRow, adv,
    ]
    if (!isGlobal) {
      const subRow = el('div'); subRow.className = 'section-sub-row'
      const subText = el('p', '当前项目默认继承全局设置。'); subText.className = 'section-sub'
      const jumpBtn = el('button', '全局默认'); jumpBtn.type = 'button'; jumpBtn.className = 'settings-jump'
      jumpBtn.onclick = () => openGlobalSettingsView('model')
      subRow.append(subText, jumpBtn)
      nodes.unshift(subRow)
    }
    box.append(...nodes)

    const actions = el('div'); actions.className = 'panel-footer mt-md'
    const actionLeft = el('div'); actionLeft.className = 'inline'
    const actionRight = el('div'); actionRight.className = 'panel-foot-actions'
    const saveBtn = el('button', `保存到${scopeLabel}`); saveBtn.type = 'button'; saveBtn.className = 'primary'
    saveBtn.onclick = () => {
      for (const input of [maxCalls, timeoutSec, maxOutputTokens, maxInputChars]) {
        if (!input.validity.valid) { adv.open = true; input.reportValidity(); return }
      }
      return saveModel()
    }
    const saveModel = () => perform(async () => {
      const { patch, changed } = buildModelPatch()
      if (!changed) return notify('当前作用域的模型配置没有变化', 'ok')
      const nextCfg = await call('gate_model', patch)
      gateModelDrafts[renderedScope] = null
      lastModelTestResult = null
      applyModelResult(nextCfg)
      notify(`已保存「${scopeLabel}」分析模型配置`, 'ok')
    })

    const buildTestDraft = () => {
      const draftArgs = { scope: renderedScope }
      const inherit = []
      const addStr = (key, val) => {
        if (val !== '') draftArgs[key] = val
        else if (layer[key] !== undefined && layer[key] !== '') inherit.push(key)
      }
      addStr('provider', provider.value)
      addStr('authMode', authMode.value)
      addStr('baseUrl', baseUrl.value.trim())
      addStr('model', model.value.trim())
      if (!envRow.hidden) addStr('apiKeyEnv', apiKeyEnv.value.trim())
      if (timeoutSec.value.trim() !== '') draftArgs.timeoutMs = secToMs(timeoutSec.value.trim())
      else if (layer.timeoutMs !== undefined) inherit.push('timeoutMs')
      if (maxOutputTokens.value.trim() !== '') draftArgs.maxOutputTokens = Number(maxOutputTokens.value.trim())
      if (maxInputChars.value.trim() !== '') draftArgs.maxInputChars = Number(maxInputChars.value.trim())
      if (reasoningSel.value) draftArgs.reasoningEffort = reasoningSel.value
      if (!keyRow.hidden && apiKey.value.trim()) draftArgs.apiKey = apiKey.value.trim()
      else if (!keyRow.hidden && draftCopySecretFrom) draftArgs.copySecretFrom = draftCopySecretFrom
      if (inherit.length) draftArgs.inherit = inherit
      return draftArgs
    }

    const testResultBox = el('div'); testResultBox.id = 'modelTestResult'
    const renderTestResultBox = () => {
      if (!lastModelTestResult || lastModelTestResult.scope !== renderedScope) {
        testResultBox.hidden = true
        testResultBox.textContent = ''
        return
      }
      testResultBox.hidden = false
      testResultBox.className = 'banner ' + (lastModelTestResult.ok ? 'banner-ok' : 'banner-danger')
      testResultBox.textContent = lastModelTestResult.text
    }

    const testHint = el('small'); testHint.className = 'muted'
    const testBtn = el('button', '测试连接'); testBtn.type = 'button'
    const discardModel = el('button', '放弃修改'); discardModel.type = 'button'; discardModel.hidden = true

    const applyTestState = () => {
      const effectiveVal = (key, formVal, fallbackDefault) => (formVal !== '' ? formVal : (inherited[key] !== undefined ? inherited[key] : fallbackDefault))
      const liveAuthMode = effectiveVal('authMode', authMode.value, 'api-key')
      const liveBaseUrl = effectiveVal('baseUrl', baseUrl.value.trim(), '')
      const liveModel = effectiveVal('model', model.value.trim(), '')
      const liveApiKeyEnv = effectiveVal('apiKeyEnv', apiKeyEnv.value.trim(), '')
      const typedKey = !keyRow.hidden ? apiKey.value.trim() : ''
      const sameSavedBaseUrl = liveBaseUrl === (layer.baseUrl || inherited.baseUrl || '')
      const inheritedKeyAvailable = renderedScope === 'project' && cfg.secrets?.global?.hasApiKey && sameSavedBaseUrl
      const copiedKeyAvailable = !keyRow.hidden && draftCopySecretFrom && cfg.secrets?.[draftCopySecretFrom]?.hasApiKey
      const storedKeyAvailable = (scopeSecret.hasApiKey && sameSavedBaseUrl) || inheritedKeyAvailable || copiedKeyAvailable
      const liveHasCred = liveAuthMode === 'authorized-host' ? true : liveAuthMode === 'env' ? Boolean(liveApiKeyEnv) : Boolean(typedKey || storedKeyAvailable)
      const currentChanged = buildModelPatch().changed > 0
      const hasQuota = (cfg.maxCallsPerDay || 0) === 0 || cfg.remainingCallsToday > 0
      const canTestLive = Boolean(liveBaseUrl && liveModel && liveHasCred && hasQuota)
      testBtn.disabled = !canTestLive
      const reason = !hasQuota
        ? '今日模型请求次数已用完（可调大每日上限并保存）'
        : !liveBaseUrl || !liveModel
          ? '请填写 Base URL 与模型后即可测试连接'
          : !liveHasCred
            ? '请填写 API Key 或环境变量后即可测试连接'
            : currentChanged ? '将使用当前填写参数测试连接（不会自动保存）' : ''
      testBtn.title = reason || '测试当前连接（无需先启用）'
      testHint.textContent = reason
      testHint.hidden = !reason
    }

    testBtn.onclick = async () => {
      if (timeoutSec.value && !timeoutSec.validity.valid) { adv.open = true; timeoutSec.reportValidity(); return }
      await perform(async () => {
        const currentChanged = buildModelPatch().changed > 0
        const res = await call('gate_model', { action: 'test_connection', ...buildTestDraft() })
        const msg = res.ok
          ? `模型连接成功 · ${res.model || ''} · ${formatDuration(res.latencyMs ?? 0)}`
          : '连接失败：' + (res.error || '未知错误')
        lastModelTestResult = { ok: !!res.ok, scope: renderedScope, text: msg }
        const freshCfg = await call('gate_model', { action: 'get' })
        if (current) current.gateModel = freshCfg
        if (!currentChanged && !gateModelDrafts[otherScope]) {
          renderGateModel(freshCfg, opts)
        } else {
          cfg.callsToday = freshCfg.callsToday
          cfg.remainingCallsToday = freshCfg.remainingCallsToday
          cfg.maxCallsPerDay = freshCfg.maxCallsPerDay
          cfg.enabled = freshCfg.enabled
          sum.textContent = freshCfg.enabled
            ? `分析模型 · 已启用（${quotaText(freshCfg)}）`
            : '分析模型 · 未启用'
          usageStat.lastChild.textContent = `${freshCfg.enabled ? '已启用' : '未启用'} · ${usageLabel(freshCfg)}`
          renderTestResultBox()
        }
        notify(msg, res.ok ? 'ok' : true)
      })
      if (testBtn.isConnected) applyTestState()
    }

    discardModel.onclick = () => {
      gateModelDrafts[renderedScope] = null
      lastModelTestResult = null
      renderGateModel(current.gateModel, opts)
    }
    const controls = [...box.querySelectorAll('input,select,textarea')]
    syncModelDirty = () => {
      if (box.dataset.renderSeq !== mySeq || !box.isConnected) return
      const currentChanged = buildModelPatch().changed > 0
      gateModelDrafts[renderedScope] = currentChanged ? captureDraft() : null
      modelDirty = !opts.isGlobal && (currentChanged || Boolean(gateModelDrafts[otherScope]))
      discardModel.hidden = !currentChanged
      applyTestState()
      updateTabIndicators()
    }
    syncModelDirty()
    renderTestResultBox()
    for (const control of controls) {
      control.addEventListener('input', syncModelDirty)
      control.addEventListener('change', syncModelDirty)
    }
    actionLeft.append(testBtn, discardModel)
    if (resetScopeBtn) actionLeft.append(resetScopeBtn)
    actionRight.append(saveBtn)
    actions.append(actionLeft, actionRight)
    box.append(actions, testHint, testResultBox)
  }
