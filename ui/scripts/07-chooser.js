  function hostLabel(host) {
    const name = [host?.host, clientName].join(' ')
    if (/antigravity/i.test(name)) return 'Antigravity'
    if (/zcode/i.test(name)) return 'ZCode'
    if (/chatgpt|openai/i.test(name)) return 'ChatGPT'
    if (/codex/i.test(name)) return 'Codex'
    if (/claude/i.test(name)) return 'Claude Code'
    return clientName || '本地工作区'
  }
  function directory(p) {
    const row = el('div'), button = el('button'), name = el('span')
    row.className = 'directory'
    if (previousProject && p.binding === previousProject.binding) row.classList.add('dir-active')
    button.type = 'button'
    button.className = 'plain'
    const folder = icon('M3 5h6l3 3h9v12H3ZM3 11h18')
    folder.classList.add('folder')
    const titleLine = el('div')
    titleLine.className = 'dir-title'
    titleLine.append(el('strong', p.name))
    const badges = el('span')
    badges.className = 'dir-badges'
    if (previousProject && p.binding === previousProject.binding) badges.append(pill('当前', 'accent'))
    else if (p.workspaceBound === true) badges.append(pill('工作区'))
    if (badges.children.length) titleLine.append(badges)
    name.append(titleLine, el('small', p.root))
    button.append(folder, name, icon('m9 6 6 6-6 6'))
    button.onclick = () => p.choice ? pick(p.choice) : browsing ? browse(p) : openProject(p)
    row.append(button)
    return row
  }
  function renderBreadcrumbs() {
    const nav = $('breadcrumbs')
    nav.replaceChildren()
    if (!browsing || !trail.length) { nav.hidden = true; return }
    nav.hidden = false
    const home = el('button', '工作区')
    home.type = 'button'
    home.onclick = () => {
      if (listing.projects.length > 1) { trail = []; showChooser(listing) }
      else resetChooser(listing)
    }
    nav.append(home)
    trail.forEach((item, idx) => {
      nav.append(el('span', '/'))
      const b = el('button', item.name)
      b.type = 'button'
      if (idx === trail.length - 1) {
        b.setAttribute('aria-current', 'location')
        b.disabled = true
      } else {
        b.onclick = () => jumpToTrail(idx)
      }
      nav.append(b)
    })
  }
  function renderList() {
    const query = $('search').value.trim().toLowerCase()
    const box = $('projects')
    box.replaceChildren()
    let totalShown = 0
    function group(title, items) {
      const shown = items.filter(p => (p.name + ' ' + p.root).toLowerCase().includes(query))
      if (!shown.length) return
      totalShown += shown.length
      box.append(el('h2', title + ' · ' + shown.length), ...shown.map(directory))
    }
    if (folderPage) group('子目录', folderPage.folders)
    else {
      group(listing.canPick ? '本次连接' : '工作区', listing.projects)
      if (!browsing) {
        group('已添加', [...added.values()])
        group('Antigravity 最近项目', listing.recent || [])
        group('发现的项目', listing.candidates || [])
      }
    }
    $('searchMeta').hidden = !query
    if (query) $('searchMeta').textContent = '匹配 ' + totalShown + ' 个目录'
    if (!box.childElementCount && (query || browsing)) {
      const empty = el('div')
      empty.className = 'state-card mt-sm'
      const ic = el('div'); ic.className = 'state-icon is-info'
      ic.append(query ? UI_ICONS.search() : UI_ICONS.folder())
      empty.append(ic, el('h2', query ? '没有匹配的目录' : '暂无可继续浏览的子目录'),
        el('p', query ? '换个关键词试试，或清除搜索条件查看完整目录。' : '当前目录下未发现子文件夹。'))
      box.append(empty)
    }
  }
  function hideConnectingShell() {
    const shell = $('connectingShell')
    if (shell) shell.hidden = true
  }
  function showChooser(page, folders = null) {
    stopPolling()
    listing = page
    folderPage = folders
    const host = hostLabel(page.host)
    $('hostName').textContent = host
    hideConnectingShell()
    $('console').hidden = true
    $('chooser').hidden = false
    const hasProjects = !!(page.projects.length || added.size || page.recent?.length || page.candidates?.length)
    $('openGlobalSettings').disabled = !hasProjects
    $('openGlobalSettings').title = hasProjects ? '配置所有项目共用的默认规则和分析模型' : '请先添加或选择一个项目后再配置全局默认'
    $('chooseTitle').textContent = browsing || !hasProjects ? '添加项目' : '选择项目'
    $('guide').textContent = folders ? folders.parent.root : browsing ? '选择要浏览的工作区。' :
      hasProjects ? '选择本地项目目录' :
      page.canPick ? '点击「添加项目」，在系统窗口中选择项目文件夹。' : '先在客户端打开项目文件夹，再刷新列表。'
    $('back').hidden = !browsing
    $('back').textContent = trail.length > 1 || (trail.length && page.projects.length > 1) ? '返回上一级' : '返回项目列表'
    $('useFolder').hidden = !folders
    $('add').hidden = browsing || (!page.projects.length && !page.canPick)
    const validPrev = previousProject && page.projects.some(p => p.binding === previousProject.workspace || p.binding === previousProject.binding)
    $('returnProject').hidden = !validPrev || browsing
    $('search').value = ''
    $('searchBox').hidden = !(folders ? folders.folders.length : hasProjects)
    renderBreadcrumbs()
    $('instructions').replaceChildren()
    const tips = []
    if (page.canPick) tips.push('点击「添加项目」选择本机目录。授权只在本次连接中有效。')
    else if (page.projects.length) tips.push('点击「添加项目」逐层打开工作区下的文件夹，再点击「选择此目录」。')
    if (host === 'Antigravity') tips.push('在 Antigravity 新建项目，点 Add Folder 添加文件夹。进入项目后，从侧栏的插件菜单打开「测试门禁」。')
    else if (host === 'ZCode') tips.push('在 ZCode 命令中心选择「打开工作区」，选中本地项目文件夹。进入该项目的会话，在右侧面板点「+」打开「测试门禁」。')
    else if (host === 'ChatGPT') tips.push('运行 npm run mcp:chatgpt -- --root <项目目录> 并通过 HTTPS 隧道（如 cloudflared）将 /mcp 接入 ChatGPT Apps 连接器。')
    else if (host === 'Codex') tips.push('在 Codex 配置 e2e-suite/.codex-plugin/plugin.json 或本地 stdio MCP 服务（E2E_SUITE_HOST=codex）。')
    else tips.push('在客户端打开本地工作区，再从该项目的会话打开「测试门禁」。')
    tips.push('如果刚添加的目录没有出现，请刷新列表或重新连接插件。')
    for (const tip of tips) $('instructions').append(el('p', tip))
    const refresh = el('button', '刷新列表')
    refresh.type = 'button'
    refresh.onclick = () => loadProjects(true)
    $('instructions').append(refresh)
    $('help').querySelector('summary').textContent = hasProjects ? '找不到项目？' : '如何在 ' + host + ' 中添加项目'
    $('help').open = !page.projects.length && !page.canPick
    renderList()
    notify(page.unavailable?.length ? '部分目录无法读取：' + page.unavailable.join('、') : '', !!page.unavailable?.length)
  }
  function browse(p, back = false) {
    perform(async () => {
      const folders = await tool('project_overview', { view: 'folders', binding: p.binding })
      current = undefined
      browsing = true
      if (back) trail.pop()
      else trail.push(p)
      showChooser(listing, folders)
    })
  }
  function jumpToTrail(index) {
    perform(async () => {
      const target = trail[index]
      const folders = await tool('project_overview', { view: 'folders', binding: target.binding })
      current = undefined
      browsing = true
      trail = trail.slice(0, index + 1)
      showChooser(listing, folders)
    })
  }
  function resetChooser(page) {
    const keep = new Set(page.projects.map(p => p.binding))
    for (const [id, item] of added) if (!keep.has(item.workspace)) added.delete(id)
    browsing = false
    trail = []
    if (runProgressTimer) { clearInterval(runProgressTimer); runProgressTimer = null }
    if ($('runProgress')) $('runProgress').hidden = true
    if ($('baselineProgress')) $('baselineProgress').hidden = true
    if ($('taskProgress')) $('taskProgress').hidden = true
    showChooser(page)
  }
  function selectProject(p) {
    return tool('project_overview', { binding: p.binding }).then(value => {
      if (value.project?.binding !== p.binding) throw Error('工作区已变化，请刷新项目列表。')
      $('openGlobalSettings').disabled = false
      $('openGlobalSettings').title = '配置所有项目共用的默认规则和分析模型'
      selectedRunId = null
      tab('overview')
      populate(value)
    })
  }
  function openProject(p) {
    return perform(() => selectProject(p)).then(() => {
      if (current?.project.binding === p.binding) $('title').focus()
    })
  }
  async function projectList(refresh = false) {
    const page = await tool('project_overview', { view: 'projects', ...(refresh ? { refresh: true } : {}) })
    if (page.canListRecent) {
      try { page.recent = (await tool('project_recent')).recent }
      catch { /* The system picker remains available on older hosts. */ }
    }
    return page
  }
  function loadProjects(refresh = false) {
    return perform(async () => {
      leaveProject()
      const page = await projectList(refresh)
      current = undefined
      resetChooser(page)
    }).then(() => { if (!$('chooser').hidden && refresh) $('chooseTitle').focus() })
  }
  function pick(choice) {
    return perform(async () => {
      const page = await tool('project_pick_folder', choice ? { choice } : {})
      if (page.cancelled) { notify(''); return }
      const existingRoots = new Set((page.projects || []).map(pr => pr.root))
      page.recent = (listing.recent || []).filter(p => p.choice !== choice && !existingRoots.has(p.root))
      resetChooser(page)
      const selected = page.projects.find(p => p.binding === page.selected)
      if (selected) await selectProject(selected)
    })
  }
