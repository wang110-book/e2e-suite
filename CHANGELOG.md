# Changelog

按 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。
记录本插件**对外行为**的变化；内部重构与测试补充不单列。

## 1.6.4 — 2026-12-30

### 修复与边界测试
- **修复 Python 纯追加测试豁免判定与缓存优化**：`delivery.mjs` 的 `isPureAdditiveTestEdit()` Python 分支兼容读取 `analyzePyFile()` 返回的 `tests[].id`（而非不存在的 `testNames`），并为 `isPureAdditiveTestEdit()` 增加基于内容哈希的有界缓存（最多 64 项）以避免重复 `git show` 与 AST 解析。
- **补齐 `delivery.mjs` 边界单测**：新增 `tests/unit/delivery-additive-boundaries.test.mjs`，覆盖 SHA/扩展名/空白/CRLF/1 MiB、重名、空套件、嵌套 `describe`、JS/Python 恒真断言、`expect` 链式断言与新测试共存等边界。

## 1.6.3 — 2026-12-30

### 规则合理性优化
- **`frozen-test` 纯追加行为测试豁免**：在 `delivery.mjs` 新增 fail-closed 的 `isPureAdditiveTestEdit()`，当受保护测试文件严格保留原文前缀且仅在末尾追加包含非恒真断言的新用例（拒绝注释修改、既有断言改动、`.only`/`.skip`、`beforeEach`、任意顶层代码及 `assert.equal(1, 1)` 类恒真断言）时，豁免人工阻塞并归类为 `additive-tests-only` 自动运行通过。
- **非显式交付全量通过正常放行**：非 `explicitDelivery` 的全量通过运行在 `no-current-delta` / `docs-only`（及 `additive-tests-only`）场景下直接返回 `pass` / `green`，避免纯元数据或文档变更全绿仍被标记为 `unevaluated`；显式交付语义保持不变。
- **消除 re-export 导出误报**：`qa-assistant.mjs` 的 `captureQaFacts()` 同时识别单行与多行 `export { ... }` / `export { ... } from` 重导出（含 `as` 别名与注释），避免拆分文件后误报公开导出丢失。

### 编排核心模块化拆分
- **拆分 `gate-core.mjs`**：抽离 `gate-exports.mjs`（导出检查、里程碑规划、人工决策提示）、`gate-preflight.mjs`（脏路径/预期测试/卫生预检）与 `gate-verdict.mjs`（覆盖率/严格/标准判定），核心文件由 2,169 行精简至 1,515 行，保持 100% 向后兼容导出。
- **拆分 `mcp/project.mjs`**：按领域抽离 `tool-schemas.mjs`、`test-cases-view.mjs`、`modules-handler.mjs`、`qa-model-handler.mjs` 与 `baseline-run-handler.mjs`，路由文件由 737 行精简至 318 行；全仓保持 0 循环依赖。

## 1.6.2 — 2026-12-30

### 核心架构分层解耦
- **抽离 5 个无环轻量底层模块**：从 `task-assets.mjs`、`project-store.mjs`、`gate-core.mjs` 抽离 `gate-namespace.mjs`（0 依赖）、`fs-utils.mjs`（1 依赖）、`store-primitives.mjs`（1 依赖）、`runner-detect.mjs` 与 `gate-state.mjs`；原入口保持 100% 向后兼容重导出，`gate-core.mjs` 从 3,304 行精简至 2,169 行（-34%），`task-assets.mjs` 源码直接引用方从 30 降至 9（-70%）。
- **消除循环依赖**：通过 `registerRunGate()` 解除 `gate-core ↔ baseline-advance` 双向引用，全仓静态循环依赖清零。

### 测试解耦与架构守护
- **单测高扇出清零**：完成全部高扇出单测拆分与集成用例归位，`high-import-fanout` 警告从 16 降至 0（单测最大本地导入数 16 → 4），CI 引用路径全部原位保留。
- **长期架构守卫**：新增 `tests/unit/decoupled-layers.test.mjs` 守护公开契约、模块层级边界与无环约束；托管清单更新至 132 个文件。

## 1.6.1 — 2026-12-30

### 测试卫生与耦合反馈闭环
- **Antigravity `Stop` 钩子反馈送达**：`Stop` 阶段将 `hygieneWarnings`、`redundancyWarnings` 及 `couplingMetrics` 中的高扇入（`high-test-fanin`）与大爆炸半径（`high-source-blast`）提示写入 `pending-notices.json`，由下一轮 `PreInvocation` 注入并一次性消费（不改变硬门禁判定）。
- **MCP 精简输出保留摘要**：`compactRun()` 在 `pass` 运行中按需保留精简 `hygieneWarnings` / `redundancyWarnings`（最多 5 条）及仅含 `high: true` 项的 `couplingMetrics`。
- **消除临时夹具误报**：`source-text-coupling` 忽略测试里来自 `tmpProject` / `tmpDir` / `mkdtempSync` 等临时目录辅助变量及 `backupDir` 的读取，继续准确检出对真实仓库源码的文本耦合。

### 测试脚本识别与门禁可靠性
- **显式测试脚本识别与快速失败**：通过 `shell-quote` 精准识别 `package.json` 中的显式测试脚本，支持确定性 `unevaluated` 运行快速失败与 CAS 缓存复用。
- **竞态修复与安装器同步**：修复 `autoBaseline` 与 `task_start` 竞态，对齐 pytest 集成测试至 `v1.6.0` 契约，并同步安装器中的测试规则文件。

### 核心状态路径解耦
- **下沉 `stateFor()`**：将 `stateFor()` 移至轻量模块 `project-store.mjs`（`gate-core.mjs` 保持兼容重导出），切断共享测试夹具对 `gate-core.mjs` 及其传递依赖的耦合。

## 1.6.0 — 2026-12-29

### 提交前 / 推送前门禁（`PreToolUse`）
- **双宿主事前把关**：Antigravity（`run_command`）与 ZCode（`Bash`）接入共享 `git-command-guard.mjs`（基于 Vendored MIT `shell-quote` + PowerShell 前置适配），精准识别 `git commit`（含 `--amend`）/ `git push`、`cd` / `Set-Location` / `git -C` 目标目录与部分暂存（`git add -p` 错位拦截）。
- **防绕过与零重跑闭环**：拒绝对 `--no-verify` / `-n` 放行（仅豁免 `--dry-run` 与 `TEST_GATE_SKIP=1`），并在 `commit → push → Stop` 全链路共享只读树指纹 CAS 快照实现 0 秒放行。

### 精准 CAS 缓存与消除重复全量
- **树内容寻址脱钩 `commit SHA`**：`workspaceEnvKey` 移除易变的 `commit SHA` 与基线 UUID，改绑只读 `computeTreeDigest`（`git ls-files --stage -z` / `git ls-tree -r -z` + 无 `-w` 的 `git hash-object`）。
- **消除 `shared-config` / `shared-code` 全绿死循环**：`FULL_PASSED_DELIVERY_ESCALATIONS` 补齐 `shared-config` 与 `shared-code`，确保全量跑绿后正确清理 `dirty` 与 `pending-edit.json` 并固化复用快照。
- **`package.json` 语义哈希与杂文件隔离**：仅对运行时关键字段求哈希（改 `version` / `description` 等纯元数据不废缓存、不升档全量），支持 Monorepo 子包作用域隔离；忽略无关未跟踪工具元文件；修复外层 `NODE_V8_COVERAGE` 隔离与 `effectiveBudgeted` 缩放问题。

### 自动基线推进、并发锁与分支隔离
- **提交后自动 Carryforward 推进**：提交落盘并验证通过后，自动以零重跑方式将 `protection.json` 推进至新 `HEAD`；受保护测试发生未批准改动时坚决返回 `frozen-test` 拒绝自动推进。
- **跨进程锁、分支隔离与召回率监控**：新增 `withFileLock`（`open('wx')` + PID 存活探测 + 过期 TTL 回收）保护共享状态；按 `protection-branches/` 隔离切换分支基线；新增建议性 `selectionRecall` 逃逸率度量（`< 90%` 输出提醒，不篡改门禁判定）。

### 开源组件替换与结构化输出
- **零依赖 MIT Vendor 库**：引入 `shell-quote`、`picomatch`、`compare-versions`、`parse-diff`（附完整 `LICENSE.*`），替换手搓 glob / semver / diff 解析逻辑。
- **运行器原生结构化输出与选测委派**：新增 Go `-v -json`、Vitest / Jest JSON、Mocha JSON、pytest JUnit XML 与 .NET TRX 解析；`stripAnsi` 切换为 `util.stripVTControlCharacters`；`discoverTestFiles` 优先使用 `git ls-files` 遵循 `.gitignore`；增强 Vitest `--changed` / Jest `--onlyChanged` / Nx & Turbo `affected` 原生委派。

## 1.5.3 — 2026-12-29

### 控制面板全面视觉重构
- **统一对齐检查更新弹窗设计语言**：抽离并复用双层表层节奏（外层 `var(--paper)` + 内嵌 `var(--surface)`）、圆形语义图标徽章（`.state-icon`）、细边语义标签与信息芯片（`.pill` / `.info-chip`）、图标引导提示条（`.callout`）、统一底栏（`.panel-footer`）与骨架/状态卡（`.skel-*` / `.state-card`），共享统一 Lucide 风格 SVG 图标库。
- **全视图一致性升级**：重构主状态卡（移除左侧粗彩条改为内嵌状态块与底栏）、总览 KPI 与趋势图、项目选择器、运行记录详情卡头、测试用例与保护基线详情弹窗、项目设置及全局设置页；修复侧栏导航重复图标与 390px 移动分段导航栏间距。
- **兼容性与无障碍优化**：补充旧版 WebView 的 `prefers-color-scheme: dark` 回退变量并保留宿主动态主题覆盖；将 `<= 768px` 顶栏按钮触控高度提升至 `44px`（`design.py verify` 0 错误、0 建议性警告）。

## 1.5.2 — 2026-12-29

### 更新弹窗优化
- **精简「已是最新」状态信息**：当无可用更新时隐藏 `更新大小 0 B` 标签，仅保留当前已安装版本大小（`当前版本`）；「发现新版本」与「更新完成」页继续展示真实更新大小 / 已同步大小。

## 1.5.1 — 2026-12-29

### 更新弹窗优化
- **更新弹窗视觉与信息优化**：弹窗标题统一显示项目名称 `e2e-suite`，移除冗余通道标签与核对时间文案。
- **更新大小实时展示**：在「已是最新」「发现新版本」「更新完成」页面直接展示本次更新大小 / 已同步大小与当前已安装版本占用大小（`installedBytes` / `totalBytes`）。

## 1.5.0 — 2026-12-29

### 架构收敛与只读边界
- **三模式统一收敛与常开收工把关**：合并原 L0–L5、`profile`、`deliveryMode`、`testScope` 等多轴配置为单一 `gateMode`（智能模式 `smart` / 标准模式 `standard` / 严格模式 `strict`，默认智能模式）；移除关闭自动检查入口（保留 `TEST_GATE_SKIP=1` 单次环境变量逃生阀）。核心设置收敛为 4 项（`gateMode`、`foregroundBudgetMs` 默认 20 分钟四档、`autoBaseline`、`namespaceWarnings`），仅保留 `global` / `project` 两层作用域（移除 `session` / `once`），旧配置只读兼容迁移。
- **100% 项目仓库只读边界**：移除插件向用户仓库写代码或写测试的 L3/L4/L5 写路径（移除 `task_backfill`、`task_correct_test`、`task_characterize`、`task_probe`、`task_repair`、`l5_assets` 及「功能模块」「目标守卫」重复模块）；保留只读任务验收（`task_start`/`task_verify`/`task_get`/`task_assets`）与「覆盖盲区提示」。

### 智能里程碑与安全加固
- **智能里程碑 6 条硬红线安全闭环**：`smart` 模式交付/提交时校验保护基线、安全子集入口、`file-cache` 与配置/入口未变、无高危/公开导出移除/未追踪非代码资产/受保护测试修改、无依赖图外新增代码、爆炸半径 `< 70%`；全部满足执行 100% 受影响闭环（无变更时复用并清理 `obligationPath`），任一命中安全升档全量。
- **严格模式公开导出移除拦截**：基于内置 AST 检测（支持多行导出、多声明变量、TS 类型导出及 monorepo 子目录 `./` 路径解析），在 `strict` 模式下对未重新导出的公开 API 移除直接拦截（`public-api-removed`），在 `smart` 里程碑下作为升档全量红线。
- **本机 HTTP 服务防护**：`http-server.mjs` 增加 `Host` 头回环校验，拦截非回环 `Host` 的 DNS 重绑定请求（返回 `403`）。

### 分析模型、面板与测试卫生
- **分析模型默认与脱敏过滤**：默认关闭、默认不限次调用（`maxCallsPerDay: 0`）、单次超时 15 分钟（`900000ms`），自动触发随 `gateMode` 联动；强制脱敏并支持 `excludePaths`（含 trailing-slash 目录、单/双通配符及 `prepare` 提交 diff 过滤）；移除 `dataScope` / `allowReview*` / `autoTriggers` 等冗余开关。
- **控制面板修复与脚本同步**：修复分析模型「不限次」默认继承态假脏与输入被吞、移除重复 `unlimitedCallsChk` ID、修复全局分析模型表单 `renderSeq` 守卫死锁；全局设置保存返回后自动刷新项目页 `revision` 与模式条，无变更保存改为本地提示，历史自定义 `foregroundBudgetMs` 动态保留兜底选项；修复 `protectionFor()` Windows TOCTOU 竞态与 `pending-notices.json` 原子写入；同步更新 `tools/verify-panel.mjs` 与 `README.md`。
- **测试卫生提示**：补齐 `PreInvocation` 测试卫生提示钩子与 `AGENTS.md` 单测解耦规范（仅提示不篡改门禁判定）。

## 1.4.9 — 2026-12-25

### 安全与权限收敛
- **封堵 `gate_model` 三条凭据/环境变量外泄链**：`env` 仅允许安全白名单环境变量；修改 `baseUrl` 且未传新 `apiKey` 时清除旧密钥；禁止跨 `baseUrl` 的 `copySecretFrom`；HTTP 通道拒绝草稿级 `env`/`copySecretFrom` 探测。
- **强化本地 HTTP 服务（`mcp-http`）与文件读取边界**：`safeProjectRel` 校验真实路径（`realpathSync.native`），`testCaseDetail` 仅允许读取测试文件并对输出脱敏；HTTP 模式拦截插件更新（`check_update`/`apply_update`/`channel_info`）及全局配置/技能写入。
- **强化 L5 候选与重放安全边界**：收紧危险代码静态拦截规则；`level < 2` 或 `assisted` 模式下拦截 `verify`/`propose_and_verify`；隔离门禁支持子目录工作区自动定位仓库根与 `node_modules` 链接；新生成测试文件采用 `0o644` 权限；缺陷计数排除已忽略项；扩展 `git-write-guard.cjs` 覆盖 `--git-dir`、`GIT_DIR` 与 `cp.exec`，补强日志与诊断脱敏。

### 双通道升级与工具链修复
- **修复 `applyChannelUpdate('dev')` 误删与并发竞态**：新增 `source`/`unknown` 布局守卫与并发互斥锁；`planDevUpdate` 校验 `layout` 一致性与旧文件 `sha256`（本地已修改文件保留至 `keptLocal`）；正式版与开发版更新均强制轨道亲和并保留本地 `plugin.json` 的 `name`；修复大小写重命名顺序与 Codex 布局过滤；增加 `buildHash` 校验、二进制文件检测、20 秒下载超时与 tag 分页。
- **修复工具链脚本**：`install-dev.mjs --antigravity-only` 正确写入 `source-repo.json` 与初始安装清单并移除硬编码路径；`update-manifest.mjs` 改用 `git ls-files` 并校验 `notes`/`root`/`tag`；`bump.mjs` 增加写回校验；`sync.mjs` 改用 semver 排序且非写入模式不建目录；`install.mjs` 清理残留 `hooks`/`catalog`。

### 门禁引擎、证据采集与面板修复
- **修复门禁引擎与证据采集**：修复 `e2eSuite.runner: "pytest"` 解析崩溃与 `observedFailureNames` 兜底返回结构错误；修复 `node-evidence.cjs` 在 `execFile(..., opts, cb)` / `exec(cmd, cb)` 重载下漏剥 `NODE_TEST_CONTEXT`；补齐 `auto-baseline.mjs` 1 小时预算上限、Stop Hook 超时（1320s）与失败工具调用过滤。
- **修复控制面板与 MCP Schema 缺口**：`modules_manage` 补齐 `id` 参数、`gate_model` 补齐 `maxInputChars` 参数（同时保持 `projectTools` 字节预算 `< 13,500 B`）、HTTP/wire Schema 支持不限时预算值；修复 Antigravity 无 `roots` 模式下 `project_pick_folder` / `project_recent` 被 `isToolVisibleInCatalog` 误拦的问题（`tools/list` 与 `callTool` 共享 `hostExtraTools()` 单一清单）；修复面板历史基线点击报错处理、`[object HTMLSpanElement]` 渲染、多处 `el()` 传参错误、`preview.ontoggle` 忙碌态等待与升级完成刷新提示；修复项目级 `enabledSkills` 启用状态覆盖全局禁用且不污染全局配置。

## 1.4.8 — 2026-12-25

### 重要修复（门禁自建基线/跑测误报根因）
- **嵌套 node --test 继承证据 reporter 与 NODE_TEST_CONTEXT 导致内部测试假失败（182 条失败根因）**：门禁证据探针 `node-evidence.cjs` 原先剥离孙进程 `NODE_OPTIONS` 时漏删了 `--test-reporter-destination`，且保留了 `NODE_TEST_CONTEXT`，导致测试内部再调用 `node --test`（跑临时子项目）时，内层测试被 Node 判为「递归调用」直接跳过，或把输出写进外层采集流造成 `unparsable`。现改为：`node-evidence.cjs` 在测试工作进程内清理本进程的 `NODE_OPTIONS` 中注入的 reporter/探针路径（保留 `git-write-guard`），并仅在孙进程未显式传入 `env` 时从继承环境中删除 `NODE_TEST_CONTEXT`；调用方显式传入的 `opts.env`（如内层门禁 `runGate` 自建证据采集环境）原样透传不做改写，彻底兼容测试内部嵌套调用门禁的场景。
- **等待上限（foregroundBudgetMs）放宽与交互整改**：上限由 20 分钟（1200000ms）放宽到 **1 小时（3600000ms）**；支持专属「不限时」档位（内部标记 `2147483647`，`0` 仍按原契约拒绝），仅对**手动运行、建基线、后台任务**生效，自动收工自动回落安全上限防止无限卡死。前端三处等待上限控件统一改为**预设档位下拉**（跟随上级 / 1 / 5 / 15 / 20 / 30 / 60 分钟 / 不限时），彻底移除「0.001–1200 秒」的 1 毫秒级输入框，杜绝误设 0.001 秒导致测试秒退。
- **git 写守卫误拦测试临时仓库（导致全量建基线 221 条假失败）**：此前 `git-write-guard.cjs` 与 Python `sitecustomize.py` 拦截 `git` 写子命令时不区分目标仓库，把测试在系统临时目录自建的夹具 git 仓库（`git init/add/commit`）也全部拦截（报 `E2E_GIT_WRITE_GUARD`）。这就是「裸跑 npm test 全绿、门禁 runGate / 建基线必报 200+ 用例失败」的真正原因（并非磁盘并发）。现改为按 `cwd` 与 `-C` 参数解析目标仓库路径，只拦截落在被保护仓库（含向上定位的仓库根）内的写操作，测试在外部临时目录自建 git 仓库正常放行；同时保留对被测仓库 `.git` 元数据的文件系统级写保护。
- **修补子目录/父目录逃逸绕过**：从子目录（如 `sub/`）注入守卫时，向上找到的 Git 仓库根目录现在也纳入写命令保护范围，防止测试用 `cwd: 仓库根` 绕过子目录守卫。
- **修复 Python 守卫子进程拦截失效**：Python `subprocess.Popen` 审计钩子参数不含 argv（原判断恒不生效），改为包装 `Popen.__init__` 精确读取 `args` 与 `cwd` 执行同样的目标仓库判定。

## 1.4.7 — 2026-12-25

### 新增与改进
- **主模型自助更新基线闭环（test_gate_reset）**：`test_gate_reset` 新增可选 `reason` 参数。主模型核实「用例改名/断言增强」并经用户同意后，调用 `test_gate_reset(reason)` 会先归档旧保护基线（保留 20 份）并清除，再自动闭环关联的测试保护类偏离告警（`coverage-reduced`/`frozen-test`/`assertion-review`，含已交主模型核实的 `sent` 状态），把核实结论写入 `resolutionNote`；闭环采用已解决归档而非写入 `dismissedSignatures`，不会永久屏蔽后续真实的同类偏离。随后主模型可直接调 `baseline_prepare` 建立新基线，无需用户去面板手点。
- **目标守卫自动核销覆盖 `sent` 状态**：后续完整检查全绿通过时，已交主模型核实但未闭环的偏离提醒也会一并自动核销。
- **修正工具描述与技能文档**：修正 `test_gate_run` 误导性的「更新基线」文案（实际不更新保护基线）；`gate-guide` 补充主模型合法重建基线四步流程、修正 `~/.e2e-suite` 数据目录说明；`test-namespace` 补充运行器/用例改名更新基线路径。

## 1.4.6 — 2026-12-25

### 修复
- **开发版差异同步保护轨道身份（plugin.json name）**：开发版插件清单的 `name`（如 `e2e-suite-dev`）决定轨道独立身份（反重力硬性要求目录名 == 插件名 == config.json 键名）。此前开发版差异同步直接用仓库原版 `plugin.json` 覆盖，会把开发版插件名改回 `e2e-suite` 导致轨道混淆或反重力插件失效，且每次检查都误报 1 个文件待更新。现改为以源清单为基础合并保留本地 `name`：其余字段（版本、hooks 等）照常增量同步，仅 `name` 不同不再误报差异。

## 1.4.5 — 2026-12-25

- **开发版与正式版双升级通道（代码包独立、数据全平台共享）**：面板「检查更新」改为三步商业级向导（1 选择通道 → 2 检测更新并展示更新说明 → 3 更新与生效提示）；支持「正式版（GitHub tag 增量更新，sha256 校验与回滚）」与「开发版（本机仓库精准差异同步，只写差异托管文件）」。新增 `tools/install-dev.mjs` 一键安装独立开发轨道（ZCode 独立缓存目录 `e2e-suite-dev`、反重力独立目录 `e2e-suite-dev`），绝不覆盖正式版目录；项目基线、测试用例、项目设置与运行历史统一存放在共享的 `~/.e2e-suite` 目录，跨开发版/正式版、跨 ZCode / 反重力 / GPT 完全一致。
- **修复 ZCode 官方安装目录被误判为源码仓库**：`detectPluginLayout` 结合 `.git` / 上级市场结构判断源码仓库，官方缓存目录（含多宿主清单目录）正确识别为 `zcode` 支持增量更新。
- **明确的生效与重启说明**：更新完成后区分「立即刷新面板界面」（重新拉取最新 `project.html` 即时生效）与「重启宿主平台」（后端常驻进程与 hooks 需重启宿主加载，明确告知平台名称且不丢数据）。

## 1.4.4 — 2026-12-25

### 测试入口与运行器契约
- **包装测试脚本正确识别**：`detect()` 支持读取 `node tools/run-tests.mjs` 等包装脚本内部的 `node --test` 调用识别为 `node-test`（也可在 `package.json` 声明 `e2eSuite.runner` 显式指定），不再因包装形式变化把运行器误降级为 `generic` 触发 `runner-changed`。
- **手动运行不再被 `runner-changed` 静默卡死**：主动点击「运行全部测试」遇到运行器变化时会实际执行一次（结果标记 `referenceOnly`、不更新保护基线并附说明）；自动收工保持保守拦截但返回完整原因与指引，面板总览卡片直接展示原因并提供「重建保护基线并运行」按钮。
- **快照字段完整落盘与运行轮转**：运行记录完整保存 `messages`/`nextAction`；`appendRun` 默认保留最新 200 条运行详情（可配 `E2E_SUITE_MAX_RUNS`），不再无限堆积。
- **唯一 `runGate` 触发入口规范**：`test-namespace` 技能、`gate-guide` 技能与架构文档补充测试入口脚本规范；新增静态守卫测试禁止绕过 `runGate` 裸跑测试命令（白名单隔离诊断除外）。

### 面板体验改造
- **折叠体系统一**：所有设置/资产区块统一为可折叠 `<details>`，使用统一一级 `.fold-main` 与二级 `.fold-sub` 样式；首次进入核心区块默认展开但均可自由折叠。
- **运行记录真分页与内联详情**：取消无限追加的「加载更多」，改为每页 20 条分页栏，默认只展示最近 50 次记录（更早走日期筛选）；详情直接紧贴所选记录行展开（去掉重复外层标题框，内部子折叠全部统一 `.fold-sub` 样式）。
- **总览交互**：柱状图改为最近 25 次自适应铺满、去掉横向滚动条；点击最近运行或柱子跳转到对应记录行、展开详情并高亮闪烁两次；L0–L5 按钮支持点击直接切换等级（缺条件一键补齐确认）；修复「一键启用 L5」因 runner 名称不一致被误判无基线而锁灰的问题（按钮始终可点，缺基线自动引导建基线）；总览新增进行中任务横幅。
- **任务页收纳（方案 A）**：移除独立「任务」标签页（标签精简为 4 个），手动建任务与查找功能折叠收进「运行记录」页的「按条件验收任务（高级）」折叠框，后端 `task_*` 工具保留不变。
- **基线历史与详情弹窗**：每次覆盖或重置保护基线自动归档旧版本（保留最近 20 份）；新增「查看基线详情」弹窗展示当前基线概要、可搜索用例列表（状态标注）与历史基线记录。
- **资产页重构与用例资产**：新增「测试用例资产」默认展开区（合并保护基线用例、项目测试用例与 L5 已应用回归资产），每页 10 条分页，点击弹窗查看用例源码片段；「回归资产候选（L5）」折叠收纳候选草稿，去掉 4 宫格 KPI 和「手动登记缺陷」入口（已应用的回归测试并入用例资产展示），「已记录的缺陷」支持一键「忽略误登记」。
- **模型与列表减负**：技能库改为搜索 + 每页 8 条分页；删除统计区「让分析模型汇总原因」、模型表单「输入问题快速测试分析」与「最近分析记录」（`gate_model analyze` 后端工具保留兼容）；「客户端与会话」升级为「运行环境与连接状态」卡，显示面板/后端版本一致性（不一致自动展开提醒重启）、宿主能力与设置保存位置；「设置历史」改为紧凑折叠 + 分页 5 条并直接概括改动字段。

## 1.4.3 — 2026-12-24

- **运行记录内联详情**：运行详情与复核表单改为展开在所选记录行下方的子折叠（「运行详情与复核」），不再跳到列表底部；记录被筛选出当前列表时仍回退显示详情。
- **统一模型命名与辅助解读说明**：前端统一称「分析模型」（清理「门禁模型」等混用文案）；运行详情的分析入口改为「分析模型辅助解读（可选）」折叠区，明确说明它只生成排查建议、不修改门禁判定/保护基线/复核结论；不限次数时显示「不限次数」而非「剩 999999 次」。
- **无法评估文案**：未执行测试且无法评估的运行统一显示为「无法评估 · 未执行测试」，替代含义模糊的「结果未知」。

## 1.4.2 — 2026-12-24

- 修复面板增量更新在真实发布上因 GitHub raw 文件地址缺少仓库内 `e2e-suite/` 目录前缀导致下载 404（自动回滚、未损坏本地文件）的问题；同时排除 Antigravity 布局中不属于它的 `hooks/hooks.json`。

## 1.4.1 — 2026-12-24

- **面板内增量更新**：顶栏新增「检查更新」，从最新发布 tag 的 `update-manifest.json` 校验并展示版本、更新说明与增量差异（新增/更新/删除文件清单）；确认后仅写入变化的托管文件、只删除旧版本托管文件中本地未改动的部分，自动备份并在校验失败时回滚；完成后提示重启宿主生效。新增 `tools/update-manifest.mjs` 生成/校验清单，`bump.mjs` 发版时自动刷新，CI 校验清单一致性。
- **一键批量复核待复核拦截**：运行概况与运行记录页新增「一键交给分析模型复核」，一次处理全部尚未复核的 `block` 运行；仅写入 `confirmed` / `false-block`（标注 `source: gate-model`，可人工改判），跳过已复核与非拦截记录，受每日模型额度约束并在额度耗尽时停止报告剩余条数；模型不可用或未启用时友好提示且不写库。

## 1.4.0 — 2026-12-22

- 严格或 L5 自主收工时拦截零执行、缺少执行汇总和测试入口变更，包含托管任务。默认模式显式告警。Node 和 pytest 测试运行增加 Git 写入防护。
- 修改前健康基线之后的提交若已有失败，可保留原基线并隔离符合条件的失败。任务结果分别报告需求、原有功能保护和项目健康。仅完整通过签发 `verified`。
- 旧测试断言变化与新增失败同时出现时，保留失败清单并要求复核。新增历史依赖风险提示、恢复与复发记录、运行代码构建摘要。
- 新增静态未覆盖边界分析与已有方法边界改动保护（`boundary-review`）：已有方法出现未覆盖的符号/归零或组合条件改动时暂不签发 `verified`，并在 `assessment.boundaryGaps` 提示参数级边界缺口；`task_backfill` 支持按独立业务预期补充边界测试并拒绝自动推导预期值。
- 新增无感自动基线（`autoBaseline`，默认开启）与 `HEAD` 快照建基线（`fromHead` / `background`）：无基线项目在编辑或打开面板时自动在后台基于隔离的干净 `HEAD` 副本建立保护基线，支持已有未提交改动的中途接入项目且不触碰工作区；并自动清理 Git 提交后的过期 `dirty` 标记。
- 补齐计划方法后可重试尚未生成文件的自动补测。修复提示提供关联失败摘要和实现文件。过滤错误输出中的常见凭据格式，旧任务读取时也过滤失败摘要。
- 本地升级工具仅清理已迁移的内置技能目录，保留其他自定义技能；`lib/`、`mcp/` 托管代码目录同步时清理孤儿旧文件。预览安装不再创建目标目录。
- **判绿可信度与安全边界收尾**：pytest 全部 `xfailed` 不再被当作通过；根级配置文件（如 `tsconfig.json`）改动不再被 `clean-turn` 放行；`describe`/`it` 嵌套测试可正常建立保护基线；工作树恢复干净后自动清理幽灵脏标记；`.git` 写入守卫对测试孙进程保持生效并拦截测试内写类 `git` 子命令，只读 `statSync`/`existsSync` 不再误报；自动基线采集期间执行重置后旧结果不再复活；同一项目并发 Worker 工具调用串行互斥；`E2E_SUITE_TOOLSET=daily` 精简目录同时拦截列表外 `tools/call`；HTTP 无 token 时拒绝本机网页跨域来源；`npm test` 仅收集 `tests/` 下用例。

### 宿主、面板与技能编排

### 新增
- **测试控制面板**：最近 50 次判定与耗时图、待复核队列、任务创建与最近任务切换、缺陷关联的候选登记与内容预览。窄屏适配 320 px 起，加入浏览器交互回归测试。
- **Antigravity 原生自动收工检查**：接入 `PostToolUse` 与 `Stop` 钩子，仅对宿主会话挂载的工作区目录执行自动收工检查；面板单独选择的目录和浏览到的子目录明确标记为手动运行，避免误报自动保护。
- **首用项目发现与目录浏览**：Antigravity 无 `roots` 时可列出本机已保存项目或调用系统文件夹选择器，支持子目录面包屑逐层定位、`Esc` 清空搜索与回车直达。
- **控制面板交互升级**：新增交付检查/局部反馈入口、工作区与门禁诊断折叠区（联动提醒、待检文件、抖动隔离、日志尾部）、主从分栏运行记录与原位复核、资产与技能编排页（L5 候选资产确认式应用/撤销、缺陷登记与技能阶段筛选）、原生 `<dialog>` 确认弹窗及支持键盘切换的无障碍标签栏。
- **独立全局设置与引导跳转**：顶栏新增「全局设置」入口（项目选择页与详情页均可打开），集中配置全局检查策略、功能模块、目标守卫与分析模型；项目设置只改当前项目，并提供带高亮定位的「去全局设置 →」跳转。
- **L5 解锁清单与一键补齐**：总览 L0–L5 等级条下展示解锁条件清单（保护基线、运行模式、任务内修复、修复上限），支持一键在当前项目补齐条件启用 L5；未运行/未知/拦截记录支持按原因聚合筛选。
- **分析模型辅助复核与运行原因汇总**：复核框支持「让分析模型建议结论」预填（人工确认后提交）；可选开启「自动复核未复核拦截」（默认关闭，仅写确认拦截/误拦，标注模型来源且允许人工改判，人工结论仍锁定不可改）。
- **分析模型参数扩展**：每日请求上限支持「不限次数」（`maxCallsPerDay: 0`）；新增单次上下文长度设置（`maxInputChars` 最高 128000）与推理强度选项（`reasoningEffort`：默认/low/medium/high，按提供商映射，默认不传参）。
- **`.slnx` 项目识别与测试探测**：`isProjectAnchor()` 与 `detect()` 支持 `.slnx` 解决方案文件，与 `.sln` 一致走 `dotnet test`。

### 修复
- 回归候选需要目标用例在缺陷提交失败、在修复提交通过的记录。仅其他测试通过时拒绝验证，旧版缺少用例证据的未应用候选须重新验证。
- 修复受限嵌入窗口的弹窗关闭、刷新时历史与复核状态不同步、设置草稿丢失和模型字段无法恢复继承等问题。明确本地明文密钥的存储方式。

### 变更
- **门禁模型分作用域配置**：`gate_model` 读取结果新增 `layers` 与 `secrets` 原始分层信息；全局配置移至独立「全局设置」页，项目配置仅修改当前项目层并支持「重置为全局默认」，严格按当前作用域真实凭据显示/清除密钥。
- **连接测试凭据保护**：`gate_model` 的 `test_connection` 在草稿 `baseUrl` 与已保存密钥所属地址不一致时不再自动借用已存密钥，防止凭据外发；短密钥预览不回显片段；遗留配额计数迁移为坑位记录后不再重复累加。
- **重置工具边界收敛**：`project_reset` 通过 `projectAppTools` 单独导出（保持 `projectTools` 为 22 个且 `< 13.5 KiB`），仅在宿主声明 MCP Apps UI 能力时暴露；命令行与无 UI 客户端统一使用 `test_gate_reset`。

## 1.3.1 — 2026-12-20

### 新增
- **Antigravity 原生控制面板入口**：为 `project_overview` 增加 `com.google.antigravity/ui` 入口声明（右侧边栏 `aux_pane` 与左侧导航栏 `global` 均显示「项目测试」）。
- **宿主主题自适应**：`project.html` 在握手与 `ui/notifications/host-context-changed` 时自动同步宿主明暗主题与 CSS 变量。

## 1.3.0 — 2026-12-20

### 新增
- **项目控制台与分层持久配置（Phase 1–2）**：接入本机持久存储与 MCP/UI 控制台（`project.html`），支持 L0–L5 等级、个人全局/项目共享/本机当前项目/会话/单次作用域、版本校验、变更撤销与运行历史详情。
- **修改前保护与复核指标（Phase 3）**：支持干净 Git 提交的 `baseline_prepare`、影响范围选测、缺用例/断言变更保护（`coverage-reduced` / `assertion-review`）、后台严格复验（`project_resume`）及人工复核统计（`run_review`）。
- **L3 自主补测与 L4 任务内限定修复（Phase 4.0–4.12）**：接入 `task_assets` / `task_start` / `task_backfill` / `task_correct_test` / `task_probe` / `task_verify` / `task_repair`；支持多文件批量 `edits`、计划补测、故障输入级历史保护、diff 驱动高价值输入选择、风险分级预算以及中英文通用分段需求解析。
- **L5 可验证测试资产闭环（Phase 5）**：解锁 `level: 5` 能力门控（需 `autonomous` + `taskRepair` + 正数预算 + 保护基线，共享配置不可越权提权）；新增 `l5_assets`，打通 `run_review` 缺陷指纹去重归并、隔离 `git clone --local` 重放验证（`bugCommit` 失败 + `fixedCommit` 通过 + 常规入口发现）、L5 授权应用、选测规则并入门禁与审计回退；普通成功任务 `extraSummaryCalls === 0`。
- **可选独立门禁分析模型（Phase 5）**：新增默认关闭、零外部依赖的 `gate_model`（支持 `openai-compatible` / `anthropic` / `gemini` / `custom-bearer` 与 `api-key` / `env` / `authorized-host`），密钥独立存 `0o600` 文件永不回显，HTTPS 限定（本机除外），支持 `dataScope`、每日预算与断连安全降级（不改变确定性门禁判定）。
- **多运行器证据与宿主兼容矩阵（Phase 6）**：补齐 `vitest`、`jest`、`gotest`、`dotnet`（含中英文汇总与无 `.sln` 独立测试 `.csproj`）执行证据与 `passedNames`；为 `vitest` 与 `jest` 开放 `expectedTests` 和 `baseline_prepare`；新增只读 `gate-cli.mjs doctor` 与 `host-compat.mjs` 兼容/降级矩阵（严格区分已验证与未验证外部宿主）。

### 变更
- MCP 项目工具（共 22 个）支持 `compact` / `full` / `repair` 视图与精简 Schema（`< 13.5 KiB`）；`server.mjs` 支持异步工具响应。
- `assertion-history` 扩展支持 Jest/Vitest `expect(...)` 断言链、`.ts`/`.tsx`/`.jsx` 自动发现与 Vitest `file > case` 标识对齐。
- `project.html` 集成开发流畅度统计、L5 资产与缺陷闭环、独立门禁模型配置与宿主降级信息。

### 工程
- `tasks.mjs` 拆分为 `tasks.mjs`、`repair-scope.mjs` 与 `task-backfill.mjs`，降低单文件复杂度。
- 双平台 CI（Node 20/22 × Ubuntu/Windows）覆盖 233 项 Node 测试与 38 项 pytest 集成测试，并保留五处版本号一致性校验。

## 1.2.5 — 2026-10-21

### 修复
- **TIA 子集跑测会造出"假回归"**：子集红且基线不完整时，旧实现用子集结果建立 `partial` 基线，
  之后跑到另一模块时，那条既有红不在基线里，被判成新增失败打回。现改为：子集红且无完整基线时
  **退回全量跑测**再建基线；判定阶段遇到 `partial` 基线或"只有签名的不可解析基线"时，
  用本次全量结果**补全**基线（`baseline-completed`），不再误报新增。
- **pytest 失败名被断言消息污染**：`FAILED f::t - assert 1 == 2` 原先整行当比对 key，
  断言值一变就成了"新增失败"。现在 key 只用 `file::test`，断言消息单独放在 `message` 字段。
- **canary-bootstrap 永远无法被发现**：detached 判定用的是全文匹配，而该技能正文里
  必须引用"家族契约（e2e-suite-暂停）"来解释自脱离，导致整份文件被判为已脱离。
  改为只匹配**标题行**。新装环境此前只能发现 18 个成员，现为 19 个。
- **Bash/sed/生成器改文件不触发门禁**：PostToolUse 只覆盖 Edit/Write，外部写入不记脏，
  Stop 时命中 `clean-turn` 直接放行（假绿）。现在无脏标记时用 `git status` 兜底判断工作区是否变化；
  `TEST_GATE_GIT_CHECK=0` 可关闭。
- **门禁自身崩溃会阻塞会话**：Stop hook 现在捕获 `runGate` 异常，按 `unevaluated` 放行并告警
  （此前未捕获异常导致非零退出 = 会话卡住），违背"门禁坏了不卡人"的承诺。
- **构建失败被 clean-turn 吞掉**：构建红时不再清除脏标记，避免下一回合"没再改文件"直接放行。
- **前后端改动面误报**：`src/` 下的 React/Vue 源码（`.tsx`/`.vue` 等）不再计入 backend 侧，
  改一个前端组件不会再让 `jointE2eSuggested` 变成 true。

### 变更
- `tools/install.mjs` 默认**不再**把家族技能复制到 `~/.zcode/skills/`（插件整包已自带，
  双份副本会导致发现顺序不确定）；需要旧宿主兼容时加 `--legacy-skills`。
- `tools/sync.mjs` 以插件缓存为唯一数据源（`~/.zcode/skills/` 仅在缓存不可用时退回）。
- Stop hook 超时 900s → 1200s，`.mcp.json` `timeoutMs` 900000 → 1200000：
  CMake 栈最坏 360(构建)+240(测试)+240(抖动重跑)=840s，原上限已无余量。
- `test_gate_run` 的 MCP 描述明确标注它会更新基线/绿史/脏标记（不是只读查询）。
- 家族契约成员表补全 test-namespace / tdd-loop / canary-bootstrap，移除尚未实现的
  `platform-setup` 条目；`suite-contract.md` 与总控 SKILL.md 的成员清单对齐。

### 工程
- 测试迁到 `tests/unit/`（符合本项目自己的命名空间规范），`npm test` 改用通配符交给 runner 发现。
- 新增 `.github/workflows/test.yml`：Node 20/22 × Ubuntu/Windows + 版本号一致性检查。
- `package.json` 加 `engines.node >= 20.11`（代码使用 `import.meta.dirname`）。
- 补 6 条回归测试覆盖上述修复；原有 2 条恒真/未真正验证的用例已改为真实断言
  （构建失败状态机改为注入式假计划，可完整验证首红→打回→恢复）。
- 写入路径不再对非源码文件（图片/压缩包/大文档）整份读入内存做命名空间判定。

## 1.2.4 — 2026-10-20

### 新增
- `CHANGELOG.md`：对外行为沿革集中到版本历史，README 只留现状说明与流程。

### 变更
- **canary-bootstrap 收尾从"自删目录"改为"自脱离"**：技能随插件装缓存后，删缓存文件会被下次
  更新/重新部署整体拉回，"永久消失"语义失效。现改为契约块改名（`家族契约（e2e-suite）`→
  `（e2e-suite-暂停）`，与 e2e-env-setup 同款机制），脱离发现名单稳定成立且重触发幂等。
- **维护工具跟随安装现实**：`sync.mjs` / `install.mjs` 的数据源从已删除的 dev-default-plugins
  市场路径改为读 `installed_plugins.json` 解析 e2e-suite 实际安装缓存（版本目录动态跟随）。
  install 增加版本门控：仓库版本 ≠ 已安装版本时不推（防"清单 1.2.3、内容 1.2.4"缝合怪），
  提示走正式发布路径。两工具在此修正前对当前环境均已静默失效。
- 文档陈旧措辞清理：suite-contract / gate-preflight 中"test-gate 插件"改为"e2e-suite 插件（test-gate 门禁）"，
  修复 suite-contract §三 列表被"三点五"节割断的结构错误。

### 工程
- `.gitattributes`（`text=auto eol=lf` + 二进制白名单）：消除每次 commit 的 CRLF 警告刷屏。

## 1.2.3 — 2026-10-20

### 新增
- **test-namespace 独立技能**：测试文件放置与命名的完整指引（目录层级、各语言绑定表、禁止写法、
  "如何确认测试真的被执行"的核验方法）。description 命中"新建/移动测试、测试没跑起来、审查测试树"即触发，
  任意平台加载家族技能的 agent 都能拿到规范，而不只靠 hook 报警。
- 门禁命名空间检查（v1.2.2 引入）扩展豁免目录：`tests/mocks`、`__mocks__`、`factories`、`__fixtures__`。

### 变更
- **命名空间检查改为内容判定**：读文件内容识别测试声明（`test(` / `def test_` / `#[test]` / `[Fact]` / `TEST(` 等）
  才认定为测试文件。此前按路径+命名判定，会把 `tests/` 下的 `setup.js`、`mocks/`、`factories/`、`helpers.js`
  等合法非测试文件误报——现在只检测测试文件，绝不打扰普通项目代码（宁可漏报，绝不误报）。
- 家族编排成员 18 → 19（test-namespace 入列，phase=design）。

## 1.2.2 — 2026-10-20

### 新增
- **测试文件命名空间规范**：`tests/<层级>/`（unit/api/e2e/ui）+ 各语言镜像命名。初版为
  harness-scaffold 下的 reference 文档，四处技能引用（tdd-loop / harness-scaffold / gate-guide / suite-contract）。
- **门禁命名空间警告**（均不拦截，`TEST_GATE_NS=0` 可关）：写文件时（PostToolUse）即时提醒、
  收工时（Stop）在 `nsWarnings` 里汇总。两类：`test-outside-namespace`、`test-will-not-be-discovered`。
- TIA（pytest）源文件→测试映射支持 `tests/unit/`、`tests/api/` 等嵌套层级。

## 1.2.1 — 2026-10-18

### 新增
- `tools/bump.mjs`：一条命令统一五处版本号（package.json / 两份 marketplace.json / plugin.json / server.mjs），
  支持 `--dry` 与 `--check`。ZCode 的插件更新是版本号驱动，五处漏改一处就等于这次更新没人能收到。
- bump.mjs --check 接入回归测试，漏改版本号即红灯（门禁会拦）。

### 变更
- 仓库根新增 `package.json`：此前仓库没有任何测试栈锚点，门禁对本仓库报 `no-test-stack`——
  自己写的回归测试从未被门禁保护。补锚点后 `detectedRunner=node-test`，回归测试纳入门禁。
- README 补发版流程与客户端更新三步（含"重启宿主"的必要性）。

## 1.2.0 — 2026-10-18

### 新增
- **unevaluated 第三态**：门禁无法评估（测试器缺失、超时 ETIMEDOUT、输出溢出 ENOBUFS、输出不可解析）
  不再折叠成 `pass`；hook 放行会话但显式告警，CLI 以 exit 3 区分。gate-preflight 产物分支同步支持。
- **多运行器失败名解析**：jest / vitest / mocha / `node --test` / pytest / cargo / go / dotnet / CMake
  各用各的解析器，名字剔除耗时后缀。此前 npm test 一律套 jest 符号行，`node --test` 恒红被误判成
  抖动永久放行、vitest/mocha 解析不出名字。
- `lib/family.mjs`：家族成员发现与 **before/after 真拓扑编排**（支持 phase 名/成员名/逗号列表/括号注释，
  成环回退相位序并报告 conflicts）。此前 `before` 被完全忽略，14/15 条 after 声明失效。
- 回归测试套件 `tests/gate-core.test.mjs`（node --test，初版 13 条，逐缺陷对应）。

### 修复
- 构建首次失败被永久放行：现按"首红登记、之后打回"的基线生命周期处理，构建恢复后基线自动作废。
- TIA 子集跑测全绿误清基线、伪造绿史：子集绿一律不动基线、不写绿史。
- sync.mjs 会用旧运行时覆盖仓库：默认改为只报告、`--force` 才写入；`mcp/` 永不反向同步。
- Stop hook 超时 660s 无余量（构建 360s+测试 300s 恰好相等）→ 900s；`.mcp.json` 同调。
- 跨盘符编辑被记为项目内改动（Windows `path.relative` 返回绝对路径）；`findRoot` 上溯深度 6→12。
- `skipDirtyCheck` 死参数落地。

## 1.1.0 — 2026-10-18

### 新增
- MCP 工具 `family_skills`：家族成员发现（扫描插件自带 / `~/.zcode/skills` / 项目 `.zcode/skills` 三根，
  解析契约块）与编排计划返回。detached 与无契约块成员不入列。

## 1.0.0 — 2026-10-18

### 初始发布
- **测试门禁（test-gate）**：Stop hook 收工把关——PostToolUse 记脏、自动检测测试栈
  （npm/pytest/cargo/go/dotnet/CMake/make）、首红立基线、只拦新增失败、全绿清基线、
  绿后红打回、抖动重跑隔离（flakyHits≥2 进隔离区、连续 10 绿回炉）、TIA 影响面选择（pytest/go）。
- **技能家族**：总控 frontend-backend-e2e（契约式动态发现与编排）+ 契约化成员：
  blackbox-e2e-test、negative-path-test、persistence-boundary-test、streaming-channel-test、
  ux-acceptance-test、visual-design-review、visual-regression、api-contract-diff、report-render、
  test-case-design、perf-probe、canary-bootstrap、canary-calibration、whitebox-suite、
  harness-scaffold、tdd-loop、tool-config-guide、e2e-env-setup（detached）。
- 门禁技能三件套：gate-guide（使用与恢复）、gate-preflight（家族 env 槽联动体检）、tdd-loop。
- MCP 三工具 `test_gate_status` / `test_gate_run` / `test_gate_reset`；平台无关判定引擎 + `gate-cli`。
- 仓库即插件市场（`.claude-plugin/marketplace.json` 兼容双查找路径）。
