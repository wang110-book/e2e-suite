  const scopes = { defaults:'内置默认', global:'个人全局', shared:'项目共享', project:'当前项目' }
  const gateModeNames = { smart:'智能模式', standard:'标准模式', strict:'严格模式' }
  const gateModeShort = { smart:'智能', standard:'标准', strict:'严格' }
  const gateModeDescs = {
    smart:'日常编辑精准选测提速；交付/提交校验 6 条安全红线后跑闭环（有风险自动升档全量）；启用分析模型时自动诊断失败与高危盲区。',
    standard:'日常编辑跑完整受影响测试（不截断）；交付/提交固定跑全量；分析模型仅在手动点击排查/复核时调用。',
    strict:'每次收工与交付强制全量；假绿、删断言、覆盖下降与移除公开导出接口一律硬拦截；启用分析模型时自动深度审查。',
  }
  const profiles = { smart:'智能', standard:'标准', strict:'严格', light:'轻量', balanced:'均衡' }
  const modes = { smart:'智能', standard:'标准', strict:'严格' }
  const modeShortNames = { smart:'智能', standard:'标准', strict:'严格' }
  const decisions = { pass:'放行', block:'已拦截', unevaluated:'无法评估' }
  const results = { passed:'测试通过', failed:'有用例失败', flaky:'复验恢复', unknown:'结果未知', 'not-run':'未运行' }
  const triggers = { manual:'手动', stop:'收工', ci:'CI', prepare:'基线', 'auto-baseline':'自动基线', background:'后台', task:'任务' }
  const verdicts = { confirmed:'确认真实问题', 'false-block':'误拦', missed:'漏测', 'false-green':'假绿' }
  function verdictLabel(code, run) {
    if (code === 'confirmed') {
      if (run?.decision === 'block') return '确认真实问题'
      if (run?.decision === 'pass' && run?.testResult === 'passed') return '确认结果正常'
      if (run?.decision === 'pass') return '确认基线/已知失败放行'
      return '确认属实（未完成验证）'
    }
    return verdicts[code] || code
  }
  function verdictShortLabel(code, run) {
    if (code === 'confirmed') {
      if (run?.decision === 'block') return '确认拦截'
      if (run?.decision === 'pass' && run?.testResult === 'passed') return '结果正常'
      if (run?.decision === 'pass') return '确认放行'
      return '确认属实'
    }
    return verdicts[code] || code
  }
  const fields = {
    gateMode:['运行模式', { smart:'智能模式', standard:'标准模式', strict:'严格模式' }, '统一控制选测策略、拦截强度与分析模型自动触发；收工自动检查常开。'],
    foregroundBudgetMs:['等待上限', { 600:'10 分钟', 1200:'20 分钟', 3600:'60 分钟', unlimited:'不限时' }, '单次前台测试最长等待时间；默认 20 分钟。'],
    autoBaseline:['自动维护基线', { true:'开启', false:'关闭' }, '无基线时自动在后台按当前提交记录基线，不影响未提交改动。'],
    namespaceWarnings:['测试命名提醒', { true:'开启', false:'关闭' }, '新增测试文件位置或命名不规范时给出提醒。'],
  }

  function operationId() {
    return crypto.getRandomValues(new Uint32Array(4)).join('-')
  }
  function el(tag, text) {
    const node = document.createElement(tag)
    if (text !== undefined) node.textContent = text
    return node
  }
  function pill(text, tone = '') {
    const node = el('span', text)
    node.className = 'pill' + (tone ? ' pill-' + tone : '')
    return node
  }
  function icon(d) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg')
    svg.setAttribute('viewBox','0 0 24 24')
    svg.setAttribute('aria-hidden','true')
    const path = document.createElementNS(svg.namespaceURI,'path')
    path.setAttribute('d', d)
    svg.append(path)
    return svg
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
  const UI_ICONS = {
    arrowRight: () => svgIcon(['M5 12h14', 'm13 6 6 6-6 6']),
    check: () => svgIcon(['m5 12 5 5L20 7']),
    xCircle: () => svgIcon(['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'm9 9 6 6', 'm15 9-6 6']),
    shield: () => svgIcon(['M12 3 5 6v6c0 5 3.5 8 7 9 3.5-1 7-4 7-9V6l-7-3Z', 'm9.5 12 1.8 1.8 3.7-3.8']),
    info: () => svgIcon(['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M12 16v-4', 'M12 8h.01']),
    alert: () => svgIcon(['M12 3 2.5 20h19L12 3Z', 'M12 9v4', 'M12 17h.01']),
    clock: () => svgIcon(['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M12 6v6l4 2']),
    box: () => svgIcon(['M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z', 'm4 7.5 8 4.5 8-4.5', 'M12 12v9']),
    refresh: () => svgIcon(['M20 11a8 8 0 1 0 2 5.3', 'M20 4v7h-7']),
    play: () => svgIcon(['m7 4 12 8-12 8Z']),
    search: () => svgIcon(['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z', 'm21 21-4.3-4.3']),
    folder: () => svgIcon(['M3 5h6l3 3h9v12H3Z', 'M3 11h18']),
    fileCode: () => svgIcon(['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z', 'M14 2v6h6', 'm10 13-2 2 2 2', 'm14 13 2 2-2 2']),
  }
  function formatDuration(ms) {
    if (!Number.isFinite(ms)) return '未知'
    if (ms < 1000) return ms <= 0 ? '0 秒' : ms < 10 ? '< 0.01 秒' : (ms / 1000).toFixed(2) + ' 秒'
    if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + ' 秒'
    const totalSec = Math.round(ms / 1000)
    const min = Math.floor(totalSec / 60)
    const sec = totalSec % 60
    return sec ? min + ' 分 ' + sec + ' 秒' : min + ' 分'
  }
  function relativeTime(at) {
    if (!at) return ''
    const ts = new Date(at).getTime()
    if (!Number.isFinite(ts)) return ''
    const diff = Date.now() - ts
    if (diff < 0 || diff < 45000) return '刚刚'
    if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前'
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前'
    const d = new Date(ts), now = new Date()
    const hhmm = String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0')
    const yday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
    if (d.getFullYear() === yday.getFullYear() && d.getMonth() === yday.getMonth() && d.getDate() === yday.getDate()) return '昨天 ' + hhmm
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hhmm
  }
  function syncTabScroll() {
    const nav = document.querySelector('nav[role=tablist]')
    const wrap = nav?.parentElement
    if (!nav || !wrap) return
    wrap.classList.toggle('can-scroll-left', nav.scrollLeft > 2)
    wrap.classList.toggle('can-scroll-right', nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 2)
  }
  function tab(name, focusTab = false) {
    selectedTab = name
    if (name === 'assetsTab') setTimeout(() => { tcCache = []; renderTestCasesPanel() }, 0)
    for (const button of document.querySelectorAll('[data-tab]')) {
      const active = button.dataset.tab === name
      button.setAttribute('aria-selected', String(active))
      button.setAttribute('aria-controls', button.dataset.tab)
      button.tabIndex = active ? 0 : -1
      $(button.dataset.tab).hidden = !active
      if (active) {
        if (focusTab || !busy) button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        if (focusTab) button.focus()
      }
    }
    syncTabScroll()
  }
  function scheduleToastDismiss() {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null }
    if (toastPaused) return
    const bar = $('statusBar')
    if ($('message').textContent && bar.classList.contains('ok')) {
      toastTimer = setTimeout(() => {
        if (!toastPaused && bar.classList.contains('ok')) notify('')
      }, 4500)
    }
  }
  function notify(text, kind = false, owner = null) {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null }
    const bar = $('statusBar'), msg = $('message')
    const isErr = kind === true || kind === 'error'
    statusOwner = text && kind === 'loading' ? owner : null
    msg.textContent = text || ''
    msg.setAttribute('role', isErr ? 'alert' : 'status')
    msg.setAttribute('aria-live', isErr ? 'assertive' : 'polite')
    bar.classList.toggle('error', isErr)
    bar.classList.toggle('ok', kind === 'ok')
    bar.classList.toggle('loading', kind === 'loading')
    $('dismissMsg').hidden = !text || kind === 'loading' || busy
    if (text && kind === 'ok') scheduleToastDismiss()
  }
  function when(at) { return at ? new Date(at).toLocaleString('zh-CN',{hour12:false}) : '' }
  function valueText(key, value) {
    if (value === undefined) return '跟随默认/上级'
    if (key === 'foregroundBudgetMs') return value === 2147483647 ? '不限时' : (value === 3600000 ? '60 分钟' : (value % 60000 === 0 ? (value/60000)+' 分钟' : (value/1000)+' 秒'))
    return fields[key]?.[1]?.[value] ?? (value ? '开启' : '关闭')
  }
  function stat(title, text) {
    const line = el('div')
    line.className = 'row stat'
    line.append(el('span', title), el('span', text))
    return line
  }
  function fileLink(relPath, label) {
    const b = el('button', label || relPath)
    b.type = 'button'
    b.className = 'file-link'
    b.title = (hostLabel(current?.host) === 'Antigravity' ? '点击在侧栏打开或复制：' : '点击复制路径：') + relPath
    b.onclick = () => openWorkspaceFile(relPath)
    return b
  }
  const reasons = {
    'baseline-required':'请先在改动前建立 Node 保护基线', 'no-current-delta':'没有待交付改动',
    'docs-only':'只有文档变化，没有可验收的代码改动',
    'missing-revision':'无法确认 Git 提交', 'historical-evidence':'有历史失败或跳过，需完整任务验收',
    'feedback-only':'关联测试已通过，仍需完整验证', 'ci-failures':'持续集成测试失败',
    'public-api-removed':'公开导出接口被移除（严格模式拦截）',
    'new-test-required':'缺少直接覆盖本轮实现的独立测试', 'new-test-unverified':'未确认新增用例全部通过',
    'frozen-test':'受保护测试发生变化', 'missing-call-evidence':'未取得新增测试的实际调用证据',
    'complex-scope':'改动范围需要完整任务验收', 'sensitive-change':'敏感或未知改动，需要完整任务验收',
    'unknown-dependency':'依赖关系不明确', 'shared-dependency':'涉及共享依赖',
    'ambiguous-method':'无法唯一识别方法', 'ambiguous-new-test':'新增用例名称重复',
    'inventory-unavailable':'无法核对项目文件', 'shared-config':'配置发生变化', 'shared-code':'公共代码变化',
    'baseline-unknown':'缺少修改前证据', 'prepared-failures':'已记录修改前失败', 'coverage-reduced':'受保护用例减少', 'assertion-review':'旧测试断言有变化，待复核',
    'runner-changed':'测试入口已变化', 'clean-revision-required':'需要干净的 Git 提交', 'already-prepared':'已有基线', 'auto-baseline-started':'已启动后台自动基线',
    'unrelated-baseline':'无法确认基线所属分支', 'incomplete-case-evidence':'用例标识不完整或重复',
    'ambiguous-test-identity':'无法唯一识别用例', 'retry-pending':'待复验',
    'unsupported-protection':'不支持采集基线', 'workspace-changed':'采集期间项目有改动',
    'run-in-progress':'后台测试运行中', 'background-handoff':'已转入会话后台运行卡', 'deferred-full-run':'日常编辑暂缓全量', 'unrecognized-test-stack':'发现测试文件但未识别入口',
    'green':'通过', 'subset-green':'选中用例通过', 'verified-unchanged':'工作区未变化，复用上次验证', 'baseline-created':'首次登记失败',
    'known-failures':'已有失败', 'no-test-stack':'未检测到测试入口',
    'test-timeout':'等待测试超时（预算不够或测试较慢）', 'missing-test-summary':'测试跑完但没有可识别的结果汇总',
    'task-entry-changed':'测试入口发生变化', 'test-scan-unavailable':'测试安全检查暂时无法执行',
    'ambiguous-task':'同时有多个未完成的任务，需要指定一个', 'boundary-review':'代码改动涉及还没测到的边界',
    'build-failed':'项目构建失败', 'build-failed-first':'项目首次构建失败', 'runner-error':'测试运行器异常退出',
    'test-spawn-error':'测试命令启动失败', 'test-tool-missing':'测试工具未安装或找不到',
    'test-output-overflow':'测试输出内容超出大小上限', 'build-timeout':'项目构建超时',
    'strict-failures':'严格模式下检查到测试失败',
    'tests-not-discovered':'部分测试文件没有被运行器识别执行', 'no-tests-executed':'没有实际执行任何测试用例',
    'new-failures':'基线之外出现了新的测试失败', 'regression-after-green':'原本全绿的功能出现了回归'
  }
  function outcome(r) {
    if (r.decision === 'pass' && r.testResult === 'passed') return '测试通过'
    if (r.decision === 'unevaluated' && r.scope === 'none' && (r.testResult === 'unknown' || r.testResult === 'not-run')) return '无法评估 · 未执行测试'
    return [decisions[r.decision], results[r.testResult]].filter(Boolean).join(' · ') || '等待结果'
  }
  function quotaText(gm) {
    if (!gm) return ''
    return gm.maxCallsPerDay === 0 || gm.remainingCallsToday >= 999999 ? '不限次数' : `今日剩 ${gm.remainingCallsToday} 次`
  }
  function usageLabel(gm) {
    if (!gm) return ''
    return gm.maxCallsPerDay === 0 ? `${gm.callsToday || 0} 次（不限次数）` : `${gm.callsToday || 0}/${gm.maxCallsPerDay}`
  }
  function runTone(r) {
    if (!r) return ''
    if (r.decision === 'block' || r.testResult === 'failed') return 'danger'
    if (r.decision === 'pass' && r.testResult === 'passed') return 'ok'
    if (r.pending || r.testResult === 'flaky' || r.decision === 'unevaluated') return 'warn'
    return ''
  }
  function info(r) {
    return [when(r.at), r.trigger === 'stop' ? '自动收工检查' : triggers[r.trigger] || '', r.runner,
      { full:'全部测试', subset:'部分测试', none:'未执行' }[r.scope],
      r.reason === 'green' ? '' : reasons[r.reason] || r.reason,
      r.module === '.' ? '' : r.module].filter(Boolean).join(' · ')
  }

  function reviewFilter(decision) {
    appliedReason = null
    $('filter').value = decision
    $('sessionOnly').checked = false
    $('day').value = $('module').value = ''
    tab('history')
    loadRecords(0)
  }

  async function inspectRun(id) {
    // 点击总览最近运行或柱子：切到运行记录页、定位该记录行、展开详情子层并高亮闪烁两次。
    $('filter').value = ''; $('day').value = ''; $('module').value = ''; $('sessionOnly').checked = false
    appliedFilters = {}; appliedReason = null
    renderFilterChips()
    tab('history')
    // 拉取详情并确保目标记录可见：若不在第一页，先直接构造该记录条目并高亮展示
    const run = await bound('run_detail', { id })
    const inList = current.runs.items.find(x => x.id === id)
    const page = inList ? current.runs : { items: [run, ...current.runs.items.slice(0, HISTORY_PAGE_SIZE - 1)], next: current.runs.next }
    historyOffset = 0
    historyOffsetStack = []
    renderHistoryPage(page)
    syncHistoryPager()
    openRunDetail(id).then(() => {
      const row = [...$('records').querySelectorAll('.record')].find(b => b.dataset.runId === id)
      if (row) {
        row.scrollIntoView({ block: 'center', behavior: 'smooth' })
        row.classList.remove('flash-highlight')
        void row.offsetWidth
        row.classList.add('flash-highlight')
        setTimeout(() => row.classList.remove('flash-highlight'), 1700)
      }
      notify('已定位到所选运行记录', 'ok')
    })
  }
