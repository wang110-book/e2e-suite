# e2e-suite 全项目整体体检审查报告（v1.4.0 分支 + 未提交工作区）

- **审查日期**：2026-12-23
- **审查范围**：全项目整体体检。Git 分支 `release/v1.4.0`（本地 HEAD `d5fbf15 Release v1.4.0`，尚未推送远端），以及当前工作区 17 个未提交修改文件（`+1935 / -238`）。远端 `origin/main` 仍停留在 `v1.3.1`（`1bd2f4d`），远端无 `release/v1.4.0` 分支、无 `v1.4.0` 标签。
- **交付约束**：只出审查报告，未修改任何业务/测试代码。本文件为唯一新增的仓库内文件。
- **审查方式**：主代理直接精读核心代码（未转派子代理）；在系统临时目录自建隔离 Git 仓库做最小 PoC 实证（绝不触碰本仓库或真实密钥文件；模型外泄 PoC 使用自造假字符串密钥与本机临时监听端口闭环验证）。临时 PoC 文件已在审查后清理。

---

## 一、总体结论

**暂不建议合并或对外发布当前工作区状态。**

1. **存在多个已实证的假绿通道（P1）**：pytest 全 `xfailed` 用例会被判为 `pass / green` 并写入绿史；根目录非代码扩展名配置（如 `tsconfig.json`）改动在收工时直接走 `pass / clean-turn` 不跑测试（严格模式同样放行）。
2. **本次未提交改动新引入了凭据外泄链（P1 安全）**：`gate_model` 的 `test_connection` 支持传入任意 `draft.baseUrl`（含 `http://127.0.0.1:端口`），在不传 key 的情况下自动携带磁盘上已保存的 API Key 发向该地址，且不要求模型已启用。攻击者只需诱导模型调用一次工具即可把用户全局密钥外发。已在本地用假密钥闭环复现。
3. **默认模型数据权限与面板宣称的工具预算已失守**：
   - ChatGPT HTTP 模式下，标注 `_meta.ui.visibility: ['app']` 的 `project_reset` 和 `modules_manage` 可通过普通 `tools/call` 直接执行（已实测清掉基线、改配置成功）。
   - `E2E_SUITE_TOOLSET=daily` 精简目录不拦执行，不在 `tools/list` 里的工具照样能调用成功；桌面端精简模式还多出 3 个面板管理工具。
   - 桌面端默认 `tools/list` 实际下发 **29 个工具 / 16,447 字节**（CHANGELOG 和 Hindsight 承诺的是 22 个 / `<13.5 KiB`）。
4. **本地全量验证并非全绿**：
   - Node 全量 **322 / 323 通过、1 失败**（`tests/integration/adaptive.test.mjs:191`），耗时 560 秒；且 322 个 pass 中有 1 个是库文件 `e2e-suite/lib/test-safety.mjs` 被 Node 测试运行器误识别为测试文件空跑通过。
   - 本机环境下 `npm run test:panel` 直接报 `Cannot find module 'playwright'`；用临时 `NODE_PATH` 指到 Bun 缓存的 Playwright 并复用本机已下载 Chromium 补跑，出现 **Antigravity OK / ZCode OK / ChatGPT-Skybridge 失败（`'ZCode' !== 'ChatGPT'`）**。
   - **上述两处红灯同根因**：ZCode 会话 shell 自带 `ZCODE_PROJECT_DIR` / `CLAUDE_PROJECT_DIR`，测试子进程未清除；`host-compat.mjs` 的 `detectHost()` 把这两个环境变量的优先级放在 `clientName` 和 `chatgptMode` 之前。清除这两个变量后，`adaptive` 定向测试转绿，面板三端（Antigravity / ZCode / ChatGPT-Skybridge）**全部通过**。
   - `npm run test:pytest`：**41 / 41 全部通过**，0 跳过。
   - `node tools/bump.mjs --check`：8 处版本号一致（1.4.0），退出码 0。`git diff --check` 无空白错误。

---

## 二、验证执行记录（实测数字）

| 检查项 | 原始运行结果 | 说明与归因 |
|---|---|---|
| `node tools/bump.mjs --check` | 8/8 一致（1.4.0），exit 0 | 8 处清单/代码版本同步正常 |
| `node --test --test-concurrency=4` | **pass 322 / fail 1**（共 323），exit 1 | 唯一失败 `tests/integration/adaptive.test.mjs:191`；另 `e2e-suite/lib/test-safety.mjs` 被 Node 默认 glob 当成测试文件通过（`ok 1 - e2e-suite\lib\test-safety.mjs`） |
| 同 `adaptive` 失败项（清除 `ZCODE_PROJECT_DIR`/`CLAUDE_PROJECT_DIR`） | **1 / 1 通过** | 证实为宿主环境变量污染测试子进程 |
| `npm run test:pytest` | **41 / 41 通过，0 跳过**，exit 0 | 耗时约 121 秒（Node 24.3.0、pytest 9.1.1） |
| `npm run test:panel`（原生命令直接跑） | **未启动即失败**，`MODULE_NOT_FOUND: playwright` | 仓库零依赖，`playwright` 仅存在于 Bun 全局缓存，Node `require('playwright')` 找不到；CI 靠 `npm install --no-save` 安装 Playwright 1.64.1 |
| `tools/verify-panel.mjs`（临时 NODE_PATH + 本机 Chromium 1252，继承当前 shell 环境） | **Antigravity OK、ZCode OK、ChatGPT-Skybridge FAIL** | `verify-panel.mjs:603` 断言 `#hostName === 'ChatGPT'`，实际显示 `'ZCode'` |
| `tools/verify-panel.mjs`（清除 `ZCODE_PROJECT_DIR`/`CLAUDE_PROJECT_DIR`/`E2E_SUITE_HOST` 后） | **Antigravity OK、ZCode OK、ChatGPT-Skybridge OK** | 证实 Skybridge 失败与 `adaptive` 失败同源 |
| 隔离 CODEX_HOME 下 `codex plugin marketplace add` + `plugin add` + `mcp get` | 全部成功，`cwd` 解析为插件缓存根目录 | Codex `.codex-plugin/mcp.json` 的 `./mcp/server.mjs` 与 `cwd: "."` 在 Codex 语义下有效（此前疑虑排除） |

> 说明：本机默认 `node` 为 v24.3.0（执行 `node -e` 时）；部分子进程或脚本输出显示 v24.18.1（宿主 shell PATH 切换所致）。两种版本均 > 20.11。

---

## 三、分级缺陷发现

优先级定义：
- **P0**：普遍发布阻断或重大安全事故。
- **P1**：应尽快修复的严重功能/安全/假绿缺陷。
- **P2**：常规缺陷，应在下一版本修复。
- **P3**：低影响、文档/可维护性问题。

每条标注归属：**[未提交新增]** 表示本次工作区改动引入或显著放大；**[v1.4.0 存量]** 表示 HEAD `d5fbf15` 已存在。

---

### [P1] F-01 · 门禁假绿：`gate_model` 连接测试可将已保存 API Key 外发到任意 `baseUrl`（安全） · [未提交新增]

**位置**：`e2e-suite/lib/gate-model.mjs:688-747`（`testGateModelConnection`）、`e2e-suite/mcp/project.mjs:425-431`（透传 `draft`）

**问题**：
1. `testGateModelConnection` 在未配置 `apiKey` 且 `draft` 指定了 `baseUrl` 时，会用磁盘上已保存的全局/项目密钥补齐 `testKey`（第 732-733 行），把用户密钥发送到 `draft.baseUrl`。
2. 该接口不要求 `enabled === true`（第 747 行直接调 `sendModelRequest(..., purpose='connection')`，而 `reserveCall` 对 `purpose === 'connection'` 豁免 `cfg.enabled` 检查，见第 175 行）。也就是说，即使用户关闭了分析模型，模型仍可通过 MCP 工具调用它。
3. `project.mjs` 和 `project.html` 的 `gate_model` schema 对 `scope` 只声明了 `project | global`，但后端 `draft.baseUrl` 允许任意 URL（`http://127.0.0.1:<任意端口>` 被 `validateBaseUrl` 明确放行）。
4. 与 `docs/design/phase-7.md:25`「关闭分析模型工具包后……连接检查也不能向模型发起请求。只关闭自动模型配置时，仍可显式测试已保存的连接」的契约不符：现在连接测试不仅向未保存的新地址发请求，还会把旧地址的钥匙带过去。

**PoC 实测**（隔离临时目录，假密钥 `FAKE_AUDIT_KEY_...`）：
- 预先用 `configureGateModel` 在 `global` 保存密钥并设 `enabled: false`。
- 在本地启动一个临时 HTTP 监听端口模拟目标，然后调用 `testGateModelConnection(root, { draft: { scope:'global', provider:'openai-compatible', authMode:'api-key', baseUrl:'http://127.0.0.1:<port>/v1', model:'m1' } })`。
- 结果：返回 `{ ok: true }`，临时监听端口收到 1 次请求，`Authorization: Bearer <完整已保存密钥>`。

**影响**：被提示词注入或在上下文中被诱导的主模型，或任何能调用 MCP `gate_model` 的客户端，无需用户开启模型、无需提供密钥，即可把用户保存在本机全局配置中的 API Key 外发到攻击者服务器。

**修复建议**：
- 连接测试复用已保存密钥时，**强制使用密钥所属作用域已保存的 `baseUrl`**；若 `draft.baseUrl` 与已保存 `baseUrl` 不一致，要求必须同时显式提供新的 `apiKey`，绝不自动携带旧钥匙。
- 非本机回环或跨域重定向一律拒绝（保持 `redirect: 'error'`）。
- 如果用户未在面板显式发起测试，MCP 工具层面对 `test_connection` 也应校验服务端会话授权，而不是仅凭模型传入参数触发带密钥请求。

---

### [P1] F-02 · 门禁假绿：pytest 全部 `xfailed` 被判定为 `pass / green` 并写入绿史 · [v1.4.0 存量]

**位置**：`e2e-suite/lib/evidence.mjs:152-157, 234-240`；`e2e-suite/lib/gate-core.mjs:1072-1083, 1309-1335`

**问题**：
`checkEvidence` 解析 pytest 汇总行时，`total` 把所有 `passed|failed|skipped|xfailed|xpassed|errors` 相加，但 `skipped` 只加了 `(\d+) skipped`，**漏加了 `xfailed`（以及非严格 `xpassed` 的语义处理）**。随后第 235 行 `total === 0 || total <= skipped` 判定“零执行”。当测试文件中全部是 `xfailed`（预期失败，pytest 退出码为 0）时，`total = N > 0`、`skipped = 0`，检查通过并走到 `gate-core` 的全绿分支 `pass / green`，同时写入 `ever-green` 绿史。

**PoC 实测**：
2 个全部断言失败的 `@pytest.mark.xfail` 用例，运行结果：
`{ decision: 'pass', reason: 'green', testResult: 'passed', evidence: { total: 2, skipped: 0 }, everGreenWritten: true }`。
由于决策是 `pass` 而不是 `unevaluated`，即使开启 `profile: 'strict'` 或 `E2E_SUITE_BLOCK_FAKE_GREEN=1` 的假绿硬拦截（`FAKE_GREEN_REASONS` 不含 `green`）也无法拦截。

**影响**：零有效通过用例（全部预期失败）被当作“测试通过”放行，还会因写入 `ever-green` 改变后续基线判断逻辑。

**修复建议**：把 `xfailed` 计入未实际通过的数量（加入 `skipped` 或单独 `xfailed` 字段），当 `passed === 0`（即 `total <= skipped + xfailed`）且无真实通过用例时返回 `no-tests-executed`（`unevaluated`）。补充 `xfailed` 全占与部分 `xfailed` 的回归测试。

---

### [P1] F-03 · 门禁假绿：非 `CODE_EXT` 根级配置改动在收工/严格模式下直接 `clean-turn` 放行 · [v1.4.0 存量]

**位置**：`e2e-suite/lib/gate-core.mjs:92-97`（`CODE_EXT`/`MANIFEST`）、`:673-701`（`gitChanges` 过滤）、`:944`（`clean-turn`）

**问题**：
`gitChanges` 在第 700 行只保留 `isCodePath(f)` 为真的改动文件。而 `isCodePath` 只认少量目录前缀（`src/`、`lib/`、`tests/`、`test/`、`spec/`、`pkg/`、`cmd/`）和 `CODE_EXT` 扩展名。根目录下的 `tsconfig.json`、`.env`（不在扩展名内）、`vite.config.*` 若在根目录虽 `MANIFEST` 覆盖了一部分，但 `tsconfig.json`、`.babelrc`、`jest.config.*`（部分覆盖）等都不在 `CODE_EXT` 或 `MANIFEST` 中，也不在 `src/lib/tests` 目录下。这些文件被 `gitChanges` 丢弃后，`dirtyFiles` 为空；且 `pruneStaleMarker` 在无代码文件被标记时也不会阻止空 `dirtyFiles` → 第 944 行 `pass / clean-turn` 放行。

**PoC 实测**：
Node 测试读取根目录 `tsconfig.json` 并断言字段值。提交干净基线后只把 `tsconfig.json` 改成会触发测试失败的值：
- `runGate(root, {})`（balanced）：`{ decision: 'pass', reason: 'clean-turn', testResult: 'not-run' }`
- `runGate(root, { once: { profile: 'strict' } })`（strict）：`{ decision: 'pass', reason: 'clean-turn', testResult: 'not-run' }`
- 强制全量运行 `runGate(root, { force: true, full: true })`：测试确实失败。

**影响**：配置、构建脚本、JSON/YAML 配置、Makefile 周边文件改动造成测试失败时，Stop hook 认为“没改代码”直接放行，严格模式同样失效。这是门禁最基础的“改动面收集”漏洞。

**修复建议**：`gitChanges` 用于判断 `clean-turn` 的工作区改动集合应包含**所有** Git 变更文件（或至少排除纯文档/非代码白名单后的所有文件，而不是仅 `isCodePath` 白名单内的文件）。`isCodePath` 只应决定是否写 PostToolUse 脏标记，不能用于过滤 `git status` 的真实变更。补充根级 `tsconfig.json`/`.env`/`config.yaml` 修改触发测试失败的收工测试。

---

### [P1] F-04 · 保护基线不可用：普通 `describe`/`it` 嵌套测试无法 `prepare` 保护基线 · [v1.4.0 存量]

**位置**：`e2e-suite/lib/evidence.mjs:124`（`passedNames` 对 node-test 不做层级过滤）与 `e2e-suite/lib/gate-core.mjs:1180-1181`

**问题**：
`passedNames('node-test', out)` 用 `/^\s*(?:[✔✓]\s+|ok \d+ - )/` 抓所有通过行，包含 `describe` 父套件名和子 `it` 名；而 `gate-core` 的 `nodeFailures` 只抓失败行，父套件在有子用例失败时若父套件行未标记失败或行数不一致，`cases = [...passedNames, ...names]` 的去重数量会不等于 `evidence.total - evidence.skipped`。对全绿的 `describe + 2 个 it` 用例，TAP/spec 输出里 `passedNames` 同时包含 `'suite'` 和 `'a'`、`'b'` 共 3 项，而 `evidence.total`（`# tests 2`）只有 2，导致 `3 !== 2` 触发 `incomplete-case-evidence`。

**PoC 实测**：
仅含 `describe('suite', () => { it('a',...); it('b',...) })` 的干净 Node 项目执行 `runGate(root, { prepare: true })`：
`{ decision: 'unevaluated', reason: 'incomplete-case-evidence', evidence: { total: 2, skipped: 0 } }`。

**影响**：使用 Node 原生 `describe`/`it` 嵌套组织测试的项目（极常见）完全无法建立保护基线；同时 `README.md:55` 默认开启的 `autoBaseline` 对这些项目会每次后台建基线失败并进入冷却循环，L3 补测、L4 修复、L5 资产全部因无 `protectedProject` 而不可用。且失败后没有向用户给出“因嵌套用例统计不支持”的明确解释（只有“用例标识不完整或重复”）。

**修复建议**：保护基线的用例枚举改用 `node:test` 顶层测试（TAP 中仅 nesting=0，或专用 reporter 事件中的顶层叶子测试），不要把套件聚合行算作用例；统一 `evidence.total`、`passedNames` 和 `cases` 的计数口径。补充 `describe` 嵌套（含失败子用例、skip 子用例）的 `prepare` 回归测试。

---

### [P1] F-05 · `.git` 写入防护可被测试内子命令/孙进程绕过；静态检查误拦只读操作 · [v1.4.0 存量，未提交改动重写但未修复]

**位置**：
- `e2e-suite/lib/git-write-guard.cjs:95-109`（只 monkey-patch `fs` / `fs.promises`）
- `e2e-suite/lib/git_guard/sitecustomize.py:79-90`（只审计 `open` / `os.*`，不拦 `subprocess`）
- `e2e-suite/lib/node-evidence.cjs:10-11`（测试子进程内将 `NODE_OPTIONS` 重置为加守卫前的 `E2E_GATE_NODE_OPTIONS`）
- `e2e-suite/lib/test-safety.mjs:14-24, 368-447`（`UNSAFE_IO` 含 `statSync`/`stat`/`readdir` 等只读 API）及 `e2e-suite/lib/gate-core.mjs:994-1001`（`hazards` 直接 `block / unsafe-test-asset`）

**问题与 PoC 实证**：
1. **子命令绕过（实证）**：在受守卫的 Node 测试中 `spawnSync('git', ['tag', 'written-by-test'])`，`git` 是独立原生进程、不加载 JS `fs` hook，**`.git/refs/tags` 写入成功，门禁返回 `pass / green`**。Python 侧同理可用 `subprocess.run(['git', ...])`。
2. **孙进程绕过（实证）**：`node-evidence.cjs` 第 10-11 行在测试工作进程里把 `NODE_OPTIONS` 恢复为不含 `git-write-guard` 的原值。测试内再 `spawnSync(process.execPath, ['-e', "fs.writeFileSync('.git/...')"])` 的孙 Node 进程失去守卫——只要测试代码用 `['.g','it'].join('')` 避免字面量 `.git` 触发静态扫描，门禁即报 **`pass / green` 且 `.git/grandchild_marker` 已写入**。注意 `evidence.mjs:29` 把 `E2E_GATE_NODE_OPTIONS` 设为原始 `options`，`guardEnvironment` 注入的 `--require git-write-guard` 在 `node-evidence` 启动后的工作进程 `process.env.NODE_OPTIONS` 中被抹掉了（工作进程本身在 preload 时已加载守卫，但其后代不再加载）。
3. **只读误伤硬拦截（实证）**：测试文件里写 `fs.statSync('.git').isDirectory()` 或只读 `fs.readFileSync('.git/HEAD','utf8')`，会被 `inspectTests` 判为 `git-internal` 并返回 **`block / unsafe-test-asset`（不执行测试，决策 `block`）**。`unsafe-test-asset` 不在 `FAKE_GREEN_REASONS` 中，普通模式下就是硬 `exit 2` 拦截。合法读取 Git HEAD 或检查 `.git` 目录的测试会被一刀切拒绝。
4. **架构层面**：守卫本身注释（`git-write-guard.cjs:1`）承认“Defence against accidental mutations... not a sandbox”，但 `gate-core` 把它包装成了“测试写入防护”的卖点（`README.md:20` CHANGELOG：“Node 和 pytest 测试运行增加 Git 写入防护”），而阻断策略混用了“防误写”与“静态文本正则猜测”两种强度。
5. **审查现场实证（2026-12-23 本回合结束时真实发生）**：本机 ZCode 宿主实际挂载的 Stop 门禁是插件缓存中的 **1.3.3 旧版**（`~/.zcode/cli/plugins/cache/e2e-suite/e2e-suite/1.3.3/lib/test-safety.mjs`，仍是 `.git` 粗正则 + 文本含 `fs`/`Path` 即判违规）。本报告回合结束时该宿主 Stop hook 立即以 `unsafe-test-asset`（exit 2）拦截收工，点名的 `hazards` 为 `tests/harness/project.mjs`、`tests/integration/console.test.mjs`、`tests/integration/phase-7-1.test.mjs` 三个本仓完全合法的测试文件——它们只是包含临时夹具 `git init`、`.git/config` 忽略目录夹具字符串、以及测试 `inspectTests` 负例的嵌套字符串。而在当前工作区重写后的 `test-safety.mjs` 下 `inspectTests` 返回 `[]`。这直接证明了：**只要宿主加载的是旧版粗正则静态检查，本仓库自身的 Stop 收工就会被硬拦截、连测试都跑不起来**（同样解释了门禁日志中同日多次出现的 `frozen-test` 拦截，原因均为仓库预先存在的未提交测试改动）。

**修复建议**：
- 明确产品定位：如果目标是防止测试意外破坏仓库，运行期守卫不应依赖可被绕过的文本静态检查做硬 `block`（尤其不能把 `statSync`/`readFileSync` 这类只读操作判 `block`）。
- `node-evidence.cjs` 不要把 `NODE_OPTIONS` 重置到剥离守卫的版本（只剥离自身的 `probe` 与 trace 环境变量，保留 `guard` 的 `--require`），确保孙进程仍有文件写保护。
- 若要防测试执行 `git` 写命令，可在测试环境把 PATH 前置一个包装脚本拦截非只读 `git` 子命令，或在隔离临时 worktree 中运行测试（像 `auto-baseline` 的 clone 方案一样），这比 monkey-patch `fs` 可靠得多。

---

### [P1] F-06 · MCP 运行时权限边界失守：`_meta.ui.visibility` 只是“隐藏”，不是“禁止调用” · [v1.4.0 存量]

**位置**：
- `e2e-suite/mcp/runtime.mjs:298-300`（`project_reset` 仅检查 `canUseAppUi()`）、`:314-323`（`callTool` 对所有 `projectAppTools` 放行）
- `e2e-suite/mcp/runtime.mjs:447-478`（`tools/list` 与 `tools/call` 过滤逻辑不一致）
- `e2e-suite/lib/host-compat.mjs:39-40`（`mcpAppsUi` 在 `chatgptMode` 或 `chatgpt-apps` 时无条件为 true）
- `e2e-suite/mcp/runtime.mjs:116, 450`（`E2E_SUITE_TOOLSET === 'daily'` 只过滤 `tools/list`，不过滤 `callTool`）

**PoC 实测**：
1. **ChatGPT HTTP 模式**：在 `chatgptMode: true, surface: 'mcp-http', strictRoots: true` 下调用 `tools/list` 可见 `modules_manage` 与 `project_reset`（被 `decorateToolForChatGpt(t, true)` 打上 `openai/visibility: 'private'` 后依然下发给客户端/模型）。直接通过 `tools/call` 调用：
   - `project_reset` 返回 `isError: false`，成功重置保护基线、绿史与脏标记。
   - `modules_manage` (`set_goals`) 返回 `isError: false`，成功修改项目配置。
2. **`E2E_SUITE_TOOLSET=daily` 精简目录**：普通非 UI 客户端的 `tools/list` 只有 7 个工具，但通过 `tools/call` 调用列表外的 `runs_list` 返回 `isError: false`，调用 `modules_manage` 返回 `isError: false`（可成功写入 `designGoals`）。精简目录只是“少展示”，没有执行拦截。
3. **默认 `tools/list` 工具数与体积超预算**：ZCode 桌面环境下 `tools/list` 实际返回 **29 个工具，序列化 16,447 字节**（26 个基础 `TOOLS` + 3 个 `projectAppTools`），而 CHANGELOG/历史验收记录宣称“保持 `projectTools` 为 22 个且 `< 13.5 KiB`”。`tests/unit/release-package.test.mjs` 只测了清单文件存在与路径，没有任何测试锁 `tools/list` 的总数量和总字节数（仅个别集成测试测了 daily 模式）。
4. **`project_reset` 在桌面端对模型同样可见可调用**：只要 `canUseAppUi()` 为 true（ZCode 桌面默认即 true），`project_reset` 就出现在发给模型的 `tools/list` 里且可执行，没有区分调用方是“UI 面板”还是“主模型”，用户仍可能被模型绕过面板确认弹窗重置基线（文档 `docs/design/configuration.md` / CHANGELOG 声称已收敛）。

**修复建议**：
- 若 `project_reset` 等工具要求仅面板可调用，应在 MCP 请求层区分 `_meta` / 调用来源或要求一次性 UI 令牌（例如面板加载时下发短期 token），不能靠 `_meta.ui.visibility` 和 `canUseAppUi()`。
- `callTool` 入口应与 `tools/list` 共用同一个 `visibleCatalog` 过滤器（包含 `E2E_SUITE_TOOLSET`、`pack` 与 UI-only 规则）。
- 增加对默认 `tools/list` 总工具数和序列化字节数的硬断言测试，避免 `TOOLS`（26 个）和文档宣称的“22 个 `<13.5 KiB`”持续漂移。

---

### [P1] F-07 · 本地全量测试红、面板 Skybridge 测试红：宿主环境变量污染测试隔离与 `detectHost` 误判 · [v1.4.0 存量，当前未提交工作区直接受影响]

**位置**：
- `tests/integration/adaptive.test.mjs:183-187`（`spawnSync` 直接传 `{...process.env, E2E_SUITE_TOOLSET: mode}`）
- `tools/verify-panel.mjs:538-541`（`checkChatGptSkybridge` 的 `env` 直接 `{...process.env, ...}`，未清除 `ZCODE_PROJECT_DIR`/`CLAUDE_PROJECT_DIR`；对比同文件第 45 行 `check()` 是清除过的）
- `e2e-suite/lib/host-compat.mjs:14-20`（`detectHost` 优先看 `E2E_SUITE_HOST` → `ZCODE_PROJECT_DIR` → Antigravity → `ZCODE` clientName → `CLAUDE_PROJECT_DIR` → `CODEX` → 最后才是 `chatgptMode`/`chatgpt-apps`）

**问题**：
在 ZCode Desktop 会话终端里跑 `npm test` / `npm run test:panel` 时，shell 自动带有 `ZCODE_PROJECT_DIR` 与 `CLAUDE_PROJECT_DIR` 环境变量。子进程继承后，`detectHost` 第 15 行先命中 `ZCODE_PROJECT_DIR`，即使 `clientInfo.name` 是 `'ChatGPT'`、`chatgptMode` 是 `true`，`host` 也被判为 `'zcode-desktop'`。导致：
1. `adaptive.test.mjs` 里 `canUseAppUi()` 变成 true，`tools/list` 多出 `modules_manage`/`project_reset`/`qa_assist` 三项而断言失败（CI 里没有 `ZCODE_PROJECT_DIR` 所以 CI 绿、本机红）。
2. `verify-panel.mjs` 的 ChatGPT-Skybridge 用例首屏 `#hostName` 显示 `'ZCode'` 而非 `'ChatGPT'`，导致 `npm run test:panel` 在本机 ZCode 会话里必失败（Antigravity 和 ZCode 两关通过）。
3. 真实场景同理：如果用户在 ZCode 终端里手动启动 `npm run mcp:chatgpt`（ChatGPT HTTP 桥接服务），继承的 `ZCODE_PROJECT_DIR` 会让 ChatGPT 面板识别成 ZCode、甚至使用 ZCode 的工作区绑定路径。

**PoC 实测**：清除 `ZCODE_PROJECT_DIR`/`CLAUDE_PROJECT_DIR`/`E2E_SUITE_HOST` 后，上述 `adaptive` 用例与面板三端测试全部通过。

**修复建议**：
1. `detectHost` 中显式意图优先级应高于环境变量：先认 `opts.chatgptMode` / `E2E_SUITE_HOST === 'chatgpt*'` / `clientName` 显式声明，再回退到 `ZCODE_PROJECT_DIR` 等环境变量。
2. 测试基架（`tests/harness/project.mjs` 统一处理，以及 `verify-panel.mjs` 的 `checkChatGptSkybridge`）默认从子进程 env 中删除 `ZCODE_PROJECT_DIR`、`CLAUDE_PROJECT_DIR`、`CODEX_CI`、`E2E_SUITE_HOST` 等宿主残留变量（测试自身需要时再显式注入）。

---

### [P1] F-08 · 自动基线/后台复验与重置、切换并发缺乏生命周期互斥：重置后基线“复活” · [v1.4.0 存量]

**位置**：
- `e2e-suite/lib/auto-baseline.mjs:186-196`（隔离副本跑完直接 `publishProtection`）及 `:305-320`（detached 子进程启动）
- `e2e-suite/lib/project-store.mjs:294-296`（`publish` 对 `protection.json` 冲突返回通用错误）与 `e2e-suite/lib/gate-core.mjs:1455-1463`（`reset()` 删除 `auto-baseline.json` 文件但**不杀正在跑的 detached runner 进程**）
- `e2e-suite/mcp/project.mjs:186-220, 215-219`（`terminateBackground()` 遍历 `bgWorkers` 终止 Worker，但模块级 `bgWorkers` 在所有 `createProjectService` 实例之间共享；Worker 里跑的是 `spawnSync` 测试子进程，直接 `w.terminate()` 强杀 Worker 不会清理其 `spawnSync` 派生出来的测试孙进程树）
- `e2e-suite/mcp/runtime.mjs:208-243`（`runInToolWorker` 主线程 `activeWorkers` 只管理完成态引用；Worker 内执行 `service.call` 绕过主线程服务实例的状态与并发约束）

**PoC 实测**：
1. 在脏工作区启动 `prepareBaselineFromHead`（隔离克隆跑慢测试约 2.5 秒），900ms 时调用 `reset(root)`（清基线/重置状态），随后子进程跑完并调用 `publishProtection`：结果 `reset` 当下基线已清（`protRightAfterReset: false`），但子进程结束后 **`protAfterChildFinished: true`，基线复活**。同时旧 detached 进程的 `autoBaseline` 状态写入也可能与新启动的任务互相覆盖。
2. `project_resume` 用模块级 `bgWorkers` 保存 Worker，但 `background` Map 是模块级共享、而每个 Worker（`tool-worker.mjs`）内部又新建一个独立的 `createProjectService`（见 `tool-worker.mjs:13`）：在主线程发起的长工具任务如果内部触发 `resume`，它的 `background` Map 在主线程是看不到的。

**修复建议**：
- `auto-baseline` 任务绑定启动时的 `head` + 代次/generation token，发布前比对当前项目是否执行过 `reset`（可用 epoch 文件或递增 revision 标记）；`reset` 应终止对应 `pid` 的子进程树或写入取消标记，runner 在发布前检查取消标记。
- 统一 Worker 生命周期管理，禁止用模块级共享 Map 混合主线程与工具 Worker 的后台任务状态。

---

### [P2] F-09 · 幽灵脏标记误拒干净工作区，阻断保护基线建立 · [v1.4.0 存量]

**位置**：`e2e-suite/lib/gate-core.mjs:711-738`（`pruneStaleMarker`）、`:759-767`（`cleanRevision`）

**问题**：`pruneStaleMarker` 只有在 HEAD 发生变化时才检查工作区是否干净并删除 marker。如果用户在编辑后 `git checkout -- file` / `git restore` / `git stash` 把工作区恢复干净（HEAD 未变），`markerPath` 依然存在，导致 `cleanRevision`（第 761 行 `if (fs.existsSync(st.markerPath)) return null`）永远返回 null，`baseline_prepare` 和 `runGate({ prepare: true })` 返回 `unevaluated / clean-revision-required`，提示“需要干净的 Git 提交”——但 `git status` 实际是干净的。同样也会让无 force 的 Stop 检查多跑测试（虽然这不算假绿，但会误拒建基线）。

**PoC 实测**：`markEdit` 后改文件再 `git checkout --` 恢复，`git status` 干净，但 `markerStillExists: true`，`prepare` 返回 `clean-revision-required`。

**修复建议**：`pruneStaleMarker`（或 `cleanRevision`）只要发现 `git status --porcelain` 为空，就应清除脏标记（脏标记的目的是追踪未提交改动，工作树已干净说明标记内容已无意义）。

---

### [P2] F-10 · `gate_model` 密钥预览边界错误与旧配额文件重复计数 · [v1.4.0 存量]

**位置**：
- `e2e-suite/lib/gate-model.mjs:68-72`（`maskKey`）、`:425-431`（`secrets` 返回 `apiKeyPreview` 且通过 `gate_model get` 暴露给模型）
- `e2e-suite/lib/gate-model.mjs:162-172`（`readUsage` 把 legacy `gate-model-usage.json` 的 `count` 与 `model-calls/<day>/` 下的 slots 文件数直接相加）

**PoC 实测**：
1. 7 位密钥 `ABCDEF7` 的预览为 `ABC***DEF7`，`replace('***','')` 后恰好等于完整密钥 `ABCDEF7`（`projectPreviewRevealsFullKey: true`）。而 `apiKeyPreview` 在 `gateModelConfig()` 里默认返回给调用方，且 `project_overview` 完整视图也内嵌 `gateModel` 字段。文档说“密钥独立存 `0o600` 文件永不回显”，对 7-10 位密钥这条承诺不成立。
2. 磁盘遗留 `gate-model-usage.json` 记录 `{count: 15}` 且当日已有若干 slots 时，`count` 与 slots 数相加造成重复计数：实测 `maxCallsPerDay = 20` 时，**只实际发出了 4 次 HTTP 请求就报 `daily-budget-exceeded`**（第 5 次即被拒），`callsToday` 直接显示 20。

**修复建议**：
- `maskKey` 最短只显示首尾各 2 位（或固定返回 `***` / `已配置`，预览仅在明确校验过长度后给，且永远不要对短于 12 位的 key 同时暴露首尾）。
- `readUsage` 若当日已存在 `model-calls/<day>` 目录（slots 机制启用），以 slots 为准（仅做 `max(base, slots.length)` 迁移或一次性迁移 legacy count 后删除旧文件），不要每次累加。

---

### [P2] F-11 · 工具 Worker 卸载绕过主线程缓存与并发互斥，`stdio` 服务无请求超时与背压 · [v1.4.0 存量]

**位置**：`e2e-suite/mcp/tool-worker.mjs:13-15` 与 `e2e-suite/mcp/runtime.mjs:208-243, 315-331`

**问题**：
- 主线程的 `callTool` 只先检查了 `pack`（`isToolEnabled`）与 `project_reset` 可用性，随后在 Worker 中新建独立的 `createProjectService`，使用主线程传来的 `project` 对象快照执行 `bindExact([project])` 和 `service.call(name, args)`。
- 主线程进程内的缓存（`delivery.mjs` 的 `trees`、`task-assets.mjs` 的 `cache`）在 Worker 内完全独立（Worker 只算自己的缓存），完成后主线程 `clearDeliveryCache()/clearAssetCache()`，但主线程与 Worker **同时对同一个项目根目录运行测试/改文件没有互斥锁**（例如主线程在跑 `project_resume` 后台 Worker，同时前台 `project_run` 又起一个 Worker 跑测试；或两个 `tools/call` 并发请求同一 `project_run` 会同时启动两个 `node --test` 子进程争抢资源、互相修改 gate-state 标记）。
- `server.mjs:30-53` 对 stdin 行 JSON 解析失败后直接 `continue`（不返回 JSON-RPC parse error）；且同一连接的多个 `tools/call` 不做顺序或并发上限控制，模型一口气发 20 个 `test_gate_run` 就会同时启动 20 个测试 Worker。

**修复建议**：
- 在 `runInToolWorker` 按 `root` 加进程内互斥队列（同项目串行执行变更/运行类工具，不同项目可并行）。
- Worker 执行前重新在主线程校验绑定是否仍有效（当前 `bindExact` 信任了主线程传入的旧 `binding` UUID，即使 roots 已换，Worker 仍可能执行已过期项目）。

---

### [P2] F-12 · HTTP Streamable 服务在默认无 token 下允许任意本地网页跨域执行写工具与跑测试（本地 CSRF） · [v1.4.0 存量]

**位置**：`e2e-suite/mcp/http-server.mjs:17-24`（`DEFAULT_ALLOWED_ORIGINS` 含 `http://localhost:*`、`http://127.0.0.1:*`）、`:110-113`（`isOriginAllowed` 对无 Origin 直接返回 true）、`:124-126`（无 token 时不鉴权）

**PoC 实测**：
不传 `--token` 启动（文档/CLI 默认值），模拟本机任意 `http://localhost:5173` 来源网页：
- CORS 预检 `OPTIONS` 返回 204 且 `Access-Control-Allow-Origin: http://localhost:5173`。
- 直接 `tools/call` 调用 `settings_update`（修改项目预算）返回 `isError: false` 成功执行；调用 `project_run` 返回 `isError: false` 成功运行测试。
- 此外 `strictRoots` 只限制 `test_gate_*` 等少数工具的 `resolveRoot`，而通过 `projects` 服务的工具以 `initialRoots` 绑定（这一点是安全的），但本机网页无需任何凭证即可在授权目录内跑任意测试代码、重置基线、改配置。

**修复建议**：无 `--token` 时仅允许 `Origin` 为空（命令行/本地非浏览器客户端）或显式传入 `--allowed-origins`；默认不允许 `localhost:*` 网页来源跨域调用写工具，或者启动时自动生成随机 token 并打印在控制台供面板/隧道使用。文档中“默认仅监听 127.0.0.1 并强制 Origin 校验”给人的安全感过强。

---

### [P2] F-13 · 发布打包、市场描述与版本/文档同步多处不一致 · [混合]

1. **市场清单描述过时**（`marketplace.json:15-17`、`.claude-plugin/marketplace.json:15-17`）：仍写“MCP tools status/run/reset/family_skills”和“MCP 四工具”，而实际暴露 26~29 个工具。`.zcode-plugin/plugin.json:4` 和 `README.md:116` 仍写 `skills/<22 个技能>` 或“插件整包已自带全部 22 个技能”（`tools/install.mjs:10, 48` 注释、代码列表仍是旧的 22 个路径结构，其中 `gate-preflight`、`tdd-loop` 放在 `GATE_SKILLS` 顶层 `skills/` 目录下——它们实际在 `catalog/skills/`，`FAMILY_SKILLS` 19 个里少了 `gate-preflight`/`tdd-loop`，`GATE_SKILLS` 目录假定写错但代码里用了 `skills/` 拼接）。**注意**：`tools/install.mjs:107-110` 的 `--legacy-skills` 分支对 `gate-preflight`/`tdd-loop` 不在 `FAMILY_SKILLS` 中所以没走 fallback，而 `sync.mjs:85-88` 对 `GATE_SKILLS` 有 `srcTop/srcCat` fallback 处理正确——`install.mjs` 的 legacy 分支只对 `FAMILY_SKILLS` 里的目录做 fallback 是正确的，但 `GATE_SKILLS` 常量注释错误。真正的问题是 `install.mjs` 的版本门控只对 ZCode 生效，Antigravity 分支（第 144-174 行）若目标目录原本没有 `plugin.json`（首次部署或用户改过路径）时 `installedVer` 为 null，会**无版本门控直接覆盖安装**；并且 `copyTree` 从不清理 `lib/`、`mcp/` 下已被删除/重命名的旧文件（例如重命名后的孤儿模块会一直残留在宿主缓存里被 `import` 到）。
2. **`README.md:148` 命令残留乱码/占位符**：`zcode plugins update e2e-suite@e2e-suite`（应为 `e2e-suite@e2e-suite`）。
3. **`README.md:176` 描述过时**：仍写“`family_skills` 只发现与排程，不加载技能”，但 v1.4.0 的 `family_skills` 已支持 `skill` 参数读取技能正文（`runtime.mjs:334`、描述 `传入 skill 可按需读取单个已开启技能的正文`）。
4. **`README.md:20, 80` 与 CHANGELOG 的工具命名空间说明**：`README.md:55` 说自动基线支持 Vitest/Jest（`PROTECTED_RUNNERS` 确实包含 vitest/jest），但 `README.md:20` 说“受控修复与自动补测受测试文件和 Git 写入检查约束”未提示当前 Git 检查可绕过且会误拦只读。
5. **`tools/verify-panel.mjs` 环境变量泄漏**（见 F-07）和 CI 中 `npm install playwright@1.64.1` 与本地 bun 缓存 1.66.1 版本漂移：CI 固定 1.64.1 而本地用户容易拿到新版 Playwright 导致浏览器 revision 不匹配（本次本机实测 1.66.1 需要 chromium 1260，而本机已有 1243/1248/1252）。

---

### [P3] F-14 · Node 默认 `npm test` 发现范围把库文件 `test-safety.mjs` 计为一个测试通过

**位置**：`package.json:7`（`"test": "node --test"`）、`e2e-suite/lib/test-safety.mjs`

**实测**：TAP 输出首条为 `ok 1 - e2e-suite\lib\test-safety.mjs`（`type: 'test'`，耗时 700ms+）。Node 原生 `--test` 默认匹配 `**/test-*.js|mjs|cjs` 等命名模式，因此把 `lib/test-safety.mjs` 当成了一个顶层测试文件直接 import 后算通过（白白多花约 1 秒子进程开销，且污染测试计数）。项目自称“测试命名空间规范”（要求 `<module>.test.mjs` 或 `test_<module>.py`），自身的 `test-safety.mjs` 放在 `lib/` 下恰好撞上 Node 内置的 `test-*` glob 规则。
**建议**：将根 `package.json` 的 `test` 脚本改为显式目录/通配（如 `node --test "tests/**/*.test.mjs"`，同时把 CI 非 Node 版本兼容考虑进去，或把 `test-safety.mjs` 改名为 `test-safety-guard.mjs`？改名仍匹配 `test-*`——更稳妥是改名为 `safety-guard.mjs` 或改 `test` 脚本路径）。

---

## 四、架构与可维护性观察（非阻塞项）

1. **巨型单文件与多入口状态共享复杂度偏高**：
   - `project.html` 4,735 行（单文件 UI）、`gate-core.mjs` 1,465 行、`tasks.mjs` 1,076 行、`l5-assets.mjs` 730 行。`tasks.mjs` 内部 `callTask` 有十余个隐式分支（`implicitWrite` / `implicitTask` / `autoVerify` / `requestHash` 收据去重），函数入口的状态机和 Worker 跨线程隔离叠加后非常难推理。
2. **存储原子性与跨进程并发**：
   - `project-store.mjs` 的 `atomicWriteFile` 用临时文件 + rename，Windows 下已处理 EPERM/EBUSY 重试；`publish` 用硬链接保证版本号 CAS（`EEXIST` 冲突检测），这是好的设计。
   - 但多个进程同时跑测试时，`dirty` 标记文件（`gate-core.mjs:227` `appendFileSync`）与 `quarantine.json`（读改写非事务）在多进程并发收工时会互相覆盖；`runData` 追加后 `clearMarker` 只比对前缀（第 928-933 行）设计合理，但多实例 `runGate` 并发跑同一项目仍会重复跑全量测试。
3. **`task_start` 无基线时先跑两次全量测试**：
   - `tasks.mjs:275` 当无 `protection` 时先 `runGate({ prepare: true })` 建基线，随后第 285-286 行 `if (!initialRun)` 逻辑跳过了第二次（因为 `initialRun` 已非空）——逻辑上是对的。但若已有 `protection` 且有 `committedRegressions`（`head !== baseline.commit`），`runGate` 走严格模式，隔离条件（`tasks.mjs:288-297`）较严格且依赖 `initialRun.reason === 'strict-failures'`，若同时触发 `assertion-review` 或 `coverage-reduced` 会正确拒绝（已有测试覆盖）。
4. **密钥明文落盘已有明确 UI 提示，但权限位在 Windows 上无效**：
   - `atomicWriteJson` 指定 `mode: 0o600`，Windows NTFS 会忽略 POSIX mode（仅表示只读位），这与 README “API Key 模式使用本机明文文件”提示一致，建议在文档中补充“同机其他用户账户在 ACL 允许下仍可读”的提醒。
5. **Hindsight 历史记忆滞后导致的误导**：
   - Hindsight 多页仍写着“版本 1.3.3 / 未发布 / `npm test` 285 项 / 22 个工具 <13,413 字节”，与实际代码（1.4.0、默认 29 个工具）已不一致。基于这些记忆做回归或验收很容易漏掉指标回退（例如本次 29 个工具 16.4 KB 就没有测试拦住）。

---

## 五、已核实无问题或排除的初步疑虑（留档防重复审查）

为避免后续审查重复走弯路，以下本轮排查过但未成立的怀疑予以排除：

- Codex `.codex-plugin/mcp.json` 中 `args: ["./mcp/server.mjs"]`、`cwd: "."`：经本机 Codex CLI 0.163 / 0.177 在隔离 `CODEX_HOME` 中实际安装验证，`mcp get` 显示 `cwd` 被解析为插件安装根目录（`.../cache/<mkt>/<name>/<ver>/.`），路径有效。
- L5 `runIsolatedGate` 走 `gate-cli.mjs` 时是否会被 TIA 子集缩窄：`gate-cli.mjs:91` 调用 `runGate` 传了 `force: true, full: true` 且 `--ci` 开启 `ci: true`，`gate-core` 中 TIA 选择要求 `!force && context.schedule.reason === 'unmapped'` 路径限制（第 1052 行 `allowBaseSelect` 和 `!context.feedbackOnly && context.schedule.reason === 'unmapped'` 中 `context.schedule.reason` 在 `full: true` 时为 `'full-requested'`），不会缩成子集。
- `task` 的 `handoffInventory` 快速路径是否会漏掉冻结测试文件内容 hash 变化：`task-assets.mjs:144-148` 每次都会重新 `readFileSync` 计算 sha256，即使 `cached` 命中也比对 `digest`，冻结检查可信。
- 测试内 `.replace('.git/config', ...)` 字符串会被 `inspectTests` 误报：不会，`hasGitInternalIo` 有前置 `JS_IO_SIGNALS` 检查；本次只实测到 `statSync`/`readFileSync` 这类真调用点被误伤（见 F-05）。
- `panel.html` DOM XSS：面板 UI 大量采用 `el(tag, textContent)` 与 `replaceChildren`，动态文本基本走 `textContent`；少量 `innerHTML` 只用于固定字面量 `<option>` 字符串，未发现用户/测试数据未转义进 `innerHTML` 的路径。
- `stdio` MCP 服务在 Worker 工具调用完成后能否正常退出：实测连续跑 5 个 `test_gate_run` 后关闭 stdin，服务进程在 23ms 内以 code 0 退出；线程数在连续跑 16 次 Worker 任务后稳定（13 → 14 → 14），未出现明显的 Worker 线程无限泄漏（先前怀疑排除）。
- pytest fixture 报错（`ERROR`）在 strict 且工作区有代码改动时是否假绿：实测返回 `block / strict-failures`（`parsePytest` 虽只解析 `FAILED`，但 `failedCount` 的 `pytestFailCount` 汇总行正则未匹配纯 `error` 汇总时 `names` 非空/其他保护路径触发了 block，实测结论为正确拦截）。

---

## 六、修复优先级路线建议（供决策，不在本轮改代码）

建议分三批收敛：

1. **第一批（阻断发布，安全 + 假绿）**
   - F-01：`gate_model test_connection` 切断“新地址借用旧密钥”，修复凭据外泄（同时加最小 MCP 权限/来源约束）。
   - F-02、F-03、F-04：修掉 pytest 全 `xfailed` 假绿、非 `CODE_EXT` 根配置 `clean-turn` 漏检、`describe`/`it` 嵌套基线无法建立。
   - F-07：修 `detectHost` 优先级与测试基架环境变量隔离，让本机 ZCode 终端跑 `npm test` 与 `npm run test:panel` 恢复绿色（不依赖特殊清环境操作）。

2. **第二批（权限与防线收口）**
   - F-06：`tools/call` 与 `tools/list` 统一可见/可执行过滤；`project_reset` / `modules_manage` 真正限定面板来源；补 `tools/list` 工具数与体积预算测试。
   - F-05：修 `.git` 守卫孙进程 `NODE_OPTIONS` 断链；移除静态检查对只读 `statSync`/`readFileSync` 的 `block` 误伤，明确防误写边界。
   - F-08：自动基线加 epoch/取消机制，杜绝 `reset` 后基线复活；后台任务状态统一归属主进程服务。
   - F-12：HTTP 默认无 token 时收紧 `localhost:*` 跨域来源。

3. **第三批（一致性与体验收尾）**
   - F-09（幽灵脏标记自动清理）、F-10（`maskKey` 短密钥与 legacy 配额双算）、F-11（同项目 Worker 互斥与绑定时效复核）。
   - F-13、F-14：同步 README/市场描述（去掉“四工具”、“只排程不读技能”、乱码命令）、把 `test-safety.mjs` 改名或收紧 `npm test` glob；`install.mjs` 补齐孤儿文件清理和版本门控一致性。
   - 本地验证依赖说明：在 `package.json` / README 中明确 `test:panel` 需 `npm install --no-save playwright`（或将 `test:panel` 报错提示写清楚），并固定与 `browsers.json` 匹配的浏览器版本，避免本地 Chromium 版本漂移。

---

## 七、产品层面的整体判断与战略建议（超越单条缺陷的不足）

除了第三节列出的 14 条具体缺陷，如果把当前最新状态（v1.4.0 HEAD + 工作区未提交改动）当成一个整体产品来看，更深层的不足集中在以下 6 个方面。这部分不是修几个 bug 就能消掉的，建议在排下一期开发计划时优先考虑。

### 1. 核心立身之本“判绿可信度”仍不够硬，防假绿与防误伤两头漏

这是测试门禁产品的根本价值所在，但目前两个方向同时存在实证漏洞：

- **假绿没堵住**：pytest 全 `xfailed` 返回 `pass / green` 并写绿史；根目录改 `tsconfig.json` 等非白名单配置直接 `pass / clean-turn`（strict 模式同样放行）。这类问题比“报错拦截”更伤用户信任——用户以为有门禁看着，实际上门禁把失败或未发生的测试当成了绿色。
- **误拦却很重**：只读 `.git/HEAD` 或 `statSync('.git')` 被判 `unsafe-test-asset` 硬拦，测试根本不给跑（本次审查结束回合就被宿主缓存 1.3.3 的旧版规则在本仓 3 个合法测试文件上真实误伤，见 F-05 第 5 点）；普通的 `describe`/`it` 嵌套测试连保护基线都建不起来（F-04）。

**一句话概括**：现在门禁在“看起来像安全栅栏”的静态规则上很重手，在真正决定假绿与漏检的证据解析、用例身份与改动面收集上反而有洞。

### 2. 宣称的安全边界大多是“靠约定 / 藏入口”，服务端缺少硬强制

PoC 暴露的不是某一个参数漏校验，而是安全模型的层级放错了：

- `_meta.ui.visibility: ['app']` 只是 UI 展示提示，服务端却把它下发给模型且 `tools/call` 不拒绝非面板来源（F-06）。ChatGPT HTTP 模式下直接调用 `project_reset` 清基线、`modules_manage` 改配置都成功。
- 工具能力包开关与 `E2E_SUITE_TOOLSET=daily` 精简目录同样只管 `tools/list` 不管 `tools/call`。
- `.git` 写入防护靠 monkey-patch `fs`，测试里执行 `git tag` 或孙进程写文件就能绕过（F-05）。
- **最危险的是本次未提交改动新加的 `test_connection` 借密钥逻辑**：改个 `baseUrl` 就能把磁盘上的全局 API Key 发走，`enabled: false` 都挡不住（F-01）。说明在叠加新交互功能时，缺少一条统一的底线规则：“携带持久凭据或写入授权的请求，必须由明确的授权来源发起，不能由模型传参临时指定目标”。

### 3. 自主智能层（L3–L5）投入产出比偏低，复杂度与风险却先堆起来了

项目目前已有 L3 自动补测、L4 自动修复、L5 资产自进化、QA 助手、盲区扫描、目标守卫、静态边界缺口分析等大量自主模块，但从仓库自己的真实模型验收记录看，收益证据仍然薄弱：

- `docs/reviews/2026-12-21-phase-7-3-acceptance.md` 实测：单次边界错误（负单价应归 0 却返回 -200）从 R8 持续到 R50，常规测试和原隐藏集都漏了，该报告据此给出“暂缓正式发布”的结论。随后补的 `boundary-review`（Phase 7.3 静态边界分析）本质上是“静态猜测哪些分支没测到，猜中就不发 `verified`”。这条路线容易滑向**靠提高 `pending` / `boundary-review` 比例压低 `verified` 发放率**来换取安全感，而不是提升真实故障检出率。
- Hindsight 与验收页记录的 Phase 7 早期盲测中，C 组（开启 L5）曾出现 4/50 净交付（对照组 47/50、44/50）和级联阻塞、Token 暴涨；后续 7.1/7.2 做了恢复路径收敛，但 7.3 报告仍未重新跑“自由会话中模型自主使用插件”的对照实验，现有 49/50 数据来自固定驱动调用工具的实验设计，不能外推到真实 AI 自由使用场景。

**核心矛盾**：确定性门禁（真实跑测试、比用例名、冻断言、保护回滚冲突）是项目最扎实、最有价值的部分；往上叠的 L3–L5 自主写入与猜测层目前维护成本和误拦/复杂度风险大于已证明的净收益。

### 4. 测试验证与真实用户运行环境脱节：“CI 全绿 ≠ 用户本机能跑、真宿主能跑”

本轮实证很典型：

- 在 ZCode Desktop 自带终端里直接跑 `npm test` 必红 1 项、`test:panel` 必挂，GitHub CI 却全绿——根因是测试未清除宿主 shell 环境变量，且 `detectHost` 优先级写反（F-07）。
- `npm test` 默认 glob 把库文件 `e2e-suite/lib/test-safety.mjs` 算成一个通过的测试文件，通过数有水分（F-14）。
- 零依赖原则下 `test:panel` 却需要外部安装 Playwright，且 CI 锁 `1.64.1`、Bun 缓存是 `1.66.1`、本机已有 Chromium 是 1243/1248/1252，导致本地复跑依赖临时手工拼装，结果不可稳定复现。
- 兼容矩阵里 Antigravity、ChatGPT Apps、Codex App 多为 `unverified-external`（这点标注得诚实），意味着“支持多宿主”的证据主体仍是模拟 iframe 与模拟协议，不是真宿主实测。

### 5. 架构复杂度开始反噬可维护性：巨型单文件、隐式状态机、跨线程多套状态

- 巨型文件持续膨胀：`project.html` 4,735 行、`gate-core.mjs` 1,465 行、`tasks.mjs` 1,076 行、`l5-assets.mjs` 730 行。`tasks.mjs` 的 `implicitTask` / `implicitWrite` / `requestId` / `reuseRunId` / `stopKey` / `pendingEdit` / `pendingTest` 组合出的调用分支极多；`decision='pass'` 又承载十几种 `reason`，下游只要漏看一个字段就会误判语义。
- Worker 卸载（`tool-worker.mjs`）为规避主线程阻塞，各自新建独立的 `createProjectService`，导致后台任务 Map、资产/交付缓存、绑定列表在主线程与 Worker 之间不一致（F-08、F-11）。
- MCP stdio 进程随宿主启动一次后常驻，而 hook 每次新起子进程加载磁盘代码，二者版本可能撕裂——本轮审查时“hook 跑的是 1.3.3 旧静态规则、工作区是新版代码”导致的误拦就是这么发生的。
- 关键架构约束缺少机器断言兜底：文档写“22 个工具 / `<13.5 KiB`”，实际 `tools/list` 已到 29 个 / 16.4 KB 而无测试报警（F-06）。

### 6. 发布与版本治理松散，文档与记忆口径滞后

- 本地已提交 `d5fbf15 Release v1.4.0` 但未推送远端、未打 tag、未合入 `origin/main`（远端 main 停在 `v1.3.1`）。其上又叠了 17 个未提交文件（+1,935 行，含模型配置和安全守卫大改）却仍共用 `1.4.0` 版本号；`install.mjs --force` 热覆盖到 `1.3.3` 缓存目录，形成“目录版本号 1.3.3、内容已是 1.4.0+”的混合体，给排查问题带来干扰（本次 Stop hook 误拦与部署后排查就受此影响）。
- 市场清单描述仍写“MCP 四工具”，`README.md:148` 存在乱码命令 `zcode plugins update e2e-suite@e2e-suite`，README 仍写“`family_skills` 只排程不读技能”，均与当前实现不符（F-13）。
- Hindsight 知识页大量停留在“1.3.3 未发布 / 285 测试 / 22 工具”的旧记录，检索记忆做决策或验收时容易把已变化的指标当作当前约束。

---

### 产品层面的行动建议（优先级最高的三件事）

如果下一周期不追求加新能力、只做三件事，建议按以下顺序投入：

1. **收缩战线，先把确定性门禁做到“本机与 CI 一致、判绿可信”**
   - 集中修第一批阻断项：F-01（密钥外泄）、F-02（pytest `xfailed` 假绿）、F-03（根级配置 `clean-turn`）、F-04（`describe` 嵌套建基线）、F-07（环境变量污染与 `detectHost` 优先级）。
   - 验收标准统一为：在干净的 ZCode Desktop 终端里不加任何环境清理前缀，裸跑 `npm test`、`npm run test:pytest`、`npm run test:panel` 全绿。
2. **把安全与工具边界收回到服务端硬强制，减少“纸面防护”**
   - `tools/list` 与 `tools/call` 共用同一个过滤函数（覆盖 `daily` 精简目录、能力包开关、UI-only 工具）。
   - UI-only 工具（`project_reset` 等）真正区分面板调用与模型调用；`test_connection` 严禁把 A 地址保存的密钥发到 B 地址。
   - 把静态文本扫描从“硬 `block` 拦截测试”降级为“提示/隔离运行”，防测试破坏仓库改用在临时克隆或临时 worktree 中执行，而不是靠可绕过的 `fs` monkey-patch。
3. **暂缓继续叠加 L3–L5 新功能，收紧 `verified` 语义并治理工程基线**
   - 明确对用户承诺的边界：“测试通过”不等于“业务逻辑已被独立证明正确”；把容易误拦的静态猜测（如 `boundary-review`）定位成提示或按需开启，不要默认阻断 `verified`。
   - 给 `tools/list` 总工具数与 Schema 字节数、测试文件 glob 范围加单元测试硬锁；统一 MCP 与 hook 的版本校验（发现 hook 与 MCP 代码 buildId 不一致时提示用户重载插件，避免旧缓存混跑）。
   - 发布治理归位：把工作区改动整理后走 `bump.mjs` 新版本号 → 全量验证 → 提交 → 打 tag → 推送远端合并 main；同步更新 README、市场描述与 Hindsight 知识页，不再向已安装版本目录直接热覆盖混合代码。

---

## 八、残余未验证边界

- 本次未调用任何真实外部大模型 API（模型相关验证全部用本地临时 HTTP 端口或假 fetch 实现）。
- 未在真实 Antigravity 桌面客户端、ChatGPT 云端账号、Codex 云端沙箱里做端到端会话联动（沿用项目自身的 `unverified-external` 标注，本机 Codex 仅验证了插件安装与 `mcp get` 配置解析）。
- 未执行远端 GitHub Actions（`origin` 上尚无 v1.4.0 分支/提交），也未在 Linux/macOS 上跑全量测试（当前环境为 Windows 10 x64，CMake/.NET/Go/Rust 运行器未做真实编译器实测，仅审了代码解析逻辑）。
- `docs/reviews/2026-12-21-phase-7-3-acceptance.md` 提到的 47/50 业务故障原始检出率与负单价边界问题，本轮只做静态代码核对，未重跑 50 轮模型盲测。

---

## 九、测试入口与运行器契约专项（v1.4.3 后新增问题排查与统一改造规范）

> 本节为 2026-12-24 后续补充：用户在总览卡片连续点击「运行全部测试」后，运行 0.3 秒即退出且不展示结果。本节记录根因实证、与现有 `test-namespace` 技能的关系，以及经用户确认「先写入报告，之后按报告统一修改」的契约规范与待执行改造清单。**当前本节仅为方案记录，尚未改动业务代码。**

### 9.1 故障实证：手动运行全部卡死在 `runner-changed`（0.27–0.44 秒返回）

**用户现象**：在总览卡片看到「无法评估 · 结果未知 / 测试入口已变化 / 验证未完成」，点「运行全部测试」后几秒（实测 0.3 秒）就退出，没有任何运行结果展示。

**实测数据（项目 `C:\Users\40425\Desktop\Rhino插件开发\e2e-suite` 的运行记录）**：

连续 4 次 `trigger: "manual"` 运行记录（2026-12-24T13:48 ~ 14:22）全部返回：
```json
{
  "decision": "unevaluated",
  "reason": "runner-changed",
  "testResult": "unknown",
  "scope": "none",
  "durationMs": "269~437ms",
  "pending": true,
  "messages": [],
  "attempts": []
}
```
`attempts` 为空证明**测试进程根本没有被启动**。

**根因链（已逐行核对代码）**：

1. **起因（本次 v1.4.2 改造引入的连锁回归）**：为修复 F-14（默认 `node --test` 把库文件 `e2e-suite/lib/test-safety.mjs` 误当测试收集）与 Node 22 不接受目录参数问题，将根 `package.json` 的 `"test"` 改为包装脚本 `"test": "node tools/run-tests.mjs"`（脚本内部再调用 `node --test <files>`）。
2. **运行器识别只看字符串字面量**（`e2e-suite/lib/gate-core.mjs:394`）：
   ```js
   if (/\bnode\s+--test\b|\bnode\s+-t\b/.test(script)) runner = 'node-test'
   // ... 否则 runner = 'generic'
   ```
   `script` 现在是 `"node tools/run-tests.mjs"`，不匹配 `\bnode\s+--test\b`，于是 `detect()` 返回 `runner: 'generic'`（`test.cmd: 'npm', test.args: ['test', '--silent']`）。
3. **保护基线记录的 runner 是旧的 `node-test`**（保护基线采集于提交 `d5fbf15`，当时 `"test"` 是裸 `node --test`，且把 `e2e-suite\lib\test-safety.mjs` 收进了用例清单）。
4. **硬短路不区分“运行器类型真变了”还是“只是入口包装形式变了”**（`e2e-suite/lib/gate-core.mjs:1035`）：
   ```js
   if (protection && plan?.runner !== protection.runner)
     return R('unevaluated', 'runner-changed', { messages: [...], nextAction: {...} })
   ```
   直接比较字符串 `plan.runner !== protection.runner`（`generic` ≠ `node-test`）→ 返回 `unevaluated / runner-changed` → 不跑任何测试。

**界面为什么让用户完全看不懂（三个叠加的产品缺陷）**：

1. **`messages` 与 `nextAction` 未持久化到运行详情**：`run_detail` 读取到的这 4 条历史记录里 `messages` 均为 `[]`，导致排障时看不到 `R()` 原本写的「测试入口已变化，无法对照修改前证据……」提示。需检查 `gate-core.mjs` 中 `R()` / `appendRun` / `runDetail` 的字段落盘链路，把面向用户的解释字段完整落盘并在 `runDetail()` 返回。
2. **误导性的「验证未完成」文案**：`project.html:2584` 只要 `r.pending` 为真就显示「验证未完成」，让用户以为后台还在跑；实际 `pending: true` 是 `runner-changed` 路径残留的字段值，且总览卡片只拼 `info(r)`（`... · 测试入口已变化`），没展示具体阻断原因与可操作的恢复动作。
3. **「运行全部测试」主按钮在已知必死状态下照常可点、无提示**：用户看到主按钮就会反复点，每次 0.3 秒退出，感受等同于「功能坏了」。

---

### 9.2 与现有 `test-namespace` 技能的关系与分工

项目已有专门的**测试文件命名空间**权威技能：`e2e-suite/skills/test-namespace/SKILL.md`（v1.2.2/v1.2.3 引入，技能自声明“本技能是测试文件放置与命名的唯一权威，tdd-loop、harness-scaffold、gate-guide、suite-contract 均指向此处”）。

**该技能当前管什么**：
- 测试目录分层：`tests/{unit,api,e2e,ui}`，豁免目录 `tests/{harness,testdata,fixtures}`。
- 各语言命名绑定：JS/TS `*.test.*`、Python `test_*.py`、Go `*_test.go` 等，明确“测试文件写在 runner 发现规则之外 = 永不执行 = 假绿”。
- 内容优先的自动提醒：PostToolUse 写时警告 + Stop `nsWarnings`（`TEST_GATE_NS=0` 可关，不拦截）；按文件内容是否含测试声明判定，不打扰 `helpers.js` 等普通文件。

**它当前没管到的空白（本次问题正落在此处）**：
1. **测试入口脚本契约**：技能第 82 行建议开发者跑 `node --test` 或 `npm test`，但**没有规定 `package.json` 的 `test` 脚本该怎么写**（裸 `node --test`、显式目录、还是包装脚本）以及包装脚本与门禁 `detect()` 识别的一致性。因此：
   - 裸 `node --test` 会误收 `e2e-suite/lib/test-safety.mjs`（撞上 Node 内置 `test-*` glob），把非测试文件计入基线（本案基线中即有一条 `e2e-suite\lib\test-safety.mjs`）；
   - 改成包装脚本 `node tools/run-tests.mjs` 后又使 `detect()` 识别失败。两边都踩坑，说明缺的是「入口层规范」，单靠命名层规范不够。
2. **CI / 手动 / 门禁触发命令的一致性**：`package.json` 同时存在 `test`、`test:pytest`、`test:panel`，CI 跑 `npm test` + `npm run test:pytest`，而用户开发习惯各不相同，没有统一的“唯一测试入口”约定。

**定位结论**：不合并覆盖 `test-namespace` 的权威地位，而是在其上增加一层**「测试入口与运行器契约」规范**，并反向补充 `test-namespace` 中关于入口命令与防误收的两句话（双向引用）。

---

### 9.3 现有测试触发路径盘点（确认哪些已统一、哪些绕过）

**已统一走 `runGate(root, options)`（`gate-core.mjs:853`）的调用点（15 处）**：
- 面板运行/交付/反馈：`e2e-suite/mcp/project.mjs:492`
- ZCode Stop hook：`e2e-suite/hooks/gate-hook.mjs:63`（先经 `finishManaged`，后调 `runGate`）
- Antigravity hook：`e2e-suite/hooks/antigravity.mjs:55`
- CLI：`e2e-suite/lib/gate-cli.mjs:91`
- Worker 执行：`e2e-suite/mcp/tool-worker.mjs:10`
- 后台复验：`e2e-suite/lib/background.mjs:6`
- 自动基线：`e2e-suite/lib/auto-baseline.mjs:124` / `auto-baseline-runner.mjs:14`
- 托管任务：`e2e-suite/lib/managed.mjs:16,50`
- 任务验收/补测：`e2e-suite/lib/tasks.mjs:275,286,405,506`
- 度量脚本：`tools/measure-scale.mjs:76`

**未统一或分散的点**：
1. **运行器识别**（`gate-core.mjs:393-413`）：仅按 `scripts.test` 裸字符串正则判 `node-test`/`jest`/`vitest`/`mocha`，未识别包装脚本；且非 `native` 模式统一改成 `npm test --silent` 执行，却用按 `runner` 选的 `parse`（generic 时兜底解析器）。
2. **绕过 `runGate` 自行 spawn 测试命令的代码**：
   - `e2e-suite/lib/behavior-probe.mjs:147`：直接 `spawnSync('python', ['-m','pytest',...])` / `node` 跑单文件探测，不经 `detect()`，需确认其沙箱与守卫边界。
3. **运行器相关的分支判断散布在多文件**：`gate-core.mjs`、`evidence.mjs`、`delivery.mjs`（`delivery.mjs:39` 硬编码 `baseline.runner !== 'node-test'`）、`fault-history.mjs`、`auto-baseline.mjs` 各自用字符串比较 `runner === 'node-test'` 决定能力，没有集中的“运行器能力描述表”。

---

### 9.4 拟定的五条统一代码规范（待按此统一实施）

#### 规范 1：唯一触发入口（`runGate` 唯一执行门禁）
- **规则**：一切门禁检查与测试验证必须经由 `runGate(root, options)` 进入，统一走其内部 `attempt()` 执行与证据解析。除 `gate-core.mjs` 执行层外，任何模块不得自行 `spawn` 跑测试并产出判定。
- **例外白名单**：`behavior-probe.mjs`（方法行为探测）与 `test-safety.mjs` 的 `diagnose()`（隔离副本诊断）仅做**独立沙箱内探测、不写基线/绿史**，且必须调用 `guardEnvironment()` 套用 `.git` 写保护；白名单写进代码常量与测试注释。
- **静态守卫测试**：新增单元测试扫描 `e2e-suite/lib`、`hooks`、`mcp` 源码，凡出现直接 spawn `pytest`/`vitest`/`jest`/`node --test` 且不在白名单文件中的写法，测试直接失败。

#### 规范 2：统一测试入口命令与「运行器身份由证据决定」
- **唯一对外入口**：项目的标准测试入口固定为包管理器脚本（`npm test` / `pnpm test` / `yarn test`），CI 与门禁与开发者都调它；包装脚本（如 `tools/run-tests.mjs`）只是 `npm test` 的实现细节。
- **`test-namespace` 补充约定**（同步更新该 SKILL.md，保持其“测试文件规范唯一权威”地位，加入入口小节）：
  - `test` 脚本应让测试文件**只从 `tests/` 收集**（避免裸 `node --test` 把 `lib/test-safety.mjs` 这类 `test-*.mjs` 库文件误收为测试；因 Node 22 不支持目录参数，推荐用集中 runner 脚本显式收集 `tests/**/*.test.*` 后传给 `node --test`）。
  - 声明运行器身份与解析器一致：包装脚本内部跑的是 `node --test`（输出 TAP），就属于 `node-test`。
- **`detect()` 两层识别（修复点）**：
  1. 脚本含裸 `node --test` → `node-test`（保持兼容）。
  2. 包装脚本（如 `node tools/run-tests.mjs`）：支持项目显式声明 `"e2eSuite": { "runner": "node-test" }` 消歧；同时当 `npm test` 实际输出为 TAP（`TAP version 13` 且含 `# tests N`）时，输出解析器自动按 `node-test` 处理，并把有效运行器身份记录为 `node-test`（不因入口包装形式变化而落入 `generic`）。

#### 规范 3：`runner-changed` 人机契约（区分“包装形式变化”与“运行器类型真变”）
- **归一后同一运行器**（如 `node --test` ↔ `node tools/run-tests.mjs` 均归一为 `node-test`）：不触发 `runner-changed`，正常执行。
- **真发生运行器类型变化**（如 `node-test` ↔ `pytest`/`vitest`/`generic`）：
  - 提供明确的可选项，不再闷声拒跑：
    1. **「按当前入口运行一次」**：执行当前测试但不更新保护基线，结果标记提示仅供参考；
    2. **「按当前入口重建保护基线」**：调用 `baseline_prepare`（或重置后以当前入口重新采集）基于干净 HEAD 重新建立与当前入口匹配的保护基线（旧基线含 `test-safety.mjs` 这类误入项时一并净化）；
    3. **「恢复修改前测试入口」**：提示恢复 `package.json` 的测试命令。
  - 在存在 `runner-changed` 待处理状态时，面板「运行全部测试」按钮的文案/副提示应明确指引（或提供「重建保护基线并运行」动作），不再让用户反复点一个必然 0.3 秒退出的按钮。
  - Stop 自动收工保持保守策略，但返回清晰可读的 `messages` 与 `nextAction`。

#### 规范 4：运行快照字段完整落盘 + 面板消费规范
- **`R()` → `appendRun` → `runDetail` 字段不丢失**：`messages`、`nextAction`、`issue`、`tail`、`pending` 必须完整持久化并在 `runDetail()` 返回（修复本次实测 `messages: []` 的链路）。写回归测试：触发一次 `runner-changed`，断言 `runDetail().messages.length > 0` 且包含入口差异原因。
- **总览卡片直接展示解释与动作**：在 `#details`（或专门的原因提示区）优先展示 `messages[0]` / `nextAction.hint`，不再只拼 `reasons` 简短词；`pending` 仅在真实存在后台复验任务（如 `timeout` 且有 `background.active` 或超时预算标记）时显示「验证未完成」，否则不显示「验证未完成」。

#### 规范 5：集中「运行器能力描述表」，收敛散落的字符串比较
- 在 `evidence.mjs`（或新模块 `runner-profile.mjs`）集中导出各运行器的 `{ kind, parseFailures, failCount, supportsProtection, supportsSelect, supportsDelivery }`，替代 `delivery.mjs:39`、`gate-core.mjs`、`evidence.mjs` 各处裸写 `runner === 'node-test'` 的分散硬编码，使以后新增/包装运行器只改一处能力描述。

---

### 9.5 按报告统一修改时的执行清单（待用户指令后实施）

1. **先写失败测试（不碰冻结旧断言，新增独立测试文件）**
   - 包装脚本 `node tools/run-tests.mjs` 识别为 `node-test`，且不触发 `runner-changed`；
   - 显式 `e2eSuite.runner` 声明优先；
   - 真 `runner` 类型变更时返回含完整 `messages`/`nextAction` 的结果，`runDetail` 中原样读回；
   - 唯一触发入口静态守卫测试（非白名单模块不得裸 spawn 测试命令）；
   - 面板：`runner-changed` 时显示原因与「重建基线并运行」动作，不显示误导性「验证未完成」。
2. **实现后端**：`gate-core.mjs` 的 `detect()` 识别与 `runner-changed` 分支改造、快照字段落盘、`delivery.mjs`/`evidence.mjs` 能力表收敛、`behavior-probe.mjs` 守卫白名单显式化。
3. **更新规范文档与技能**：
   - 更新 `e2e-suite/skills/test-namespace/SKILL.md`：新增「测试入口脚本规范（`npm test` 唯一入口、只收集 `tests/`、包装脚本声明运行器）」小节；
   - 在 `gate-guide` 技能 / `docs/design/architecture.md` 补充「唯一 `runGate` 触发入口」代码规范引用。
4. **更新面板与测试**：`project.html` 总览卡片展示 `messages`/`nextAction`、修复 `pending` 显示条件、提供「重建保护基线并运行」动作；同步 `tools/verify-panel.mjs` 与 `update-manifest.json`。
5. **本仓保护基线修复**：代码合入后在干净 HEAD 上重新执行 `baseline_prepare`（或 `fromHead`），替换掉含 `e2e-suite\lib\test-safety.mjs` 误入项的旧基线。
6. **验证与发版**：本地分批跑全量（单元/集成/pytest/Playwright 三端）→ bump 新版本（如 `1.4.4`）→ PR 云端 CI 全绿 → 合并 `main`、打 tag 推送 → 本机增量更新验证并重启宿主验收。

---

## 十、总览页 6 项体验改造确认方案（已与用户逐条拍板）

> 来源：用户基于 v1.4.3 面板总览页的 6 张截图反馈。以下为逐条确认的最终结论，与第九章（测试入口与运行器契约）一起留待统一修改批次实施。**当前未改动任何代码。**

### 10.1 柱状图改为最近 25 次自适应铺满

- **窗口口径**：从「最近 50 次」改为 **最近 25 次**（标题、说明文案同步改为「最近 25 次」）。
- **布局**：25 根柱子在可用宽度内**均匀自适应排布**，去掉横向滚动条，一眼看全最近趋势；每根宽度由容器宽度计算，间隙 1–2px；不再用类似“卡住块”的深色默认高亮（仅悬停/聚焦时高亮当前柱）。
- **悬停/聚焦**：下方固定提示行显示该次运行的时间、判定结果、耗时。
- 涉及位置：`project.html` 的 `renderActivity` / `#timeline` CSS 及 `project_overview` 的 `timeline` 数据切片（注意 `quality` 质量统计是否仍按 50 次口径——建议保留「最近 50 次检查统计」的统计口径不变，仅改运行概况柱状图与标题，避免混淆；实施时明确两者文案）。

### 10.2 点击最近运行 / 柱子 → 定位 + 展开 + 高亮（已同意）

- 点击总览「最近运行」记录或柱状图柱子后：
  1. 切换到「运行记录」标签；
  2. 若当前筛选条件会排除目标记录，清理筛选并给出轻提示；若目标不在当前已加载页内，先确保目标记录能渲染进列表（或合并插入并提示）；
  3. **平滑滚动**到该记录行居中/可见位置；
  4. 展开该行下方的「运行详情与复核」子折叠（加载完整 `run_detail`）；
  5. 对该记录行执行 **2 次呼吸高亮闪烁动画**（约 1.5 秒，结束后保留柔和选中底色），结束后移除闪烁类。
- 与第九章行内子折叠及 `records`/`mountDetailUnderRecord` 逻辑合并实现，保证不重复插入多个详情折叠块。

### 10.3 L0–L5 支持点击切换 + 修复「一键补齐」按钮锁灰（已同意）

**已查明按钮灰色的根因**：`renderLevelUnlock` 中 `hasBaseline = Boolean(protection) && protection.runner === value.runner`；本机保护基线 runner 为 `node-test`，但 `detect()` 把 `package.json` `test`（`node tools/run-tests.mjs`）识别成 `generic`，导致 `hasBaseline=false`，从而误报「尚未建立保护基线」并把按钮 `disabled`（点击无反应、无 Toast）。与第九章 `runner` 识别问题同源，一并修复。

**确认方案**：
- **L0–L5 档位按钮直接可点击切换**当前项目的期望自主等级：
  - 点击某档 → 弹确认框说明该档行为及前置条件 → 调 `settings_update`（当前项目 scope）保存 `level`；
  - 若所选档位（如 L4/L5）缺前置条件 → 弹「一键补齐前置条件并启用 L{x}？」确认框 → 确认后一次性补齐 `mode:'autonomous'`、`taskRepair:true`、`repairLimit`（不足时调到 ≥3）及 `level`；
  - 若缺保护基线 → 弹窗引导「先基于干净 HEAD 建立保护基线」，提供一键建基线（`prepare` / `fromHead`）完成后自动补齐等级，不再用灰色禁用阻断。
- **补齐按钮永远可点**：「一键补齐条件并启用 L5」不再因缺基线而 `disabled`；缺基线时点击直接走「建基线 → 补齐设置」流程。
- **文案统一**：去掉「你设置了 L5，差解锁条件」的双等级困惑表述，统一显示 **「目标 L5 · 当前生效 L2（原因：缺保护基线）」**；未满足条件逐条列出，并提供可点击的补齐动作（如「去建基线」点击打开基线面板或一键建基线）。

### 10.4 历史测试基线（含当前）+ 简洁弹窗详情（已确认形式）

**形式**：做成一个简单的**弹窗（`<dialog>`）**，不新增复杂页面；**内容覆盖要完整，但每一项展示简洁**（不堆砌长段落）。

**后端支持（当前只有一份 `protection.json` 覆盖写，无历史）**：
- 新增 `protection-history/` 目录归档：每次 `publishProtection` 覆盖前归档旧基线，`resetProtection` 删除当前基线时也归档一次（记录归档时间、原因：replaced / reset、来源 commit、runner、total、failing 等完整元数据）；最多保留最近 15–20 份，超出自动清理最旧记录。
- 新增查询：`modules_manage` 或独立服务接口 `baseline_history`（列表摘要）与 `baseline_detail`（单个基线详情：元数据 + 用例列表 + 各用例当前状态 通过/历史失败/已恢复）。在 `project_overview` 中附带精简的基线摘要（当前 + 最近几条历史索引），避免每次列表页重载全量。

**弹窗内容结构**（简洁行式展示）：
- 顶部切换/分段：「当前基线」默认选中 + 「历史基线（N）」下拉或列表；
- **概要信息**（简洁 stat 行）：来源提交（短 hash + 时间）、建立时间、运行器、总用例数、通过数、历史失败数、已恢复数、基线来源（auto-head / prepare / 手动）；
- **用例明细**（可搜索输入框 + 状态筛选小标签：全部 / 通过 / 历史失败 / 已恢复）：每行一条用例名 + 状态小胶囊；提供复制用例名，方便用户核查是否有 `test-safety.mjs` 这类误入项；
- **历史列表**：每条一行（归档时间 · commit 短哈希 · 用例数/失败数 · 状态标签 当前使用/已替换/已重置），点击切换查看该历史基线的概要；默认不提供随意回滚按钮，避免误操作（仅保留「重置基线」的二次确认入口在卡片原有位置）。

### 10.5 删除统计区「让分析模型汇总原因」（已同意）

- 删除 `#quality`（最近 50 次检查统计）内的「让分析模型汇总原因与处理建议」按钮（`sumBtn`）以及它渲染出的 `.model-reason-summary` 汇总框（当前模型未配置/降级时展示的只是本地拼接文本，没有实际分析价值，且模型入口散布各处造成困惑）。
- 保留上方的「近期未一次通过的常见原因」标签按钮（点击直接筛选对应运行记录），足够直观。

### 10.6 「客户端与会话」改为「运行环境与连接状态」实用状态卡（已同意）

- 将折叠标题改为 **「运行环境与连接状态」**，默认折叠；当检测到版本不一致等异常时自动展开或显示提示标记。
- **显示内容**（简短清晰的行式项，去技术黑话）：
  1. **版本一致性**：对比面板版本（`app.appInfo.version`）与后端运行版本/构建（后端返回明确的 `serverVersion` 字段用于直接比对，而不是模糊的 `buildId` 哈希）；一致显示「v1.4.3 · 面板与后端一致」，不一致显示橙色警示「面板 v1.4.2 / 后端 v1.4.3 不一致，请重启宿主」（解决当前显示 `1.4.2` 让用户困惑的问题——根因是常驻 MCP 进程内 `SERVER.version` / `runtimeBuild` 缓存未随热更新刷新）。
  2. **客户端与面板能力**：显示识别到的宿主（如 ZCode / Antigravity / ChatGPT），以及「侧边面板：支持 / 不支持」「自动收工检查：已接入 / 未接入」。
  3. **项目与设置作用域**：显示「项目目录：已绑定工作区 / 手动选择目录」；将「本次会话未提供独立标识，请使用项目设置或单次设置」改为直白文案 **「设置保存位置：当前项目设置（此客户端不支持单独会话设置）」** 或 **「设置保存位置：支持按本次会话单独设置」**。

### 10.7 实施验收要点（并入统一修改批次）

- 新增/更新浏览器测试（`tools/verify-panel.mjs`）覆盖：
  1. 柱状图 25 根、无横向溢出滚动条（检查 `scrollWidth <= clientWidth + 1`）；
  2. 点击最近运行/柱子后目标行可见、对应 `.record-detail[open]` 展开且触发高亮类；
  3. L0–L5 点击弹确认框并保存等级，缺条件走补齐确认；缺基线时补齐按钮不 disabled 且点击弹引导；
  4. 点击「基线详情」打开 `<dialog>`，展示当前基线概要、可搜索用例列表与历史基线条目（构造替换基线后断言历史数量 +1）；
  5. `#quality` 内不存在「让分析模型汇总原因」按钮与汇总框；
  6. 「运行环境与连接状态」显示版本一致性行，无「未提供独立标识」术语。
- 后端单测覆盖：基线归档（覆盖归档、重置归档、容量上限裁剪）、`baseline_history`/`baseline_detail` 查询、字段脱敏与路径安全。
- 与第九章一起实施，完成后统一发 **v1.4.4**（bump 自动刷新 `update-manifest.json`），走 PR CI 全绿 → 合并 `main` → 打 tag → 本机增量更新验证。

---

## 十一、运行详情层级样式与任务页收敛（已与用户拍板）

> 用户基于 v1.4.3 行内详情与任务页截图的反馈，以下结论已与用户确认。与第九、十章一起留待统一修改批次实施。**当前未改动代码。**

### 11.1 运行详情直接作为记录行的展开内容 + 统一父子层级样式（已同意）

**现状问题**：
- 选中记录行下方额外套了一个 `<details class="record-detail">`，标题是「运行详情与复核」，而里面又有 `<h2>运行详情</h2>` 和「收起详情」按钮——同一区域有 3 种开关方式、标题重复。
- 详情内部子折叠样式不一致：「复核本次运行」是深色蓝边块（`.review-box` 所在的 `details` 默认样式）、「分析模型辅助解读」是独立描边卡片（`.model-assist`）、「执行与构建明细 / 运行时策略 / 改动文件」又是无框普通 `details`，子层级样式混乱，父子层级糊在一起。

**确认方案**：
1. **去掉外层重复折叠框标题**：点击某条 `.record` 记录行即切换该行的展开/折叠（记录行右侧显示一个小的展开指示箭头 `▸/▾` 或状态变化；展开时记录行保留左侧强调边与选中底纹，展开后再次点击记录行或点内容区右上角「收起」收起详情）。
2. **内容区紧贴记录行下方，明确子层视觉**：
   - 用缩进内容容器（如左侧 `margin-left: 10px` + 左侧 `2px solid var(--line-strong)` 分隔线 + 比记录行略浅/略深的统一底色 `var(--soft)` 区域，仅保留底部圆角，顶部与记录行底边相接）；
   - 顶部只放一行简洁工具行：`运行详情` 小标题（13px muted/strong，不放重复 H2）+ 右侧「复制 ID」「收起」小链接（并保留失败时的「失败归因诊断」「发到当前对话排查」小按钮）。
3. **详情内二级折叠全部统一为 `.fold-sub` 组件类（全局样式统一）**：
   - 统一 CSS 规范：背景透明或极浅、边框 `1px solid var(--line)`、圆角 `8px`、`margin: 8px 0`、`padding: 8px 10px`；`summary` 字号 `13px`、字重 `550`、左侧文本，箭头统一在右侧（统一伪元素 `▾/▸` 或 SVG，去掉浏览器原生与自定义混杂箭头，可用 `list-style: none` 后统一绘制）；展开后内容 `border-top: 1px solid var(--line); padding-top: 8px; margin-top: 8px`。
   - 应用到详情内所有子折叠：
     1. 失败与异常摘要（如有，默认展开或正常显示，非折叠也可统一为子块）
     2. **复核本次运行**（统一 `.fold-sub`；未复核的 `block` 运行默认 `open`，其他默认收起）
     3. 执行与构建明细（`.fold-sub`，默认收起）
     4. 运行时策略（`.fold-sub`，默认收起）
     5. 改动文件（`.fold-sub`，默认收起）
4. **删除运行详情里的「分析模型辅助解读（可选）」块**：连同 `#detail` 内的 `.model-assist` 折叠区、`用分析模型分析此次运行` 按钮一并删除（延续第 10.5 条“模型入口不要到处塞”的原则）。保留面板明确的模型配置页（全局设置/设置页）即可。注意 `runModelAnalysis` 若还有其他调用点（如缺陷分析，若第 10 章保留则保留函数；本次同时删除缺陷卡里的「用分析模型分析此缺陷」入口也可以一并确认/清理，保持模型入口收敛——实施时检查所有 `runModelAnalysis` 引用并清理无用代码）。
5. **浏览器测试兼容**：`tools/verify-panel.mjs` 原按 `#detail` 查找的断言保持可用（`#detail` 节点保留并放入子层容器，只是不再外套一层重复标题 `<details>`，而是普通容器或行内展开区），补充断言：展开后只有一个详情容器、不存在 `.model-assist`、内部所有 `details` 都带 `.fold-sub` 类、再次点击同一记录行可收起。

### 11.2 「任务」独立标签页改为收纳方案 A（已选 A，看后续效果）

**事实依据**：
- 本仓实测：`tasks` 目录不存在（0 个任务），78 次运行记录中 `trigger === 'task'` 为 **0 次**，`taskFlow` 统计 `calls: 0` —— 用户实际未使用面板任务页。
- 后端 `task_*` 工具（`task_start`、`task_get`、`task_verify`、`task_backfill` 等）被 `DAILY_TOOLS`、AI 对话工作流及多个测试依赖，**后端能力不删**。

**确认方案（方案 A）**：
1. **顶栏标签由 5 个改为 4 个**：`总览 · 运行记录 · 资产与技能 · 设置`（移除 `#tab-task` 与 `#task` 独立 `<section>`；`nav` 网格列数 `repeat(5,…)` 若写死需同步改为 4 列/自适应，检查窄屏 320px 下 4 个标签不挤压换行难看）。
2. **手动建任务表单折叠收纳到「运行记录」页**：
   - 在「运行记录」筛选工具栏下方增加一个统一的 `.fold-main`（或简洁 `details`）折叠框：**「按条件验收任务（高级）」**，默认收起；
   - 把原 `#task` 里的内容移入该折叠框：任务切换按钮（`#recentTasks`）、新建任务按钮（`#newTask`）、任务表单（`#taskForm`）、任务进度（`#taskProgress`）、任务信息（`#taskInfo`）与操作按钮（验证/特征化等）、任务历史与查找测试折叠区（`#recentTasks`/`#searchAssets` 相关块一并整理，避免重复 ID）。
   - 保留所有原有 DOM `id`（`taskForm`、`taskTitle`、`taskFiles`、`createTask` 等），使原有 JS 绑定（`$('createTask').onclick` 等）无需重写；只是父容器从 `#task` 移到 `#history` 内的折叠框。
3. **总览页进行中任务横幅**：
   - 在总览页顶部（最近一次测试卡片上方或下方）加一个轻量状态条：仅当 `current.task` 存在（有进行中的任务或最近活跃任务需展示，建议按 `task.status` 进行中/未通过）时显示，文案如「进行中的验收任务：〈任务标题〉· 点击查看」；
   - 点击 → 切到「运行记录」标签、展开「按条件验收任务（高级）」折叠框并定位到任务详情（沿用高亮闪烁提醒）。
   - 无任务时该横幅隐藏，不占空间。
4. **JS 中 `tab` 切换函数兼容**：检查所有调用 `tab('task')` 的地方（如任务创建完成、L3/L4 提示跳转、`#dot-task` 徽标等），统一改为切到 `'history'` 并展开「按条件验收任务（高级）」折叠框、滚动定位到任务区；`#dot-task` 圆点提示移到「运行记录」标签上或取消。
5. **同步浏览器测试**：`tools/verify-panel.mjs` 中所有 `await click('#tab-task')`（第 311、511、699 行等）改为打开运行记录并展开「按条件验收任务（高级）」折叠框（或辅助函数 `openTaskPanel()`），保持原有任务表单创建、sendFollowUpMessage 测试意图不变。
6. **验收后观察**：用户后续使用一段时间看效果，若觉得收纳也不常用，可进一步只保留只读任务状态横幅，连手动表单都不再展示。

---

## 十二、资产与技能页、运行记录分页与全局折叠一致性（已逐条讨论确认）

> 用户针对「资产与技能」、运行记录、「设置变更」、模型表单「测试分析」及全局折叠一致性的 8 项反馈。以下为已确认结论与因冻结测试需兼容的边界说明，与第九~十一章一起留待统一修改批次实施。**当前未改动代码。**

### 12.1 删除面板「手动登记缺陷」入口；提供清理误登记缺陷能力（已同意）

- **删除面板入口**：移除「回归资产」右上角的「手动登记缺陷」按钮（`#toggleReportDefect`）和 `#defectForm` / `buildDefectForm` 表单；后端 `reportDefect` / `l5_assets` 工具保留（AI 在对话里仍可通过工具自动登记缺陷）。
- **清理误登记脏数据**：现状下运行复核选「漏测（missed）」时后端会自动 `reportDefect`，导致 `runner-changed` 等根本没跑测试的记录被登记成“缺陷”（本仓已有 3 条摘要为「请结合失败摘要（测试入口发生变化）核对是否为代码真实问题」的假缺陷，永远无法转为候选资产）。
  - 在「已记录的缺陷」条目旁提供 **「移除 / 忽略误登记」** 小按钮（调后端新增或扩展的删除/关闭动作，如 `l5_assets` 的 `dismiss_defect` 或本地删除对应 defect 记录并解除其空候选关联），让用户能清掉历史误登记项。
  - 同时收紧后端自动登记触发条件：原因属于 `FAKE_GREEN_REASONS`（如 `runner-changed`、`task-entry-changed`、`no-tests-executed`）且 `scope === 'none'`（根本没执行测试）的 `unevaluated` 运行，其复核选项不允许选「漏测」或前端不给误导提示；至少不在未跑测试时自动写入缺陷库（注意核对冻结测试是否覆盖 `run_review` 的 missed 自动建缺陷行为——`project.mjs:376` 目前对 missed/false-green 一律建缺陷，若旧测试覆盖了该行为则保留后端行为，仅前端在 `scope === 'none'` 时不把「漏测」标为误导选项并给出说明）。

### 12.2 「资产与技能」页内容重构：回归候选不是资产，真正突出测试用例资产

**用户核心观点（认同）**：「回归资产候选（candidate）不是资产，它是一个过程状态。」候选草稿、验证次数、撤销计数属于 L5 内部研发流水线状态，不应占据资产页主体。

**确认后的「资产与技能」页结构**（标签改名建议直接叫 **「测试资产」** 或保留「资产与技能」但按下面分区，实施时统一）：
1. **测试用例资产（一级折叠 `.fold-main`，默认展开，核心内容）**（已同意）
   - 汇总一行：`共 N 个用例 · 保护基线 M 个 · 回归测试 K 个`；
   - 搜索框（按用例名/文件路径过滤）+ 筛选标签（全部 / 保护基线内 / L5 回归资产）；
   - **分页列表（每页 10 条，上一页/下一页）**：每行一条用例（用例名 + 文件路径小字 + 状态胶囊「保护基线 / L5 回归 / 普通」）；
   - **点击打开 `<dialog>` 用例详情弹窗**：显示完整用例名、文件路径、是否在保护基线中、最近运行结果，以及**该用例在测试文件中的源码片段预览**（只读，定位 `test('用例名'` / `describe` / `def test_` 所在行截取前后约 25 行）；附「复制文件路径」按钮。
   - 数据源：保护基线 `protection.cases` + 扫描 `tests/` 目录提取的真实测试声明（`testNames` / `inventory`）+ L5 `status === 'applied'` 已写入测试文件的资产，按 `(file, caseName)` 合并去重。
2. **L5 回归资产流水线（一级折叠 `.fold-main`，默认收起，精简信息）**（回应“它是不是过程状态，有必要保留吗”）
   - **L5 已应用的回归测试并入上面的「测试用例资产」区展示**（打了「L5 回归」标签），此处只保留**未应用的候选草稿**作为可折叠的次级列表「待验证的草稿（N）」（默认收起，没草稿时整个分区隐藏或显示「当前没有待验证草稿」一行极简提示）。
   - **删除或大幅收敛看不懂的 4 个 KPI 网格**（重放捕获率/常规发现率/候选已应用撤销/活跃规则模型调用）：不再做成占半屏的 4 宫格；如确需保留指标供 L5 评估，收进该折叠框最底部一行小号次要文字（并去掉「模型调用」这种内部计费指标）。
   - 候选卡片保留必要的操作（重放验证 / 应用 / 撤销）但样式与其他卡片统一；「缺陷记录」改名「已记录的缺陷」并作为默认收起的折叠子列表（支持忽略/移除误登记，带「用分析模型分析此缺陷」按钮一并删除——延续模型入口收敛）。
3. **测试技能库（一级折叠 `.fold-main`，默认收起）**
   - 保留导入自定义技能、阶段筛选 chips、预设按钮（全部开启/纯后端精简/仅核心门禁）；
   - 新增**搜索框**（按技能名/描述关键词过滤）+ **每页 8 条分页器**（底部「上一页 · 第 x/y 页 · 下一页」小分页组件，已确认用这个）；
   - 所有技能行统一高度和样式（名称 + 阶段小标签 + 右侧开关，描述截断一行或两行）。

### 12.3 运行记录真分页 + 最新 50 条默认窗口 + 后端轮转上限

- **取消「加载更多」无限追加**：移除底部「加载更多」按钮，换成**标准分页栏**：「上一页」 · 「第 x / y 页（共 N 条）」 · 「下一页」，外加「回最新页」小链接；换页用 `offset` 请求并**替换**列表（绝不累加 append）。
- **默认只展示最新 50 条**：进入「运行记录」默认在最新 50 条窗口内分页（如每页 20 条 → 共 3 页）；顶部标注「显示最近 50 次运行」。要查更早的记录走已有「按日期和模块筛选」（传 `from/until` 查询时间区间，可翻页查看该区间的全部结果）。`listRuns` 后端支持 `limit`/`offset` 与可选 `untilMs` 窗口截止参数实现「最近 50 条窗口」（或前端以第 50 条的时间戳作为 `until` 边界）。
- **后端轮转清理（防磁盘无限堆积）**：在 `appendRun`（或定期 `listRuns` 写入路径）做惰性轮转，保留最近 **200 条**运行详情 JSON；超出时从最旧开始清理——**优先清理无人工/模型复核结论（`!review`）且未被候选/基线引用的记录**（清理前检查关联 `reviews` 文件，有复核结论的记录保留或仅清理其大体积 `tail`/`attempts` 正文做瘦身）。默认上限 **200 条**（可在设置常量中调整，实施时若你觉得 500 更合适改一处常量即可）。

### 12.4 「设置变更」改为紧凑折叠历史 + 分页 + 可恢复（不再越堆越长）

- 删除设置表单下方平铺的所有 `<details>` 变更条目（`$('changes').append(item)` 循环）；
- 改为**一行紧凑折叠卡片**（`.fold-main` 或统一折叠类）：标题为 **「设置历史（共 N 次）」**，右侧内嵌「撤销最近一次」链接（有变更时显示）；
- 展开后使用**每页 5 条的分页列表**：每条 `summary` 不再是千篇一律的「时间 · 更新」，而是**直接概括改了什么**（例如 `12/24 14:00 · 运行模式：自动 → 自主`；多个字段时显示前 2 个 + `等 3 项`），点开该条显示完整变更前后值对比；
- 每条右侧提供「恢复到此版本」小按钮（调用 `settings_update` 恢复该条 `before` 值，二次确认），让历史真正可回溯，后端记录数只做固定上限截断（保留最近 50 条变更历史，避免无限增长）。

### 12.5 删除模型表单「输入问题快速测试分析」+「最近分析记录」（删除，后端有限兼容）

- **前端彻底删除**：移除模型表单底部的「输入问题快速测试分析」输入框、`测试分析` 按钮、`#modelOutput` 以及「最近分析记录 · N」折叠区（含 `renderGateModel` 内相关 `recentAnalyses` 渲染和 `runModelAnalysis` 的 `prompt` 分支）；模型表单只保留正式的「测试连接」按钮做配置验证。
- **后端兼容边界（冻结测试约束）**：
  - `tests/integration/phase-5.test.mjs`（248 行等）与 `tests/integration/phase-6.test.mjs`（365 行）是**冻结测试**，直接通过 MCP 调用 `gate_model` 的 `action: 'analyze'`（`prompt` 参数）测试配额、熔断与降级；`analyzeWithGateModel` 也被多个单元测试直接引用。
  - 因此**后端 `gate_model` 的 `action: 'analyze'` 与 `analyzeWithGateModel` 函数不能删除**（否则违反“不改冻结测试”铁律）。
  - 可做的后端适配：确认无测试断言 `gateModelConfig().recentAnalyses` 后，在 `gateModelConfig` 返回给面板/工具时**默认不再附带 `recentAnalyses` 字段**（或标记为内部不返回，停止在前端读取）；`analyze` 接口仅保留给内部兼容调用并加注注释“面板已不使用该入口”。

### 12.6 全局折叠卡片一致性规范（所有区块都是 `<details>`，层级样式统一）

- **铁律：面板内所有一级/二级区块卡片一律用 `<details>`，没有不可折叠的硬编码 `<div class="block card">` 分区。**
- **首次进入页面的默认展开状态**（默认打开 ≠ 不能折叠）：
  - 设置页：「检查策略」默认 `open`（现在不可折叠，改为 `<details class="fold-main" open>` 包裹原表单区，把「修改」按钮改为 summary 行内小按钮，点 summary 区域只切换折叠、点按钮直接展开/定位表单）；「功能模块」「目标守卫」「分析模型」默认收起，全部可折叠。
  - 运行记录：「按日期和模块筛选」默认收起、可折叠；「按条件验收任务（高级）」（第十一章方案 A）默认收起、可折叠。
  - 资产与技能：「测试用例资产」默认展开可折叠；「L5 回归流水线 / 测试技能库」默认收起可折叠。
- **统一两级折叠样式类**：
  - `.fold-main`（一级区块）：统一卡片圆角/边框/`summary` 高度与内边距（与现有 `.section-card > summary` 对齐）/右侧统一小箭头/字号 14–15px；
  - `.fold-sub`（二级子项，用于运行详情内折叠、缺陷项、历史条目等）：统一细边框/圆角 `8px`/小内边距/13px 字号/右侧小箭头；
  - 移除旧 `.model-assist`、零散 `details` 各写一套背景的样式，全部归口到 `.fold-main` 或 `.fold-sub`。
- **自动化测试锁死**：在 `verify-panel.mjs` 或独立 Playwright 断言中遍历各页 `.fold-main`，断言它们均为 `<details>` 且点击 `summary` 能切换 `open` 状态；设置页「检查策略」首次进入为 `open` 且可折叠关闭再打开。
