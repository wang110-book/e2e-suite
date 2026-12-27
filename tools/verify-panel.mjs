import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { startHttpServer } from '../e2e-suite/mcp/http-server.mjs'

// Run from the repository root with Playwright on NODE_PATH.
const { chromium } = createRequire(import.meta.url)('playwright')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'panel-'))
const root = path.join(tmp,'开发项目')
const nested = path.join(root,'工具','转换器')
const shop = path.join(root,'订单服务')
for (const dir of [nested,shop,path.join(root,'网站前端')]) {
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,'package.json'), JSON.stringify({ scripts:{ test:'node --test' } }))
  fs.writeFileSync(path.join(dir,'price.test.mjs'),"import test from 'node:test'; test('price',()=>{})")
}
// Work only in the isolated fixture. Task creation requires a clean tracked revision.
const git = (...args) => execFileSync('git',args,{cwd:shop,windowsHide:true,stdio:'pipe'})
git('init','-q')
git('add','.')
git('-c','user.name=Panel Test','-c','user.email=panel@example.invalid','-c','commit.gpgsign=false','commit','-qm','fixture')
const browser = await chromium.launch({args:['--disable-gpu']})
const screenshot = async (page,name) => {
  assert.equal(await page.frames()[1].evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,name)
  if (process.env.PANEL_OUTPUT) await page.screenshot({path:path.join(process.env.PANEL_OUTPUT,name+'.png')})
}
async function check(ag) {
  const mockModel = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }))
    })
  })
  await new Promise(resolve => mockModel.listen(0, '127.0.0.1', resolve))
  const mockModelUrl = `http://127.0.0.1:${mockModel.address().port}/v1`
  const env = {...process.env,E2E_SUITE_HOME:path.join(tmp,'data'),TEMP:tmp,TMP:tmp,TMPDIR:tmp}
  // The child is a simulated local desktop even when the harness runs on CI.
  for (const key of ['CI','SSH_CONNECTION','REMOTE_CONTAINERS','CODESPACES','ZCODE_PROJECT_DIR','CLAUDE_PROJECT_DIR','E2E_SUITE_SESSION_ID','E2E_SUITE_HOST','E2E_SUITE_FOLDER_PICKER']) delete env[key]
  if (!ag) env.ZCODE_PROJECT_DIR = root
  const child = spawn(process.execPath,['e2e-suite/mcp/server.mjs'],{env,windowsHide:true,stdio:['pipe','pipe','inherit']})
  const page = await browser.newPage({viewport:{width:ag?1040:356,height:760}})
  page.setDefaultTimeout(30000)
  const errors = []
  page.on('pageerror',err=>errors.push(err.message))
  const send = data=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n')
  let seq = 0, roots = [root]
  const pending = new Map()
  function rpc(method,params) {
    return new Promise((resolve,reject)=>{
      const id = ++seq
      pending.set(id,{resolve,reject})
      send({id,method,params})
    })
  }
  createInterface({input:child.stdout}).on('line',line=>{
    const m=JSON.parse(line)
    if (m.method==='roots/list') return send({id:m.id,result:{roots:roots.map(dir=>({uri:pathToFileURL(dir).href}))}})
    if (m.id === undefined && m.method) return
    const job=pending.get(m.id)
    if (!job) return
    pending.delete(m.id)
    if (m.error) job.reject(Error(m.error.message))
    else job.resolve(m.result)
  })
  const name=ag?'Antigravity':'ZCode'
  try {
    await rpc('initialize',{clientInfo:{name},capabilities:ag?{roots:{listChanged:true},extensions:{'io.modelcontextprotocol/ui':{},'com.google.antigravity/ui':{}}}:{}})
    send({method:'notifications/initialized'})
    const html=(await rpc('resources/read',{uri:'ui://e2e-suite/project.html'})).contents[0].text
    let showFailureHistory=false, delayRunMs=0, mockBg=null, slowPollMs=0
    let delayedRun, runReady
    await page.exposeFunction('callTool',async params=>{
      if (delayRunMs && params.name==='project_run') await new Promise(r=>setTimeout(r,delayRunMs))
      if (slowPollMs && params.name==='project_overview') await new Promise(r=>setTimeout(r,slowPollMs))
      const response=await rpc('tools/call',params)
      if (delayedRun && params.name==='project_run') {
        runReady(response)
        await delayedRun
      }
      // The standard price fixture is green. Exercise the nonempty timeline too.
      if (showFailureHistory && params.name==='project_overview' && response.structuredContent?.timeline) {
        response.structuredContent.recentFailures=[
          {name:'price',firstAt:'2026-01-01T00:00:00Z',failures:1,state:'recovered'},
          {name:'stock',firstAt:'2026-01-02T00:00:00Z',failures:2,state:'recurring',recurrences:1},
        ]
      }
      if (mockBg && params.name==='project_overview' && response.structuredContent?.project) {
        response.structuredContent.background=mockBg
        response.structuredContent.autoBaseline={state:'running',commit:'deadbeef00',startedAt:mockBg.startedAt,budgetMs:mockBg.budgetMs}
      }
      return response
    })
    await page.setContent('<style>body{margin:0}iframe{width:100%;height:100vh;border:0;display:block}</style><iframe sandbox="allow-scripts"></iframe>')
    await page.evaluate(({html,name,theme})=>{
      const frame=document.querySelector('iframe')
      addEventListener('message',async e=>{
        const {id,method,params}=e.data
        if (!id) return
        const result=method==='ui/initialize'?{hostInfo:{name},hostContext:{theme}}:await window.callTool(params)
        frame.contentWindow.postMessage({jsonrpc:'2.0',id,result},'*')
      })
      frame.srcdoc=html
    },{html,name,theme:ag?'light':'dark'})
    const ui=page.frameLocator('iframe'), loc=s=>ui.locator(s)
    const click=s=>loc(s).click()
    await loc('.directory').first().waitFor()
    assert.equal(await loc('#hostName').textContent(),name)
    assert.ok(await loc('#checkUpdate').isVisible(), '顶栏应有「检查更新」入口')
    assert.equal(await loc('#updateDialog').count(), 1, '更新弹窗节点应存在')
    assert.equal(await loc('.directory').count(),3)
    await screenshot(page,name+'-list')
    // Host theme changes must apply without reloading or losing the directory list.
    await page.evaluate(theme=>document.querySelector('iframe').contentWindow.postMessage({
      jsonrpc:'2.0',method:'ui/notifications/host-context-changed',params:{theme}
    },'*'),ag?'dark':'light')
    await loc(ag?'html[style*="dark"]':'html[style*="light"]').waitFor()
    await page.evaluate(theme=>document.querySelector('iframe').contentWindow.postMessage({
      jsonrpc:'2.0',method:'ui/notifications/host-context-changed',params:{theme}
    },'*'),ag?'light':'dark')
    await loc(ag?'html[style*="light"]':'html[style*="dark"]').waitFor()
    // Regression: configuring Global Settings directly from the project chooser (before selecting any project)
    // must work for model save, test connection, and pack toggles without "Cannot read properties of undefined (reading 'project')".
    await click('#openGlobalSettings')
    await loc('#globalSettings').waitFor({ state: 'visible' })
    const chooserGm = loc('#globalSettings [data-section="model"]')
    await chooserGm.locator('label').filter({hasText:'自动复核'}).locator('input').check()
    await chooserGm.locator('input[placeholder="模型名"]').fill('chooser-global-model')
    await chooserGm.getByRole('button', { name: '保存到个人全局默认' }).click()
    await ui.getByText(/已保存「个人全局默认」分析模型配置/).waitFor()
    // Global pack toggle from chooser global settings also must not touch undefined current
    const chooserPacks = loc('#globalSettings [data-section="packs"]')
    await chooserPacks.locator('input[data-pack="l5Assets"]').click()
    await ui.getByText(/已关闭「回归资产」/).waitFor()
    await chooserPacks.locator('input[data-pack="l5Assets"]').click()
    await ui.getByText(/已开启「回归资产」/).waitFor()
    // Check the inherited trigger on the first project, then restore the fixture defaults.
    const projLayersCleanup = path.join(tmp, 'data', 'global')
    await click('#closeGlobalSettings')
    await loc('#chooser').waitFor({ state: 'visible' })

    await click('.directory:first-of-type button')
    await loc('#overview').waitFor()
    assert.equal(await page.frames()[1].evaluate(()=>current.gateModel.autoTriggers.autoReview),true)
    assert.equal(await loc('#gateModelPanel label').filter({hasText:'自动复核'}).locator('input').isChecked(),true)
    for (const f of ['gate-model.json', 'gate-model.secret.json']) fs.rmSync(path.join(projLayersCleanup, f), { force: true })
    assert.equal(await loc('#run').isDisabled(),true)
    await click('#lookInside')
    await ui.getByText('工具',{exact:true}).waitFor()
    await click('#back')
    await click('#add')
    await ui.getByText('工具',{exact:true}).click()
    await ui.getByText('转换器',{exact:true}).click()
    // Breadcrumb navigation back to 工具 and re-enter 转换器
    await loc('#breadcrumbs').getByRole('button',{name:'工具',exact:true}).click()
    await ui.getByText('转换器',{exact:true}).waitFor()
    await ui.getByText('转换器',{exact:true}).click()
    await click('#useFolder')
    await loc('#overview').waitFor()
    assert.equal(await loc('#title').textContent(),'转换器')
    await click('#refresh')
    await loc('#refresh:enabled').waitFor()
    assert.equal(await loc('#title').textContent(),'转换器')
    await click('#explainModes')
    await loc('#modeHelp').waitFor()
    await click('#explainModes')
    await loc('#policySection').evaluate(el => { el.open = true })
    await click('#configure')
    assert.equal(await loc('#profile').inputValue(),ag?'':'strict')
    // No-op save must not issue a redundant settings_update.
    await click('#save')
    await loc('#message').getByText('当前检查策略没有变化').waitFor()
    await loc('#profile').selectOption(ag?'strict':'balanced')
    await loc('#dirtyBadge').waitFor({state:'visible'})
    // Discard restores saved policy and clears dirty indicator.
    await click('#discardPolicy')
    assert.equal(await loc('#profile').inputValue(),ag?'':'strict')
    assert.equal(await loc('#dirtyBadge').isVisible(),false)
    await loc('#profile').selectOption(ag?'strict':'balanced')
    await loc('#dirtyBadge').waitFor({state:'visible'})
    // Gate model conditional authMode fields & hidden-field dirty reset
    await loc('#gateModelBox').evaluate(el => { el.open = true })
    const gmAuth = loc('#gateModelPanel label').filter({ hasText: '认证方式' }).locator('select')
    const gmDiscard = loc('#gateModelPanel').getByRole('button',{name:'放弃修改'})
    await gmAuth.selectOption('env')
    const gmEnv = loc('#gateModelPanel input[placeholder*="OPENAI_API_KEY"]')
    await gmEnv.waitFor({state:'visible'})
    await gmEnv.fill('MY_TEMP_KEY')
    assert.equal(await gmDiscard.isVisible(),true)
    await gmAuth.selectOption('')
    await gmEnv.waitFor({state:'hidden'})
    assert.equal(await gmDiscard.isVisible(),false)
    await gmAuth.selectOption('authorized-host')
    await gmEnv.waitFor({state:'hidden'})
    await gmAuth.selectOption('')
    const model = loc('#gateModelPanel input[placeholder="模型名"]')
    await model.fill('panel-test')
    await click('#refresh')
    await loc('#refresh:enabled').waitFor()
    assert.equal(await model.inputValue(),'panel-test')
    // Unsaved draft with Base URL + model + API Key must enable "测试连接", test live against mock server without saving,
    // switch scope to global without blocking, copy from project, and restore inherit cleanly.
    const gmScopeSel = loc('#gateModelPanel select').nth(0)
    const gmBaseUrl = loc('#gateModelPanel input[placeholder*="api.openai.com"]')
    const gmApiKey = loc('#gateModelPanel input[type="password"]')
    const gmTestBtn = loc('#gateModelPanel').getByRole('button',{name:'测试连接'})
    await gmBaseUrl.fill(mockModelUrl)
    await gmApiKey.fill('sk-panel-123456')
    assert.equal(await gmTestBtn.isDisabled(), false)
    await gmTestBtn.click()
    await loc('#modelTestResult').getByText(/模型连接成功/).waitFor()
    // Unsaved project draft must survive opening and closing Global Settings
    await click('#openGlobalSettings')
    await loc('#globalSettings').waitFor({ state: 'visible' })
    await click('#closeGlobalSettings')
    await loc('#gateModelBox').evaluate(el => { el.open = true })
    assert.equal(await model.inputValue(), 'panel-test')
    const saveModel = loc('#gateModelPanel').getByRole('button',{name:'保存到本机当前项目'})
    if (ag) {
      // Save project overrides including autoTriggers, copy into global, test global, then restore project inherit.
      await loc('#gateModelPanel label').filter({hasText:'资产起草'}).locator('input[type="checkbox"]').click()
      await saveModel.click()
      await loc('#refresh:enabled').waitFor()
      // Global model is edited from the standalone Global Settings page (not a scope dropdown inside project settings)
      assert.equal(await gmScopeSel.isVisible(), false)
      await click('#openGlobalSettings')
      await loc('#globalSettings').waitFor({ state: 'visible' })
      const gmGlobal = loc('#globalSettings [data-section="model"]')
      await gmGlobal.getByRole('button',{name:'从当前项目填入'}).click()
      await gmGlobal.getByRole('button',{name:'保存到个人全局默认'}).click()
      await loc('#message').getByText(/分析模型配置/).waitFor()
      await loc('#refresh:enabled').waitFor()
      await loc('#globalSettings [data-section="model"] summary').getByText(/分析模型/).waitFor()
      // Test global model connection with reasoningEffort + maxInputChars fields visible in Global Settings
      assert.equal(await gmGlobal.locator('#unlimitedCallsChk').isVisible(), true)
      await gmGlobal.locator('#unlimitedCallsChk').click()
      await gmGlobal.getByRole('button',{name:'保存到个人全局默认'}).click()
      await loc('#message').getByText(/分析模型配置/).waitFor()
      await gmGlobal.getByRole('button',{name:'测试连接'}).click()
      await gmGlobal.getByText(/模型连接成功/).waitFor()
      await click('#closeGlobalSettings')
      assert.equal(await loc('#gateModelPanel').getByRole('button',{name:'重置为全局默认'}).count(), 1)
      await loc('#gateModelPanel').getByRole('button',{name:'重置为全局默认'}).click()
      await saveModel.click()
      await loc('#refresh:enabled').waitFor()
      assert.equal(await loc('#gateModelPanel').getByRole('button',{name:'重置为全局默认'}).count(), 0)
      // Clean global gate-model files so ZCode check starts with default empty model.
      for (const f of ['gate-model.json', 'gate-model.secret.json']) {
        fs.rmSync(path.join(tmp, 'data', 'global', f), { force: true })
      }
      await click('#refresh')
      await loc('#refresh:enabled').waitFor()
    } else {
      await gmBaseUrl.fill('')
      await gmApiKey.fill('')
      await saveModel.click()
      await loc('#refresh:enabled').waitFor()
      await model.fill('')
      await saveModel.click()
      await loc('#refresh:enabled').waitFor()
      assert.equal(await model.inputValue(),'')
    }
    // Verify project scope dropdown no longer mixes in global scope; project settings can jump to Global Settings with highlight
    await click('#tab-settings')
    assert.equal(await loc('#scope option[value="global"]').count(), 0)
    await click('#jumpPolicyGlobal')
    await loc('#globalSettings').waitFor({ state: 'visible' })
    await loc('#globalSettings [data-section="policy"].guide-highlight').waitFor()
    await click('#closeGlobalSettings')
    assert.equal(await loc('#scope').inputValue(), 'project')
    await loc('#gateModelBox').evaluate(el => { el.open = true })
    await screenshot(page,name+'-settings')
    await loc('#envStatusBox').evaluate(el => { el.open = true })
    assert.match(await loc('#hostInfo').textContent(),/面板与后端一致|版本一致/)
    await click('#save')
    await loc('#dirtyBadge').waitFor({ state: 'hidden', timeout: 15000 })
    assert.equal(await page.frames()[1].evaluate(() => settingsDirty), false)
    assert.equal(await loc('#dirtyBadge').isVisible(),false)
    await click('#tab-overview')
    let releaseRun
    delayedRun=new Promise(resolve=>{ releaseRun=resolve })
    const readyRun=new Promise(resolve=>{ runReady=resolve })
    await click('#run')
    await loc('#runProgress').waitFor({state:'visible'})
    const previousRpc=await page.frames()[1].evaluate(()=>activeRun.id)
    const previousResult=await Promise.race([readyRun, page.waitForTimeout(90000).then(()=>{throw Error('等待原项目运行结果超时')})])
    assert.equal(previousResult.structuredContent.page.project.name,'转换器')
    await click('#switch')
    await loc('#projects').getByText('转换器',{exact:true}).waitFor()
    await loc('#search').fill('订单')
    await click('.directory button')
    await loc('#overview').waitFor()
    const chosen=await page.frames()[1].evaluate(()=>current.project.binding)
    releaseRun()
    delayedRun=null
    await page.frames()[1].waitForFunction(id=>!requests.has(id),previousRpc)
    assert.equal(await loc('#title').textContent(),'订单服务')
    assert.equal(await page.frames()[1].evaluate(()=>current.project.binding),chosen)
    assert.equal(await loc('#run').isEnabled(),true)
    console.log(name+' inherited settings and delayed response OK')
    assert.equal(await loc('#profile').inputValue(),'')
    if (ag) {
      await click('#configure')
      await loc('#scope').selectOption('once')
      await loc('#foregroundBudgetMs').selectOption('900000')
      assert.equal(await loc('#foregroundBudgetMs').inputValue(),'900000')
      await click('#save')
    } else await click('#run')
    await loc('#refresh:enabled').waitFor()
    await loc('#runProgress').waitFor({ state: 'hidden', timeout: 15000 })
    await loc('#recentRuns .record').first().waitFor()
    assert.match(await loc('#result').textContent(),/测试通过/)
    assert.equal(await loc('#runDelivery').isVisible(),true)
    assert.equal(await loc('#runFeedback').isVisible(),true)
    // Verify keyboard tablist navigation (ArrowRight -> history, ArrowLeft -> overview)
    await loc('#tab-overview').focus()
    await page.keyboard.press('ArrowRight')
    assert.equal(await loc('#tab-history').getAttribute('aria-selected'),'true')
    await page.keyboard.press('ArrowLeft')
    assert.equal(await loc('#tab-overview').getAttribute('aria-selected'),'true')
    await screenshot(page,name+'-overview')
    // 任务面板已按产品决策从前端移除（后台 task_* 引擎保留）
    assert.equal(await loc('#tab-task').count(), 0)
    assert.equal(await loc('#taskFoldBox').count(), 0)
    assert.equal(await loc('#custom').count(), 0)
    showFailureHistory=true
    await click('#refresh')
    await loc('#refresh:enabled').waitFor()
    await click('#tab-overview')
    await loc('#timeline button').first().waitFor()
    await click('#failureHistory summary')
    assert.match(await loc('#failureHistory').innerText(),/已恢复.*price/s)
    assert.match(await loc('#failureHistory').innerText(),/再次失败.*stock/s)
    await click('#failureHistory summary')
    showFailureHistory=false
    // Verify foreground <progress> indicator during project_run and clean dismissal afterward
    delayRunMs=700
    const runPromise=click('#run')
    await loc('#runProgressBar').waitFor({state:'visible'})
    assert.equal(await loc('#statusPill').textContent(),'运行中')
    await runPromise
    await loc('#refresh:enabled').waitFor()
    await loc('#runProgress').waitFor({state:'hidden'})
    assert.equal(await loc('#statusBar').evaluate(el=>el.classList.contains('loading')),false)
    delayRunMs=0
    // Verify background auto-baseline <progress> indicator and slow silent polling never leaves stuck loading toast
    mockBg={active:true,kind:'auto-baseline',startedAt:new Date(Date.now()-5000).toISOString(),budgetMs:1200000}
    await click('#refresh')
    await loc('#refresh:enabled').waitFor()
    await loc('#runProgress').waitFor({state:'visible'})
    assert.match(await loc('#runProgressMeta').textContent(),/上限 1200 秒/)
    await click('#baselineBox summary')
    await loc('#baselineProgress').waitFor({state:'visible'})
    slowPollMs=650
    await page.waitForTimeout(4900)
    assert.equal(await loc('#statusBar').evaluate(el=>el.classList.contains('loading')),false)
    assert.doesNotMatch(await loc('#message').textContent(),/正在等待客户端响应/)
    await click('#baselineBox summary')
    mockBg=null
    slowPollMs=0
    await click('#refresh')
    await loc('#refresh:enabled').waitFor()
    await loc('#runProgress').waitFor({state:'hidden'})
    await screenshot(page,name+'-activity')
    await loc('#timeline button').first().click()
    await loc('#detail .detail-title').first().waitFor()
    // Check assets & skills tab: 测试用例资产 + 技能筛选分页 + L5 候选闭环（手动登记表单已按规范移除）
    await click('#tab-assetsTab')
    await loc('#assetsTab').waitFor({ state: 'visible' })
    await loc('#testCasesBox').evaluate(el => { el.open = true })
    await loc('#testCasesPanel .record').first().waitFor()
    // 点击第一条测试用例弹出源码预览弹窗，再关闭
    await loc('#testCasesPanel .record').first().click()
    await loc('#testCaseDialog[open]').waitFor()
    await loc('#testCaseBody pre').waitFor()
    await loc('#closeTestCaseDialog').click()
    await loc('#skillsLibBox').evaluate(el => { el.open = true })
    if (await loc('#familyPanel .chip-row button').count() > 1) {
      await loc('#familyPanel .chip-row button').nth(1).click()
      await loc('#familyPanel .chip-row button').first().click()
    }
    await loc('#skillsLibBox').evaluate(el => { el.open = false })
    assert.equal(await loc('#toggleReportDefect').count(), 0)
    assert.equal(await loc('#l5PipelineBox').count(), 1)
    if (ag) {
      assert.equal(await loc('#l5PipelineBox').isVisible(), false, '空态下 L5 候选与统计应默认隐藏')
    } else {
      assert.equal(await loc('#l5PipelineBox').isVisible(), true, '存在待处理回归/缺陷时应展示')
    }
    // 通过 MCP 工具登记一条测试缺陷（替代已删除的手动表单），验证面板后续候选登记闭环
    await page.frames()[1].evaluate(async () => {
      await window.tool('l5_assets', { binding: current.project.binding, action: 'report_defect', summary: '折扣异常', behavior: '折扣后金额不能低于零', module: '.' })
    })
    await click('#refresh')
    await loc('#refresh:enabled').waitFor()
    await loc('#l5PipelineBox').evaluate(el => { el.open = true })
    await loc('#defectsFold').evaluate(el => { el.open = true })
    await loc('.defect-card').first().waitFor({ state: 'visible' })
    await screenshot(page, name + '-assets')
    await loc('.defect-card').first().getByRole('button', { name: '登记候选' }).click()
    await loc('#proposalKind').selectOption('selection-rule')
    await loc('[name=targets]').fill('price.test.mjs')
    await loc('[name=dirtyFiles]').fill('price.js')
    await loc('[name=expectedTargets]').fill('price.test.mjs')
    await click('#saveProposal')
    await loc('#refresh:enabled').waitFor()
    if (ag) {
      await loc('.candidate-card').getByRole('button', { name: '重放验证' }).first().click()
      await click('#confirmSubmit')
    }
    await loc('.candidate-card').getByText('已验证', { exact: true }).first().waitFor({ timeout: 60000 })
    await loc('.candidate-card summary').first().click()
    await loc('.candidate-card').getByText('price.test.mjs', { exact: false }).first().waitFor()
    await loc('#refresh:enabled').waitFor()
    await screenshot(page, name + '-candidate')
    // Check overview -> reset confirmation dialog (cancel then confirm)
    await click('#tab-overview')
    await loc('#baselineBox summary').click()
    assert.equal(await loc('#resetGateWrap').isVisible(),true)
    {
      await click('#resetGate')
      await loc('#confirmDialog[open]').waitFor()
      await loc('#confirmDialog button[value="cancel"]').click()
      await loc('#confirmDialog[open]').waitFor({state:'hidden'})
      await click('#resetGate')
      await loc('#confirmDialog[open]').waitFor()
      await loc('#confirmSubmit').click()
      await loc('#message').getByText(/已重置/).waitFor()
      assert.equal(await loc('#resetGateWrap').isVisible(),false)
      await loc('#baselineBox summary').click()
    }
    // Check history master-detail + in-place review (detail must expand inline under the selected record row)
    await click('#recentRuns .record:first-child')
    await loc('#detail .detail-title').first().waitFor()
    await loc('#records .record-detail #detail .detail-title').first().waitFor()
    assert.equal(await loc('#records .record-detail').count(), 1)
      assert.equal(await loc('#historyPager').isVisible(), true)
    await screenshot(page,name+'-history')
    if (ag) {
      // Test in-place review preserving active filter & detail panel
      await loc('#filter').selectOption('pass')
      await loc('#refresh:enabled').waitFor()
      await loc('#records .record').first().waitFor({ state: 'visible' })
      await loc('#records .record').first().click()
      await loc('#detail .detail-title').first().waitFor()
      const reviewDetails = loc('#detail details').filter({hasText:'复核本次运行'})
      if (await reviewDetails.count()) {
        await reviewDetails.locator('summary').click()
        await reviewDetails.locator('select').selectOption('missed')
        await reviewDetails.getByRole('button',{name:'提交复核',exact:true}).click()
        await click('#confirmSubmit')
        await loc('#detail').getByText('复核结果',{exact:true}).waitFor()
        assert.equal(await loc('#filter').inputValue(),'pass')
      }
      await click('#clearFilters')
    }
    // Exercise an actual regression and the unreviewed queue on both hosts.
    await click('#tab-overview')
    const testFile = path.join(shop,'price.test.mjs')
    const original = fs.readFileSync(testFile)
    try {
      fs.writeFileSync(testFile, "import test from 'node:test';test('price',()=>{throw Error('discount')})")
      await click('#configure')
      await loc('#scope').selectOption('once')
      await loc('#profile').selectOption('strict')
      await click('#save')
      await loc('#reviewQueue').waitFor()
      await loc('#bulkReview').waitFor()
      assert.match(await loc('#bulkReview').textContent(), /1 条/)
      await loc('#refresh:enabled').waitFor()
      await page.frames()[1].evaluate(()=>window.scrollTo(0,0))
      await screenshot(page,name+'-blocked')
      await click('#reviewQueue')
      await loc('#refresh:enabled').waitFor()
      assert.equal(await loc('#filter').inputValue(),'unreviewed')
      await loc('#bulkReviewHistory').waitFor()
      assert.equal(await loc('#records .record').count(),1)
      await click('#records .record')
      await loc('#detail').getByRole('button',{name:'失败归因诊断'}).click()
      await loc('#refresh:enabled').waitFor()
      await loc('#detail summary').filter({hasText:/失败分析|模型辅助分析/}).waitFor()
      await loc('#detail .review-box select').selectOption('confirmed')
      await click('#detail .review-box button')
      await click('#confirmSubmit')
      await loc('#detail').getByText('复核结果',{exact:true}).waitFor()
      await loc('#refresh:enabled').waitFor()
      assert.equal(await loc('#records .record').count(),0)
      assert.equal(await loc('#reviewQueue').isVisible(),false)
      assert.equal(await loc('#bulkReviewHistory').isVisible(),false)
    } finally { fs.writeFileSync(testFile,original) }
    await click('#tab-overview')
    await click('#run')
    await loc('#runProgress').waitFor({ state: 'hidden', timeout: 15000 })
    await loc('#result').filter({ hasText: '测试通过' }).waitFor({ timeout: 15000 })
    await loc('#refresh:enabled').waitFor()
    assert.equal(await loc('#result').textContent(),'测试通过')
    // Verify Phase 7: tool packs toggle & cross-panel sync, design goals, 3-tier skill list/preset, skill import invalidate/import/uninstall, and task asset search.
    await click('#tab-settings')
    await loc('#toolPacksBox').evaluate(el => { el.open = true })
    const l4Pack = loc('#toolPacksPanel input[data-pack="taskRepairL4"]')
    await l4Pack.click()
    await ui.getByText(/已关闭「代码修复/).waitFor()
    await l4Pack.click()
    await ui.getByText(/已开启「代码修复/).waitFor()
    if (ag) {
      // Global tool packs are now configured from the dedicated Global Settings page
      await click('#openGlobalSettings')
      await loc('#globalSettings').waitFor({ state: 'visible' })
      const gPacksContainer = loc('#globalSettings [data-section="packs"]')
      await gPacksContainer.locator('input[data-pack="gateModel"]').click()
      await loc('#message').getByText(/已关闭「分析模型」/).waitFor()
      await gPacksContainer.locator('input[data-pack="gateModel"]').click()
      await loc('#message').getByText(/已开启「分析模型」/).waitFor()
      await click('#closeGlobalSettings')
      // Toggle gateModel pack OFF -> banner inside #gateModelPanel -> 1-click re-enable
      await loc('#gateModelBox').evaluate(el => { el.open = true })
      await loc('#toolPacksPanel input[data-pack="gateModel"]').click()
      await loc('#gateModelPanel .banner-warn').waitFor()
      await loc('#gateModelPanel .banner-warn').getByRole('button',{name:'立即开启'}).click()
      await loc('#gateModelPanel .banner-warn').waitFor({state:'hidden'})
      await loc('#gateModelBox').evaluate(el => { el.open = true })
      // Toggle l5Assets pack OFF -> banner inside #l5Assets -> 1-click re-enable
      await loc('#toolPacksPanel input[data-pack="l5Assets"]').click()
      await click('#tab-assetsTab')
      await loc('#l5Assets .banner-warn').waitFor()
      await loc('#l5Assets .banner-warn').getByRole('button',{name:'立即开启'}).click()
      await loc('#l5Assets .banner-warn').waitFor({state:'hidden'})
      // Design goals: add via Enter, check drift, remove
      await click('#tab-settings')
      await loc('#designGoalsBox summary').click()
      const goalInput = loc('#designGoalsPanel input[placeholder*="设计目标"]')
      await goalInput.fill('所有核心接口保持向后兼容')
      await goalInput.press('Enter')
      await loc('#designGoalsPanel').getByText('所有核心接口保持向后兼容', { exact: true }).waitFor()
      await loc('#designGoalsPanel').getByRole('button',{name:'立即检查偏离'}).click()
      await ui.getByText(/未检测到目标偏离|检测到目标偏离风险/).waitFor()
      await loc('#designGoalsPanel').getByRole('button',{name:'移除'}).click()
      await loc('#designGoalsPanel').getByText('所有核心接口保持向后兼容', { exact: true }).waitFor({state:'hidden'})
      // Commercial-grade goal drift manager: lifecycle status, popup vs threshold switch, copy action
      await loc('#designGoalsBox').evaluate(el => { el.open = true })
      await loc('#designGoalsPanel #driftManager').waitFor({ state: 'attached' })
      await loc('#designGoalsPanel input[type="checkbox"].switch').last().waitFor() // medium/low popup toggle
      await loc('#designGoalsPanel').getByText('偏离提醒记录').waitFor()
      await loc('#driftDialog').evaluate(el => { el.returnValue = 'dismissed-by-action'; el.close() })
      await loc('#designGoalsBox summary').click()
    }
    await click('#tab-assetsTab')
    await loc('#testCasesPanel .record').first().waitFor()
    await loc('#skillsLibBox').evaluate(el => { el.open = true })
    await loc('#skillSearchInput').waitFor()
    await loc('#familyPanel').getByRole('button', { name: '纯后端精简', exact: true }).click()
    await ui.getByText(/已应用「纯后端精简」技能预设/).waitFor()
    await loc('#refresh:enabled').waitFor()
    await loc('#familyPanel').getByRole('button', { name: '全部开启', exact: true }).click()
    await ui.getByText(/已应用「全部开启」技能预设/).waitFor()
    await loc('#refresh:enabled').waitFor()
    await loc('#importSkillBox summary').click()
    await loc('#importSkillName').fill('demo-contract-check')
    await loc('#importSkillContent').fill('# 契约校验\n执行 API 契约核对并输出断言证据。\n')
    await click('#reviewImportSkill')
    await loc('#confirmImportSkill:enabled').waitFor()
    if (ag) {
      // Editing content after review must invalidate stale review and hide confirm button.
      await loc('#importSkillContent').fill('# 契约校验 v2\n执行 API 契约核对并输出断言证据。\n')
      await loc('#confirmImportSkill').waitFor({state:'hidden'})
      await click('#reviewImportSkill')
      await loc('#confirmImportSkill:enabled').waitFor()
      await click('#confirmImportSkill')
      await loc('#skillSearchInput').fill('demo-contract-check')
      const skillRow = loc('#familyPanel .skill-row').filter({hasText:'demo-contract-check'})
      await skillRow.waitFor()
      await loc('#refresh:enabled').waitFor()
      await skillRow.locator('input[type="checkbox"]').click()
      await ui.getByText(/已停用「demo-contract-check」/).waitFor()
      await loc('#refresh:enabled').waitFor()
      await skillRow.locator('input[type="checkbox"]').click()
      await ui.getByText(/已启用「demo-contract-check」/).waitFor()
      await loc('#refresh:enabled').waitFor()
      await skillRow.getByRole('button',{name:'卸载'}).click()
      await click('#confirmSubmit')
      await skillRow.waitFor({state:'hidden'})
    }
    await loc('#importSkillBox summary').click()
    await click('#tab-overview')
    for (const width of (ag ? [740,1040] : [320,356])) {
      await page.setViewportSize({width,height:900})
      await page.frames()[1].evaluate(()=>window.scrollTo(0,0))
      await page.mouse.move(1,1)
      await screenshot(page,name+'-'+width)
    }
    // Execute both secondary actions in the fixture and check fresh evidence.
    for (const selector of ['#runDelivery','#runFeedback']) {
      const previous = await loc('#recentRuns .record').first().getAttribute('data-run-id')
      await click(selector)
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        const cur = await loc('#recentRuns .record').first().getAttribute('data-run-id')
        if (cur && cur !== previous) break
        await page.waitForTimeout(150)
      }
      await loc('#runProgress').waitFor({ state: 'hidden', timeout: 15000 })
      await loc('#refresh:enabled').waitFor()
      assert.notEqual(await loc('#recentRuns .record').first().getAttribute('data-run-id'),previous)
      assert.equal(await loc('#records .record').first().getAttribute('data-run-id'),
        await loc('#recentRuns .record').first().getAttribute('data-run-id'))
    }
    if (ag) {
      assert.equal(await loc('#records').getByText('漏测',{exact:true}).count(),1)
      await loc('#metrics button').nth(1).click()
      await loc('#refresh:enabled').waitFor()
      assert.equal(await loc('#filter').inputValue(),'block')
      await click('#tab-overview')
      roots=[]
      send({method:'notifications/roots/list_changed'})
      await click('#refresh')
      await loc('#chooser').waitFor()
      assert.equal(await loc('#console').isVisible(),false)
      await screenshot(page,'empty')
      roots=[nested]
      await click('#refresh')
      await loc('.directory').first().waitFor()
      assert.equal(await loc('.directory').count(),1)
    }
  if (!ag) {
    // 末尾统一验证 L5 解锁与补齐按钮可用性（在当前转换器目录临时初始化 Git，不影响前序步骤）
    const nestedPath = nested
    const gitInit = (...args) => execFileSync('git', args, { cwd: nestedPath, windowsHide: true, stdio: 'pipe' })
    gitInit('init', '-q')
    gitInit('add', '.')
    gitInit('-c', 'user.name=Panel Test', '-c', 'user.email=panel@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init')
    if (await loc('#chooser').isVisible()) {
      await click('#refresh')
      await loc('.directory').first().waitFor()
      await loc('.directory').first().locator('button').first().click()
      await loc('#overview').waitFor()
      await loc('#useFolder').waitFor({ state: 'visible' }).catch(() => {})
      if (await loc('#useFolder').isVisible()) await click('#useFolder')
      await loc('#overview').waitFor()
      await loc('#refresh:enabled').waitFor()
    }
    await click('#tab-overview')
    await click('#refresh')
    await loc('#refresh:enabled').waitFor()
    await loc('#levelUnlockBox').waitFor()
    let ub = loc('#levelUnlockBox').getByRole('button', { name: /启用 L5/ })
    assert.equal(await ub.isEnabled(), true, '启用 L5 按钮不得灰色禁用')
    await ub.click()
    await loc('#confirmDialog[open]').waitFor()
    if (await loc('#confirmDialog').getByText('需要先建立保护基线', { exact: true }).count()) {
      await click('#confirmSubmit')
      const deadline = Date.now() + 90000
      while (Date.now() < deadline) {
        if (await page.frames()[1].evaluate(() => Boolean(current?.protection))) break
        await page.waitForTimeout(800)
      }
      assert.equal(await page.frames()[1].evaluate(() => Boolean(current?.protection)), true, 'fromHead 保护基线应建立成功')
      await loc('#refresh:enabled').waitFor()
      ub = loc('#levelUnlockBox').getByRole('button', { name: /启用 L5/ })
      await ub.click()
      await loc('#confirmDialog[open]').waitFor()
    }
    await click('#confirmSubmit')
    await loc('#levelUnlockBox').getByText('L4 / L5 前置条件已全部满足').waitFor({ timeout: 30000 })
    // 验证基线详情弹窗可打开
    await loc('#baselineBox').evaluate(el => { el.open = true })
    await click('#openBaselineDetail')
    await loc('#baselineDialog[open]').waitFor()
    await loc('#baselineBody').getByText(/当前使用中的保护基线/).waitFor()
    await loc('#closeBaselineDialog').click()
  }
assert.deepEqual(errors,[])
  console.log(ag ? 'Antigravity OK' : 'ZCode OK')
  } catch(e) {
    console.error(errors, await page.frames()[1].locator('body').innerText())
    throw e
  } finally { child.stdin.end(); mockModel.close(); await page.close() }
}
async function checkChatGptSkybridge() {
  const srv = await startHttpServer({
    host: '127.0.0.1',
    port: 0,
    roots: [root],
    env: { ...process.env, E2E_SUITE_HOME: path.join(tmp, 'data-gpt'), TEMP: tmp, TMP: tmp, TMPDIR: tmp },
  })
  const page = await browser.newPage({ viewport: { width: 1040, height: 760 } })
  page.setDefaultTimeout(30000)
  const errors = []
  const followUps = []
  page.on('pageerror', err => errors.push(err.message))
  try {
    const post = async (body, sessionId) => {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        },
        body: JSON.stringify(body),
      })
      const text = await res.text()
      return { res, data: text ? JSON.parse(text) : null }
    }
    const init = await post({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'ChatGPT' }, capabilities: {} },
    })
    const sessionId = init.res.headers.get('mcp-session-id')
    assert.ok(sessionId)
    const read = await post({
      jsonrpc: '2.0', id: 2, method: 'resources/read',
      params: { uri: 'ui://e2e-suite/project.html' },
    }, sessionId)
    assert.equal(read.data.result.contents[0].mimeType, 'text/html+skybridge')
    const html = read.data.result.contents[0].text

    let rpcSeq = 10
    await page.exposeFunction('__gptCallTool', async (name, args) => {
      const r = await post({
        jsonrpc: '2.0', id: ++rpcSeq, method: 'tools/call',
        params: { name, arguments: args || {} },
      }, sessionId)
      if (r.data?.error) throw Error(r.data.error.message || 'HTTP RPC failed')
      return r.data.result
    })
    await page.exposeFunction('__gptSendFollowUp', payload => {
      followUps.push(payload)
      return { ok: true }
    })
    await page.addInitScript(() => {
      window.openai = {
        theme: 'light',
        toolOutput: null,
        callTool: (name, args) => window.__gptCallTool(name, args),
        sendFollowUpMessage: payload => window.__gptSendFollowUp(payload),
        notifyIntrinsicHeight: () => {},
      }
    })
    await page.route('https://widget.skybridge.local/', route =>
      route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html })
    )
    await page.goto('https://widget.skybridge.local/')
    await page.locator('.directory').first().waitFor()
    assert.equal(await page.locator('#hostName').textContent(), 'ChatGPT')
    assert.equal(await page.locator('.directory').count(), 3)

    // Dynamic openai:set_globals theme switch
    await page.evaluate(theme => {
      window.openai.theme = theme
      window.dispatchEvent(new CustomEvent('openai:set_globals', { detail: { globals: { theme } } }))
    }, 'dark')
    await page.locator('html[style*="dark"]').waitFor()
    await page.evaluate(theme => {
      window.openai.theme = theme
      window.dispatchEvent(new CustomEvent('openai:set_globals', { detail: { globals: { theme } } }))
    }, 'light')
    await page.locator('html[style*="light"]').waitFor()

    // Open parent workspace, browse to nested test project, and run tests over real Streamable HTTP
    await page.locator('.directory:first-of-type button').click()
    await page.locator('#overview').waitFor()
    await page.locator('#lookInside').click()
    await page.getByText('工具', { exact: true }).click()
    await page.getByText('转换器', { exact: true }).click()
    await page.locator('#useFolder').click()
    await page.locator('#overview').waitFor()
    assert.equal(await page.locator('#title').textContent(), '转换器')
    await page.locator('#run').click()
    await page.locator('#runProgress').waitFor({ state: 'hidden', timeout: 15000 })
    await page.locator('#result').filter({ hasText: '测试通过' }).waitFor({ timeout: 15000 })
    await page.locator('#refresh:enabled').waitFor()
    assert.equal(await page.locator('#result').textContent(), '测试通过')

    // Verify sendFollowUpMessage integration via skills library (unified target name + cancel/confirm buffer dialog)
    await page.locator('#tab-assetsTab').click()
    await page.locator('#skillsLibBox').evaluate(el => { el.open = true })
    await page.locator('#sendFamilyChat').waitFor({ state: 'visible' })
    await page.locator('#sendFamilyChat').click()
    await page.locator('#confirmDialog[open]').waitFor()
    assert.match(await page.locator('#confirmTitle').textContent(), /ChatGPT 当前对话/)
    assert.match(await page.locator('#confirmBody').textContent(), /主对话窗口/)
    await page.locator('#confirmDialog button[value="cancel"]').click()
    await page.locator('#confirmDialog[open]').waitFor({ state: 'hidden' })
    assert.equal(followUps.length, 0)
    await page.locator('#sendFamilyChat').click()
    await page.locator('#confirmSubmit').click()
    await page.locator('#message').getByText('已发送到 ChatGPT 当前对话').waitFor()
    assert.equal(followUps.length, 1)
    console.log('ChatGPT-Skybridge OK')

  } catch (e) {
    console.error('ChatGPT-Skybridge failed:', errors, await page.locator('body').innerText().catch(() => ''))
    throw e
  } finally {
    await page.close()
    await srv.close()
  }
}
try { await check(true); await check(false); await checkChatGptSkybridge() }
finally {
  await browser.close()
  try { fs.rmSync(tmp,{force:true,recursive:true,maxRetries:5,retryDelay:200}) } catch {}
}
