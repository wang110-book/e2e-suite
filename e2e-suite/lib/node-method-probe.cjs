// 只在 node --test 的文件工作进程中观察本轮方法调用。探针故障不改变测试结果。
if (process.env.NODE_TEST_CONTEXT === 'child-v8' && process.env.E2E_GATE_METHOD_DIR) {
  const fs = require('node:fs')
  const path = require('node:path')
  const { createHash, randomUUID } = require('node:crypto')
  const { fileURLToPath } = require('node:url')
  const directory = process.env.E2E_GATE_METHOD_DIR
  const specFile = process.env.E2E_GATE_METHOD_SPEC
  // 测试自行启动的子进程不能继承本轮收集目标或写入目录。
  delete process.env.E2E_GATE_METHOD_DIR
  delete process.env.E2E_GATE_METHOD_SPEC

  let session, hook, spec, testFile, issue, finished = false, processing = false
  const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  // async_hooks 中不能等待 Promise，否则会递归创建异步资源并混淆采集范围。
  const post = (method, params = {}) => {
    let done = false, error, result
    session.post(method, params, (e, value) => { done = true; error = e; result = value })
    if (!done) throw Error('asynchronous-inspector-callback')
    if (error) throw error
    return result
  }
  const disconnect = () => {
    try { session?.disconnect() } catch { /* 不干扰原测试 */ }
  }
  const write = (complete, methods = []) => {
    if (finished) return
    finished = true
    try {
      fs.writeFileSync(path.join(directory, 'node-' + process.pid + '-' + randomUUID() + '.json'),
        JSON.stringify({ version: 1, nonce: spec?.nonce ?? null, testFile, pid: process.pid, complete, methods,
          ...(issue ? { issue } : {}) }),
        { flag: 'wx', mode: 0o600 })
    } catch { /* 缺少记录时，父进程必须按缺证据处理。 */ }
  }

  try {
    testFile = fs.realpathSync(process.argv[1])
    spec = JSON.parse(fs.readFileSync(specFile, 'utf8'))
    if (spec?.version !== 1 || typeof spec.nonce !== 'string' || !spec.nonce || !Array.isArray(spec.methods) ||
        spec.methods.length > 50 || new Set(spec.methods.map(m => m.id)).size !== spec.methods.length ||
        spec.methods.some(m => !m || typeof m.id !== 'string' || typeof m.name !== 'string' ||
          typeof m.file !== 'string' || !path.isAbsolute(m.file) || fs.realpathSync(m.file) !== m.file ||
          !Number.isSafeInteger(m.offset) || m.offset < 0 || !Number.isSafeInteger(m.line) || m.line < 1 ||
          typeof m.digest !== 'string' || !/^[a-f0-9]{64}$/.test(m.digest) || digest(m.file) !== m.digest)) {
      throw Error('invalid method specification')
    }
    // Precise coverage 与用户已有的覆盖收集共用 V8 计数器，不能重置或消费用户数据。
    const coverageFlag = /^--(?:experimental-)?test-coverage(?:=|$)/
    const userV8Cov = process.env.NODE_V8_COVERAGE && process.env.NODE_V8_COVERAGE !== process.env.E2E_GATE_OWN_CHILD_COV
    if (userV8Cov || process.execArgv.some(arg => coverageFlag.test(arg)) ||
        /(?:^|\s)--(?:experimental-)?test-coverage(?:=|\s|$)/.test(process.env.NODE_OPTIONS || '')) {
      issue = 'existing-coverage'
      throw Error('coverage collection already configured')
    }
    const { Session } = require('node:inspector')
    const { createHook } = require('node:async_hooks')
    const methods = spec.methods.map(m => ({ ...m, calls: 0 }))
    const resources = new Map(), stack = [], files = new Map()
    const parsedScripts = new Map(), trustedScripts = new Set()
    let owner = null, counting = false, sawTest = false

    const stop = error => {
      issue ||= error?.message === 'asynchronous-inspector-callback'
        ? 'asynchronous-inspector-callback'
        : error?.message?.startsWith('untrusted-script-') ? error.message : 'incomplete-method-probe'
      hook?.disable()
      write(false)
      disconnect()
    }
    const active = test => test?.constructor?.name === 'Test' && !!test.parent &&
      test.finished === false && test.startTime != null && test.endTime === null
    const take = () => {
      const coverage = post('Profiler.takePreciseCoverage')
      if (!Array.isArray(coverage?.result)) throw Error('invalid method coverage')
      if (!counting) return // 清空非测试片段的计数，禁止把 collection 的调用计入。
      for (const script of coverage.result) {
        if (typeof script.url !== 'string' || !script.url.startsWith('file:')) continue
        if (!files.has(script.url)) {
          let file = null
          try { file = fs.realpathSync(fileURLToPath(script.url)) } catch { /* 非本地脚本 */ }
          files.set(script.url, file)
        }
        const targets = methods.filter(m => m.file === files.get(script.url))
        if (!targets.length) continue
        // Coverage carries a caller-selected URL: vm.Script({ filename }), eval
        // sourceURL, or an isolated vm module can impersonate a real source file.
        // Require Debugger's actual parsed script identity and exact on-disk source.
        // For CJS, accept only Node's native loader compilation, not a vm clone
        // in the default context. An unsupported origin fails closed.
        if (!trustedScripts.has(script.scriptId)) {
          const parsed = parsedScripts.get(script.scriptId)
          const loader = parsed?.stackTrace?.callFrames?.[0]?.url === 'node:internal/modules/cjs/loader'
          const normalOrigin = parsed?.isModule === true || (parsed?.isModule === false && loader)
          if (parsed?.url !== script.url || parsed?.executionContextAuxData?.isDefault !== true ||
              parsed?.hasSourceURL !== false || !normalOrigin ||
              targets.some(m => m.file.endsWith('.mjs') && parsed.isModule !== true ||
                m.file.endsWith('.cjs') && parsed.isModule !== false)) {
            throw Error('untrusted-script-origin')
          }
          const content = post('Debugger.getScriptSource', { scriptId: script.scriptId })?.scriptSource
          if (typeof content !== 'string' || targets.some(m =>
            createHash('sha256').update(content).digest('hex') !== m.digest)) {
            throw Error('untrusted-script-source')
          }
          trustedScripts.add(script.scriptId)
        }
        if (!Array.isArray(script.functions)) throw Error('invalid function coverage')
        for (const fn of script.functions) {
          const range = fn.ranges?.[0]
          for (const method of targets) {
            if (fn.functionName !== method.name || range?.startOffset !== method.offset) continue
            if (!Number.isSafeInteger(range.count) || range.count < 0 ||
                !Number.isSafeInteger(method.calls + range.count)) throw Error('invalid function count')
            method.calls += range.count
          }
        }
      }
    }
    const switchTo = next => {
      const enabled = active(next)
      if (enabled !== counting) {
        take()
        counting = enabled
      }
      owner = next
    }
    const scope = entry => {
      if (entry?.type !== 'Test') return entry?.owner || null
      const resource = entry.resource
      const type = resource?.constructor?.name
      // init 早于对象字段初始化，必须在 before 中识别实际资源。
      // RootTest、Suite 和 TestHook 都不能使 collection 或其他代码继承测试身份。
      if (!['Test', 'Suite', 'TestHook'].includes(type) || typeof resource.name !== 'string' ||
          typeof resource.finished !== 'boolean' || !('startTime' in resource) || !('endTime' in resource)) {
        issue = 'unsupported-node-test-resource'
        throw Error(issue)
      }
      return type === 'Test' && resource.parent ? resource : null
    }

    session = new Session()
    session.connect()
    session.on('Debugger.scriptParsed', event => {
      const item = event?.params
      if (typeof item?.scriptId === 'string') parsedScripts.set(item.scriptId, item)
    })
    post('Debugger.enable')
    post('Profiler.enable')
    post('Profiler.startPreciseCoverage', { callCount: true, detailed: true })
    hook = createHook({
      init(id, type, trigger, resource) {
        if (processing || finished) return
        try {
          // 继承当前执行上下文，不能沿 trigger 链继承：模块 await 测试创建的
          // Promise 仍是 collection，测试 await 模块创建的 Promise 仍是测试。
          if (type === 'Test') sawTest = true
          if (type === 'Test' || owner) {
            if (resources.size >= 100000) throw Error('too many async resources')
            resources.set(id, { type, resource: type === 'Test' ? resource : null, owner })
          }
        } catch (error) { processing = true; stop(error); processing = false }
      },
      before(id) {
        if (processing || finished) return
        processing = true
        try {
          stack.push({ id, owner })
          switchTo(scope(resources.get(id)))
        } catch (error) { stop(error) }
        finally { processing = false }
      },
      after(id) {
        if (processing || finished) return
        processing = true
        try {
          const prior = stack.pop()
          // 加载探针前已开始的非测试片段可能只有 after；它不能贡献方法证据。
          if (!prior && !counting) { owner = null; return }
          if (!prior || prior.id !== id) throw Error('unbalanced async scope')
          switchTo(prior.owner)
        } catch (error) { stop(error) }
        finally { processing = false }
      },
      destroy(id) { if (!processing) resources.delete(id) },
    })
    hook.enable()
    // root after 可以早于顶层 await 后新注册的测试，必须到工作进程结束才封存。
    process.once('exit', () => {
      if (finished) return
      hook.disable()
      processing = true
      try {
        if (counting || !sawTest || spec.methods.some(m => digest(m.file) !== m.digest)) {
          throw Error('incomplete method coverage')
        }
        take()
        post('Profiler.stopPreciseCoverage')
        write(true, methods)
      } catch (error) { stop(error) }
      finally { disconnect() }
    })
  } catch {
    hook?.disable()
    write(false)
    disconnect()
  }
}
