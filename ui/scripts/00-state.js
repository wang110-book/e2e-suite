  const $ = id => document.getElementById(id)
  const requests = new Map()
  const app = { appInfo: { name: 'e2e-suite', version: '1.6.1' } }
  let sequence = 0, current, ready = false, busy = false, polling = false
  let hostCapabilities = {}, canToggleAuxPane = true
  let selectedTab = 'overview', selectedRunId = null, pollTimer = null, pollCount = 0
  let settingsDirty = false, draftId, next, appliedFilters = {}
  const HISTORY_PAGE_SIZE = 20
  let historyOffset = 0, historyOffsetStack = [], historyPageCount = 0
  let pinnedTask = null
  let modelDirty = false, editorScope = 'project', editorRevision, taskDirty = false
  let assetOffset = 0, assetNext = null, lastAssetQuery = '', assetTotals = { methods: 0, tests: 0 }
  let activeFamilyPhase = '', defectFormOpen = false, gateModelScope = 'project', gateModelRenderSeq = 0, appliedReason = null, globalViewReturn = null, globalSettingsChanged = false
  let gateModelDrafts = { project: null, global: null }, lastModelTestResult = null, snapshotGateModelDraft = null
  let listing, browsing = false, trail = [], folderPage, clientName = '', previousProject = null
  let toastTimer = null, toastPaused = false, statusOwner = null, lastDiagSig = '', lastFamilySig = '', lastQualitySig = '', lastQaSig = '', lastModelSig = ''
  let activeRun = null, runProgressTimer = null, liveProgressData = null, liveProgressTimer = null, runInFlight = false
  let viewEpoch = 0, pendingRun = null, progressEpoch = 0
  function leaveProject() {
    viewEpoch++
    pendingRun = activeRun = null
    stopLiveProgressPolling()
    stopPolling()
    lockRunControls(false)
  }
  function startProjectRun() {
    pendingRun = { binding:current.project.binding, requestId:operationId() }
    lockRunControls(true)
    stopLiveProgressPolling()
    startLiveProgressPolling()
    return pendingRun
  }
  function ownsRun(run) {
    return pendingRun === run && run.binding === current?.project?.binding
  }
  function finishProjectRun(run) {
    if (!ownsRun(run)) return
    pendingRun = null
    stopLiveProgressPolling()
    lockRunControls(false)
    syncRunProgress()
  }
  let activeTrigger = null, lastReportedHeight = 0, resizeRaf = 0
  const appliedHostVars = new Set()
  const added = new Map()

  const isOpenAiSkybridge = () => Boolean(window.openai && typeof window.openai.callTool === 'function')
  let transportMode = 'mcp-apps', skybridgeBound = false
