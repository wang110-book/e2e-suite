# Phase 9 · 门禁选测、基线推进与提交前拦截开发文档

> **文档状态**：设计定稿（待实施）
> **起草日期**：2026-12-29
> **基线版本**：`v1.5.3`（提交 `22b1d49`）
> **硬约束**：严格遵守开源社区成熟范式与“禁止重复造轮子”原则；保持 `e2e-suite/` 零 `npm install` 自包含；保持对用户项目仓库 **100% 只读**（不写 `.git/hooks`、不落配置文件）。

---

## 一、背景与现状体检

### 1.1 触发事故（`v1.5.3` 复盘）

`v1.5.3` 发版提交 `22b1d49` 后，Stop Hook 触发了无效的重复全量跑测：

1. 因发版修改了 `package.json`、`marketplace.json` 及各插件清单，命中 `e2e-suite/lib/gate-core.mjs`（L1236–L1241）的 `riskReason() === 'shared-config'`，智能模式安全升档执行 409 项全量测试（运行记录 `1798537290893-e81696a6-e7c9-4478-b6a1-1b4e3ff3bbf3`，耗时 409s）。
2. **409 / 409 全部通过**，但最终判定返回 `decision: "unevaluated", reason: "shared-config"`。
3. 由于 `e2e-suite/lib/smart-schedule.mjs`（L8–L20）的 `FULL_PASSED_DELIVERY_ESCALATIONS` **漏掉了 `shared-config` 和 `shared-code`**，导致三处收尾逻辑同时失效：
   - `gate-core.mjs:2721` 未调用 `clearMarker()`（`dirty` 残留）；
   - `gate-core.mjs:1399-1402` 的 `fullPassed` 为 `false`，未调用 `context.finishEdit()`（`pending-edit.json` 残留）；
   - `gate-core.mjs:1342` 与 `L1794` 均未持久化/复用 `verifiedKey` 快照。
4. 下一轮 Stop Hook 再次要求重新挂载同一套 409 项全量测试；且工作区未跟踪工具文件 `design-system/e2e-suite/.generation` 混入 `dirtyFiles`，触发 `hasUntrackedNonCodeAsset` 阻断增量。
5. 附带发现：自举运行 `gate-cli.mjs run .` 时，外层 `diffCoverage` 的 `NODE_V8_COVERAGE` 与单测 `smart-hub-smoke`（`tests/unit/unittest-and-stop-handoff.test.mjs:465`）内的嵌套探测互相干扰，导致该单测误走 `deferred-full-run`。

### 1.2 已对齐开源标准的 12 项既有能力（必须保留、直接复用）

| # | 已有能力 | 对标开源范式 | 源码位置 |
| :-: | :--- | :--- | :--- |
| 1 | 运行时按文件依赖图与内容寻址缓存 | Datadog ITR / `pytest-testmon` / Bazel CAS | `e2e-suite/lib/test-cache.mjs`、`node-evidence.cjs`、`e2e_pytest_deps.py` |
| 2 | 纯新增测试快路径（`new-tests-only`）与智能里程碑 6 红线 | Nx Affected + Datadog ITR Fallback | `e2e-suite/lib/smart-schedule.mjs`、`gate-core.mjs`（`planSmartMilestone`） |
| 3 | 并发互斥与慢套件原生后台任务卡移交 | CI Async Check / Non-blocking Watch | `e2e-suite/lib/gate-core.mjs`（`findActiveRun` / `background-handoff`）、`gate-cli.mjs` |
| 4 | 改动行覆盖率（Diff Coverage） | Codecov Patch Coverage | `e2e-suite/lib/diff-coverage.mjs`、`e2e_py_diff_cov.py` |
| 5 | 缓存与保护基线物理分离 + 隔离干净 HEAD 快照建基线 | Codecov / Chromatic | `e2e-suite/lib/auto-baseline.mjs`、`project-store.mjs` |
| 6 | Carryforward 结转推进与按文件批准引擎 | Codecov Carryforward / Chromatic Approve / Jest `-u` | `e2e-suite/lib/baseline-advance.mjs`、`continuity.mjs` |
| 7 | 反假绿、防弱断言与 AST 公开 API 移除检测 | API Extractor / 严格 CI 契约 | `e2e-suite/lib/assertion-history.mjs`、`code-ast.mjs`、`e2e_py_ast.py`、`evidence.mjs` |
| 8 | 历史失败与抖动用例隔离 | BuildPulse / Datadog Flaky Management | `e2e-suite/lib/fault-history.mjs`、`gate-core.mjs` |
| 9 | 对用户仓库 100% 只读 + 测试期 Git 写保护 | 只读沙箱 CI 原则 | `e2e-suite/lib/git-write-guard.cjs`、`test-safety.mjs` |
| 10 | 硬判定层与建议层彻底解耦 | ESLint Warning vs Error / SonarQube Advisory | `e2e-suite/lib/test-hygiene.mjs`、`gate-core.mjs`（`checkNamespace`） |
| 11 | 内核与多宿主薄壳解耦 | Ports & Adapters | `e2e-suite/lib/gate-core.mjs` + `hooks/` + `mcp/` + `gate-cli.mjs` |
| 12 | 零外部运行时依赖 + 单一轴心三模式收敛 | 极简配置原则 | `gateMode` + 4 核心配置项 + 内置 `vendor/acorn.mjs` + Python `ast` |
| 13 | Vitest / Jest 原生受影响测试委派（已实现） | 运行器原生选测 | `gate-core.mjs:918-953`（`selectVitest` `--related`、`selectJest` `--findRelatedTests`） |

### 1.3 偏离开源标准的 7 项现存缺陷（本次重构靶点）

| # | 缺陷 | 偏离的标准 | 影响与代码位置 |
| :-: | :--- | :--- | :--- |
| 1 | `workspaceEnvKey` 将 `git commit SHA` 编入缓存键 | CAS 只绑定树内容与环境，不绑 commit | `commit` 后即使代码一字节未变，快照立即作废（`smart-schedule.mjs:152-169`） |
| 2 | `advanceBaseline()` 已实现但未接入主流程自动推进 | 基线随已验提交自动 Carryforward 推进 | `protection.json` 停在旧提交，后续小改动误报 `frozen-test`（`baseline-advance.mjs:250`） |
| 3 | 仅在事后 `Stop` 追跑，缺 `PreToolUse` 事前把关 | 事前漏斗（`pre-commit` / `pre-push`） | AI 先提交未验代码，再被 `Stop` 追着补跑全量（`hooks.json`、`antigravity.mjs`、`gate-hook.mjs`） |
| 4 | `FULL_PASSED_DELIVERY_ESCALATIONS` 漏 `shared-config` / `shared-code` | 全量跑绿必须消标并固化复用 | 409/409 全绿仍残留脏标记并死循环重跑（`smart-schedule.mjs:8-20`） |
| 5 | `package.json` 整文件求 SHA-256 | Nx `namedInputs` / 运行时语义字段哈希 | 发版仅改 `version` 也会炸毁整库 `file-cache`（`test-cache.mjs:152-162`、`gate-core.mjs:1236`） |
| 6 | 未跟踪本地杂文件混入 `dirtyFiles` | 只对 staged / tracked 代码及声明资产判定 | 如 `.generation` 触发 `hasUntrackedNonCodeAsset`，一票否决增量（`gate-core.mjs:1966`） |
| 7 | `git push` 缺少已验快照 0 秒放行与漏验兜底闭环 | `commit` 与 `push` 共享同一内容指纹缓存 | 存在提交后推送再触发二次全量的风险，且无法拦住绕过检查的裸提交 |

---

## 二、核心原则：开源社区优先与禁止重复造轮子清单

遵循 `AGENTS.md`（零 `npm install` 自包含插件目录）与“**能直接用原生/成熟开源，绝不自研**”原则，按三档优先级选型：

### Tier 1 · 直接调用系统 / Git / 运行器原生能力 & 复用仓内模块

| 需求 | 借用/复用对象 | 禁止的做法 |
| :--- | :--- | :--- |
| CAS 树内容指纹 | Git 原生 `git write-tree` / `HEAD^{tree}` + 现有 `workspaceFileHashes` SHA-256 | 禁止把 `git commit SHA` 编入缓存键，禁止自研 VCS 树算法 |
| 暂存区与忽略规则识别 | Git 原生 `git diff --cached --name-only -z` + `git check-ignore --stdin -z` | 禁止手写 `.gitignore` 解析器或自行拼接 `git status` |
| 非 Node/Python 运行器选测 | 保留并复用已有 `selectVitest`（`--related`）/ `selectJest`（`--findRelatedTests`）；继续直调运行器原生能力：<br>- Vitest：`--changed`<br>- Jest：`--onlyChanged`<br>- Go：`go test -json ./...`（原生 `GOCACHE`）<br>- Monorepo：`nx affected -t test` / `turbo run test --filter` | 禁止为 Vitest / Jest / Go / Nx / Turbo 自研静态依赖图解析器 |
| 基线结转与批准 | 直接复用仓内 `e2e-suite/lib/baseline-advance.mjs`（`advanceBaseline` / `approveBaselineFiles`） | 禁止重写第二套基线推进或合并逻辑 |
| AST 解析 | 继续复用仓内 `e2e-suite/lib/vendor/acorn.mjs` 与 Python 标准库 `ast` | 禁止正则匹配 JS/TS/Py 源码语法 |
| 后台任务流式执行 | 直接复用 `e2e-suite/lib/gate-cli.mjs run <root> --full --stream` | 禁止在 `hooks/` 或新模块里私自 `spawn` 测试命令绕过 `runGate()` |

### Tier 2 · Vendor 轻量 MIT 单文件开源库（放 `e2e-suite/lib/vendor/` + 附 `LICENSE.*`）

与现有 `e2e-suite/lib/vendor/acorn.mjs` + `LICENSE.acorn` 保持完全一致的零依赖引入规范：

| 需求 | 推荐 Vendor 库 | 许可证与理由 | 禁止的做法 |
| :--- | :--- | :--- | :--- |
| `PreToolUse` shell 命令解析 | **`shell-quote`**（裁剪适配 PowerShell / bash 常见语法） | MIT，极小体积零依赖；可准确切分链式命令（`&&` / `;` / `\|`）、环境变量前缀、`git -C <dir>`、`--dry-run`、引号内文本（如 `echo "git commit"`） | 严禁用脆正则匹配整条 `CommandLine` 字符串 |
| 补充路径通配/忽略过滤 | **`picomatch`** 或 **`ignore`**（仅在 `git check-ignore` 无法覆盖的自定义排除规则时启用） | MIT，遵循标准 glob / `.gitignore` 规范 | 禁止继续堆砌易错的手写路径正则 |

### Tier 3 · 严格对齐开源社区成熟范式

| 领域 | 对齐标杆 | 落地准则 |
| :--- | :--- | :--- |
| 钩子漏斗分层 | **Husky + Lefthook + Merge Queue** | 编辑时轻提示 → `commit` 前快检/已验复用（不卡高频提交）→ `push`/合入兜底全量 |
| 配置语义失效 | **Nx `namedInputs` / Turborepo `globalDependencies`** | 只对影响运行时的配置字段求哈希，纯元数据修改不触发全量失效 |
| 基线更新与人工确认 | **Codecov Carryforward + Chromatic Approve + Jest `-u`** | 缓存每次刷新；基线仅在已验提交通过时 0 秒结转推进，旧测试变更必须人工批准 |

### 2.1 仓内现存手搓逻辑替换清单（6 处，禁止继续维护自研轮子）

| # | 当前手搓代码 | 源码位置 | 替换为原生能力 / MIT 开源组件 |
| :-: | :--- | :--- | :--- |
| 1 | 8 套终端文本正则解析器（`parseJest` / `parseVitest` / `parseGo` / `parseDotnet` / `parseMocha` / `parsePytest` / `parseCargo` 等） | `e2e-suite/lib/gate-core.mjs:455-545` | 全面改用运行器原生结构化输出：<br>- Go：`go test -json ./...`<br>- Vitest：`--reporter=json --outputFile=<tmp>`<br>- Jest：`--json --outputFile=<tmp>`<br>- Mocha：`--reporter=json`<br>- pytest：`--junitxml=<tmp>`（或现有插件直吐 JSON）<br>- .NET：`--logger "trx;LogFileName=..."`（消除中英文输出差异） |
| 2 | 手搓 `stripAnsi` 正则（漏清 OSC 8 链接与部分 256 色序列） | `e2e-suite/lib/gate-core.mjs:455` | Node.js 20.12+ 原生 `util.stripVTControlCharacters(str)`（`node:util` 零依赖；20.11 回退兼容） |
| 3 | 手搓 `globToRegExp()` 路径匹配器（不支持 `{a,b}`、`!` 否定、`[a-z]`） | `e2e-suite/lib/gate-model.mjs:32-46` | Node 22+ 原生 `path.matchesGlob()` 或 Vendor 单文件 MIT **`picomatch`** + `git check-ignore`，全仓统一复用 |
| 4 | 手搓 `semverParts()` / `compareSemver()`（不支持 `-rc.1`/`+build`，与 `tools/sync.mjs` 重复） | `e2e-suite/lib/plugin-update.mjs:33-40`、`tools/sync.mjs` | Vendor 轻量 MIT **`compare-versions`**（~100 行零依赖），统一插件与 `tools/` |
| 5 | 手搓 Unified Diff 解析 `parseDiffChangedLines()`（含空格/中文引号路径、重命名、二进制易错） | `e2e-suite/lib/diff-coverage.mjs:22` | Vendor 轻量 MIT **`parse-diff`**（~150 行零依赖），配合 `git diff -U0 --no-ext-diff --no-color` |
| 6 | 手写目录忽略清单 `SKIP_DIRS` 与多处状态拼接 | `e2e-suite/lib/test-cache.mjs:21-40` | 直接调用 Git 原生 `git ls-files --cached --modified --others --exclude-standard -z` / `git check-ignore` |

---

## 三、三模式策略全景与量化可靠度指标

| 模式 | 目标回归检出可靠度 | 速度 / 体验定位 | 一句话心智 |
| :--- | :---: | :--- | :--- |
| **智能（`smart`）** | **~90–93%** | 极速优先（日常目标 `< 25s`，提交优先依赖闭环） | 日常快检；提交前走 100% 受影响闭环，踩硬红线才全量 |
| **标准（`standard`）** | **~96–98%** | 均衡推荐（日常不卡，进历史前 100% 过全量） | 日常跑完整受影响增量；每次提交前必过全量 |
| **严格（`strict`）** | **~99%+** | 零妥协把关（不信任任何子集省略） | 日常收工和每次提交一律全量 + 全部质量红线硬拦截 |

### 全场景逐项对照表（16 种场景）

| # | 场景 / 触发条件 | **智能（`smart` · ~90–93%）** | **标准（`standard` · ~96–98%）** | **严格（`strict` · ~99%+）** |
| :-: | :--- | :--- | :--- | :--- |
| 1 | 纯文档 / 注释 / 非代码文件改动 | 跳过（0 秒放行） | 跳过（0 秒放行） | 跳过（0 秒放行） |
| 2 | 零新增改动 / 命中同内容指纹绿灯快照（`verified-unchanged`） | 跳过（0 秒复用放行） | 跳过（0 秒复用放行） | 跳过（0 秒复用放行） |
| 3 | 日常 `Stop` · 仅新增独立测试文件 | 增量：只跑新增测试 | 增量：只跑新增测试 | 全量：跑完整套件 |
| 4 | 日常 `Stop` · 局部代码改动（`file-cache` 命中，波及 `< 70%`） | 增量：受影响测试；超 25s 慢预算按高优截断（最多 8 文件） | 完整增量：100% 受影响测试（不截断） | 全量（超 25s 走后台任务卡） |
| 5 | 日常 `Stop` · 大改动 / 共享配置 / 冷缓存 / 无法映射 | 核心单测冒烟；超慢全量 `deferred-full-run` 暂缓至提交前 | 不暂缓，直接全量（超 25s 走后台任务卡） | 强制全量（超 25s 走后台任务卡） |
| 6 | 日常 `Stop` · 不支持 `file-cache` 的运行器 | 透传运行器原生选测；不可映射且慢时暂缓至提交前 | 透传运行器原生选测；不可映射直接全量 | 强制全量 |
| 7 | `PreToolUse: git commit` · 已验且树指纹一致 | 命中闭环或全量绿灯快照 → 0 秒放行 | 命中全量绿灯快照 → 0 秒放行 | 命中严格全量绿灯快照 → 0 秒放行 |
| 8 | `PreToolUse: git commit` · 局部改动且依赖图闭合 | 拦截并跑 100% 受影响闭环（不截断），通过后放行 | 拦截并跑全量（超 25s 走后台任务卡），通过后放行 | 拦截并跑严格全量，通过后放行 |
| 9 | `PreToolUse: git commit` · 踩硬红线 | 安全升档全量（跑一次全绿即清标） | 全量（跑一次全绿即清标） | 全量 + 删公开导出硬拦截 |
| 10 | `PreToolUse: git commit` · 仅改 `package.json` 元数据 | 不算 `shared-config`、不废 `file-cache` | 不废 `file-cache`（标准提交本身仍走全量） | 仍走全量 |
| 11 | 提交落盘后 · 保护基线刷新 | 无未批准 `frozen-test`/断言弱化/覆盖下降 → 自动 Carryforward 至新 `HEAD`（0 秒） | 同左（自动结转至新 `HEAD`，0 秒） | 同左（自动结转至新 `HEAD`，0 秒） |
| 12 | `PreToolUse: git push` | 待推 `HEAD` 树指纹已验绿或基线已到 `HEAD` → 0 秒放行；未验裸提交则拦截补验 | 要求 `HEAD` 有全量绿灯，有则 0 秒放行 | 要求 `HEAD` 有严格全量绿灯，有则 0 秒放行 |
| 13 | 提交/推送后的 `Stop` | 复用同树指纹快照 → 0 秒放行，绝不追跑 | 同左 → 0 秒放行 | 同左 → 0 秒放行 |
| 14 | 增量 / 子集跑红 | 立即拦截，不自动升档浪费时间 | 立即拦截，修后复验 | 本身全量，直接硬拦截 |
| 15 | 质量红线力度 | `frozen-test` / 回归 / 假绿拦截；删导出触发升档全量；卫生仅提示 | 同智能 + 提交前核对覆盖减少/断言弱化 | 假绿、删断言、覆盖下降、删公开导出、跳过受保护用例一律硬拦 |
| 16 | 分析模型与逃生阀 | 失败与高危盲区自动诊断；支持 `TEST_GATE_SKIP=1` | 仅手动触发；支持 `TEST_GATE_SKIP=1` | 异常/提交全自动审查；支持 `TEST_GATE_SKIP=1` |

---

## 四、增量 vs 全量客观判定标准

### 4.1 允许走增量的 3 项前提（必须全部满足）

1. **有可信依赖图**：`file-cache-v1.json` 已预热且 `runtimeFingerprint` 与 `semanticConfigHash` 未变；或运行器支持原生 `--changed` / `--onlyChanged` / `affected`。
2. **改动范围闭合**：全部待检代码文件都在依赖图内（或属于纯新增独立测试文件 `new-tests-only`），且无未批准的 `frozen-test`。
3. **爆炸半径受控**：受影响测试占比 `< 70%`（避免选测本身成本接近甚至高于全量，同时控制漏检风险）。

### 4.2 必须升档全量的 5 条硬触发器

1. **全局运行时配置或依赖变动**：锁文件、编译/测试框架配置、运行环境版本升级、或 `package.json` 的运行时字段变更。
2. **冷缓存 / 映射失效**：无保护基线、首次运行、缓存清空、新增生产文件未入图、或测试入口变更（`entryChanged`）。
3. **爆炸半径超阈值**：受影响测试数 / 总测试数 `>= 70%`。
4. **公共夹具或受保护测试变更**：共享 `fixtures` / `mocks` / `helpers` / `harness` 变动或 `frozen-test`。
5. **关键质量红线命中**：公开导出接口移除（`droppedExports`）或严格模式提交/收工。

### 4.3 `package.json` 语义哈希规范

对齐 Nx `namedInputs`，同步应用于 `test-cache.mjs`（`computeTrackedConfigHash`）与 `gate-core.mjs`（`riskReason`）：

- **参与哈希与 `shared-config` 判定的运行时字段**：
  `type`、`main`、`module`、`exports`、`imports`、`bin`、`scripts`、`dependencies`、`devDependencies`、`peerDependencies`、`optionalDependencies`、`overrides`、`resolutions`、`engines`、`packageManager`、`workspaces`、`jest`、`vitest`、`mocha`、`ava`、`tap`、`babel`、`eslintConfig`、`browserslist`、`sideEffects`、`files`。
- **豁免字段（纯元数据，改它们不废缓存、不升档全量）**：
  `version`、`description`、`keywords`、`author`、`contributors`、`homepage`、`repository`、`bugs`、`license`、`funding`、`private`、`_comment` 等。
- **兜底**：若 `package.json` 解析失败（非法 JSON），保守回退为整文件 SHA-256 并判为 `shared-config`。

### 4.4 未跟踪非代码杂文件隔离

- `git commit` 校验时，优先以 `git diff --cached --name-only -z` + 已跟踪未提交变动作为待检集合；
- 工作区中未跟踪且被 `.gitignore` 忽略、或明显不属于代码/测试/运行资产的工具元文件（如 `.generation`、临时预览缓存等），不得触发 `hasUntrackedNonCodeAsset` 一票否决增量；
- 真正的未跟踪源码文件或新增测试文件仍纳入检查。

---

## 五、缓存（Cache）与基线（Baseline）双轨生命周期

### 5.1 职责拆分

- **缓存（`file-cache-v1.json` + 内容指纹快照）管速度**：每次测试跑完立即更新已执行文件的 `(依赖内容哈希 → PASS/FAIL)`；只要内容指纹未变，跨越 `commit`、`push`、`Stop` 全链路 0 秒复用。
- **基线（`protection.json`）管信任**：**日常未提交编辑绝不自动改写基线**；仅在「已验提交落盘」时自动 Carryforward 推进，或在「旧测试被有意修改/删除」时由用户显式批准（`approveBaselineFiles`）。

### 5.2 CAS 缓存键脱钩 `git commit SHA`

改造 `e2e-suite/lib/smart-schedule.mjs` 的 `workspaceEnvKey()`：

- **移除 `commit` 字段**（保留 `runtime`、`plan.runner`、`plan.test.cmd/args`、`plan.build`、`protection.id`、`strict`、`gateMode` + `semanticConfigHash`）；
- `workspaceContentKey` 绑定 **树内容摘要**（`git write-tree` / 文件 SHA-256 集合 + 上述环境键）；
- 补齐 `FULL_PASSED_DELIVERY_ESCALATIONS`：加入 `'shared-config'` 与 `'shared-code'`，保证任何全量跑绿路径都能正常调用 `clearMarker()`、`context.finishEdit()` 并持久化可复用快照。

### 5.3 提交后基线自动 Carryforward 推进协议

当满足以下全部条件时，自动调用 `baseline-advance.mjs` 的 `advanceBaseline(root)`：

1. 当前 `HEAD` 已较 `protection.commit` 前进（`hasAncestor(root, protection.commit, head)`）；
2. 待推进树内容已通过当前模式要求的验证（`smart`：闭环或全量绿；`standard`/`strict`：全量绿），且 `testResult === 'passed'`；
3. 不存在未批准的 `frozen-test`、断言弱化（`assertion-review`）或覆盖减少（`coverage-reduced`）；
4. 仅含未跟踪工具杂文件时允许忽略其对 `cleanRevision` 的误挡（仍要求无未提交的 tracked 代码改动）。

推进结果：继承旧基线未变文件证据 + 合并本轮已验/新增文件（**零重跑**），锚定至新 `HEAD`。

---

## 六、全链路钩子架构（Antigravity + ZCode 双宿主）

```mermaid
flowchart TD
  Edit["编辑文件 (PostToolUse)"] --> Mark["记脏 + 写时卫生提醒 + 后台初始化基线"]
  Mark --> StopDev{"日常收工 (Stop)"}
  StopDev -->|"smart"| SmartFast["增量快检 / 超慢暂缓"]
  StopDev -->|"standard"| StdInc["100% 受影响增量"]
  StopDev -->|"strict"| FullRun["强制全量 (超 25s 后台任务卡)"]

  SmartFast --> CommitCmd["执行 git commit"]
  StdInc --> CommitCmd
  FullRun --> CommitCmd

  CommitCmd --> PreCommit{"PreToolUse: git commit"}
  PreCommit -->|"已命中当前模式 CAS 快照"| AllowCommit["0 秒放行提交"]
  PreCommit -->|"未验证或仅旧子集"| RunGateReq["拦截并按模式运行测试 (smart 闭环 / std+strict 全量)"]
  RunGateReq -->|"通过并写入 CAS 快照"| CommitCmd
  RunGateReq -->|"失败"| Fix["修复代码并复验"]

  AllowCommit --> Advance["自动 Carryforward 推进 protection.json 至新 HEAD"]
  Advance --> PushCmd["执行 git push"]
  PushCmd --> PrePush{"PreToolUse: git push"}
  PrePush -->|"HEAD 已验绿或基线已推进"| AllowPush["0 秒放行推送"]
  PrePush -->|"绕过检查的未验 HEAD"| RunGateReq

  AllowPush --> StopEnd["收工 (Stop) 命中同快照 -> 0 秒放行"]
```

### 6.1 宿主契约对齐表

| 宿主 | 事件与匹配器 | 放行输出 | 拦截输出 |
| :--- | :--- | :--- | :--- |
| **Antigravity** | `PreToolUse`（`matcher: "run_command"`） | `{"decision":"allow"}`（exit 0） | `{"decision":"deny","reason":"..."}`（exit 0） |
| **ZCode / Claude Code** | `PreToolUse`（`matcher: "Bash"`） | exit 0 | exit 2 + stderr 说明拦截原因与最短验证命令 |

- 两者共享同一核心判别模块 `e2e-suite/lib/git-command-guard.mjs`（零重复逻辑）。
- 严格保留 `TEST_GATE_SKIP=1` 单次逃生阀，且对 `git commit --dry-run`、`git push --dry-run`、非提交/非推送子命令（如 `git log`、`echo "git commit"`）一律直接放行。
- 慢套件（预计 `>= 25s`）在 `PreToolUse` 拦截时返回清晰指令：挂载 `gate-cli.mjs run <root> --full --stream` 至后台任务卡，跑绿后再次执行 `git commit` 即可 0 秒命中 CAS 快照放行。

### 6.2 关键边界场景与工程兜底（6 项补漏）

1. **部分暂存（`git add -p` / Staged vs Working-Tree 错位）**
   - 对标 `lint-staged` / `pre-commit`：提交前比较暂存区与工作区；若一致直接复用工作区，若存在同文件部分暂存或混合未暂存改动，基于 `git write-tree` 隔离快照验证真实将要提交的内容（或拦截提示先完成暂存），杜绝“测了 `A+B` 却提交了未验的纯 `A`”。
2. **特殊 Git 历史操作与分支切换**
   - `git commit --amend`：同样改写 `HEAD` 树内容，走同套提交前门禁与基线推进；
   - `git commit --no-verify`：AI 常以此跳过 `.git/hooks`，`PreToolUse` **严禁因 `--no-verify` 放行**（仅认 `TEST_GATE_SKIP=1`）；
   - 分支切换 / `rebase` / `merge` / `pull` / `reset`：当 `HEAD` 跳出当前 `protection.commit` 祖先链时，按**分支 / 祖先链**维护基线快照，自动切换对应基线或在后台干净快照重建，避免误报 `unrelated-baseline`。
3. **Windows `pwsh` 与跨平台 Shell 语法适配**
   - `shell-quote` 面向 POSIX sh；在 Windows `pwsh` 下需补充一层极薄的 PowerShell 前置规范化（处理 `$env:TEST_GATE_SKIP='1'; git commit`、`& "git.exe" commit`、反引号转义等），保证双平台解析准确。
4. **Monorepo 子包配置与多工作区路径**
   - 将 `package.json` 语义配置哈希与依赖失效按子包作用域隔离（修改 `packages/a/package.json` 的依赖不应废掉 `packages/b` 的 `file-cache`）；
   - `PreToolUse` 解析 `cd sub && git commit`、`git -C <dir> commit` 并与 `workspacePaths` 正确映射。
5. **多 Agent / 并发会话状态文件锁**
   - 对标开源 **`proper-lockfile`**：在写入 `protection.json`、`file-cache-v1.json` 等共享状态时，采用原子锁文件（`mkdir` / `open('wx')`）+ PID 存活探测 + 过期 TTL 回收，避免多窗口或 `/swarm` 并发覆盖丢数据。
6. **可靠度指标真实度量与自适应校准（`selectionRecall`）**
   - 对标 **Datadog ITR / Meta PTS**：每次全量/手动/CI 跑出失败时，反查上一次增量选测是否覆盖了该失败文件，累计计算真实增量召回率（`selectionRecall`）并展示于控制面板统计区；
   - 当某仓库 `smart` 模式真实召回率跌破 **90%**（表明存在较多隐式全局依赖）时，自动提示用户切换至 `standard` 或补充 `sharedGlobals`。

---

## 七、分阶段实施路线与精确文件变更清单

### P0 · 防重复全量与精准缓存（优先消除痛点）

| 文件 | 改动要点 |
| :--- | :--- |
| `e2e-suite/lib/smart-schedule.mjs` | 1. `FULL_PASSED_DELIVERY_ESCALATIONS` 补齐 `'shared-config'`、`'shared-code'`；<br>2. `workspaceEnvKey` 移除 `commit` 字段，改为纯内容寻址 CAS 键（绑定 `semanticConfigHash`） |
| `e2e-suite/lib/test-cache.mjs` | `computeTrackedConfigHash` 对 `package.json` 改为运行时语义字段规范化 JSON 哈希 |
| `e2e-suite/lib/gate-core.mjs` | 1. `riskReason()` 结合语义 diff 判断 `package.json`；<br>2. 过滤未跟踪非代码工具元文件避免误触发 `hasUntrackedNonCodeAsset`；<br>3. 修复外层 `diffCoverage` 开启 `NODE_V8_COVERAGE` 干扰单测 `smart-hub-smoke` 嵌套探针的问题 |

### P1 · `PreToolUse` 提交前 / 推送前门禁（Antigravity + ZCode）

| 文件 | 改动要点 |
| :--- | :--- |
| `e2e-suite/lib/vendor/shell-quote.mjs` + `LICENSE.shell-quote` | Vendor 轻量 MIT 单文件库 |
| `e2e-suite/lib/git-command-guard.mjs` | 基于 `shell-quote` + 极薄 PowerShell 前置适配，提取真实 `git commit`（含 `--amend`）/ `git push` 与 `-C`/`cd` 目录；处理部分暂存（`git write-tree` 校验）、拒绝对 `--no-verify` 放行，仅豁免 `--dry-run` 与 `TEST_GATE_SKIP=1` |
| `e2e-suite/hooks/antigravity.mjs` | 新增 `PreToolUse`（`run_command`）处理分支，返回 `allow` / `deny` |
| `e2e-suite/hooks/gate-hook.mjs` | 新增 `PreToolUse`（`Bash`）处理分支，exit 0 / exit 2 |
| `e2e-suite/hooks/hooks.json` | 注册 `PreToolUse` 钩子配置 |

### P2 · 基线自动 Carryforward 推进、并发锁与分支隔离

| 文件 | 改动要点 |
| :--- | :--- |
| `e2e-suite/lib/project-store.mjs` | 参考 `proper-lockfile` 实现原子状态锁（`open('wx')` + PID 存活探测 + 过期 TTL），保护 `protection.json` 与 `file-cache-v1.json` 并发写 |
| `e2e-suite/lib/baseline-advance.mjs` | 允许 `cleanRevision` 忽略无关未跟踪工具元文件；按分支/祖先链管理基线快照；强化与 CAS 快照的直接结转衔接（零重跑） |
| `e2e-suite/lib/gate-core.mjs` | 在提交落盘且通过对应模式验证（无未批准 `frozen-test`/弱断言/覆盖下降）后，自动触发 `advanceBaseline()`；反查全量失败记录 `selectionRecall` 并在召回率 `< 90%` 时给出切换建议 |

### P3 · 结构化输出与开源/原生组件替换（消除 6 处手搓）

| 文件 | 改动要点 |
| :--- | :--- |
| `e2e-suite/lib/gate-core.mjs` | 1. 将 `parseJest`/`parseVitest`/`parseGo`/`parseDotnet`/`parseMocha`/`parsePytest` 迁移至原生 JSON/JUnitXML/TRX 输出；<br>2. 将 `stripAnsi` 切换为 `util.stripVTControlCharacters`；<br>3. 复用已有 `selectVitest`/`selectJest` 并补充 Vitest `--changed`、Jest `--onlyChanged`、Go `-json` 原生缓存及 Nx/Turbo `affected` 直调（与 Monorepo 子包 `package.json` 作用域隔离） |
| `e2e-suite/lib/gate-model.mjs` | 移除手搓 `globToRegExp`，切换为 `path.matchesGlob()` 或 Vendor MIT `picomatch` + `git check-ignore` |
| `e2e-suite/lib/plugin-update.mjs`、`tools/sync.mjs` | 移除手搓 `semverParts`/`compareSemver`，统一为 Vendor MIT `compare-versions` |
| `e2e-suite/lib/diff-coverage.mjs` | 移除手搓 `parseDiffChangedLines`，统一为 Vendor MIT `parse-diff` |
| `e2e-suite/lib/test-cache.mjs` | 用 Git 原生 `git ls-files --cached --modified --others --exclude-standard -z` / `git check-ignore` 替代手写 `SKIP_DIRS` |

---

## 八、验收标准与测试矩阵

每个阶段落地时必须补齐对应公开行为测试（遵守 `AGENTS.md`：单测与模块一一对应、先查重再新增、不弱化既有保护断言）：

1. **重复全量回归测试**：`smart` 模式下修改 `package.json`（含 `scripts`）后跑全量 100% 通过 → 必须清理 `dirty` 与 `pending-edit.json`，第二次 `Stop` / `runGate` 直接返回 `verified-unchanged`（零重跑）。
2. **`commit → push → Stop` 零重跑闭环测试**：提交前跑绿 → 执行 `git commit` → 执行 `git push` → 触发 `Stop`，全程仅实跑 1 次测试。
3. **`package.json` 语义哈希测试**：仅修改 `version` / `description` 时不失效 `file-cache`、不判 `shared-config`；修改 `dependencies` / `scripts` / `exports` 时立即失效并升档全量。
4. **未跟踪杂文件隔离测试**：存在未跟踪非代码工具元文件（如 `.generation`）时，不误触发 `hasUntrackedNonCodeAsset` 阻断增量闭环或 `advanceBaseline`。
5. **`git-command-guard`（`shell-quote`）解析测试**：覆盖 `echo "git commit"`（不误拦）、`git log`（不误拦）、`git commit --dry-run`（不误拦）、`TEST_GATE_SKIP=1 git commit`（放行）、`cd sub && git commit -m "x"`（准确识别目标目录）、`git -C sub push origin main`（准确识别）。
6. **自动 Carryforward 推进基线测试**：提交前门禁通过 + `git commit` 后，`protection.json` 自动推进到新 `HEAD` 且零重跑；若存在未批准的 `frozen-test`，必须拒绝自动推进并要求人工确认。
7. **外层 V8 覆盖率隔离测试**：在 `gate-cli.mjs run .` 自举全量模式下，`smart-hub-smoke` 单测稳定通过（不再误走 `deferred-full-run`）。
8. **部分暂存与特殊 Git 操作测试**：覆盖 `git add -p` / staged 与工作区不一致、`git commit --amend`、`git commit --no-verify`（仍拦截）、切分支/`rebase` 后不误报 `unrelated-baseline`。
9. **PowerShell 命令解析测试**：覆盖 `$env:TEST_GATE_SKIP='1'; git commit`、`& "git.exe" commit`、反引号转义与 `cd sub && git commit` 多工作区路径识别。
10. **Monorepo 与并发锁测试**：子包 A 修改 `package.json` 依赖不废掉子包 B 的 `file-cache`；双进程并发写入 `protection.json` / `file-cache-v1.json` 不丢数据、不留僵尸锁。
11. **`selectionRecall` 召回率度量测试**：模拟全量跑出此前增量漏检的失败文件，确认召回率统计准确且 `< 90%` 时输出升级提醒。
12. **开源/原生组件替换回归测试**：结构化解析（Go JSON / Vitest JSON / Jest JSON / pytest JUnitXML / dotnet TRX）、`util.stripVTControlCharacters` 清除 OSC 8 序列、`picomatch` `{a,b}` 与 `!` 否定规则、`compare-versions` 预发布号排序、`parse-diff` 含中文/空格路径与重命名。

**提交前仓库一致性检查**（必跑）：

```pwsh
node tools/update-manifest.mjs
node tools/update-manifest.mjs --check
node tools/bump.mjs --check
node tools/run-tests.mjs
```

---

## 九、风险与非目标（Non-Goals）

- **不写用户仓库**：绝不自动安装 `.git/hooks/pre-commit` 或 `.git/hooks/pre-push`，绝不往项目目录写入门禁配置。
- **不引入外部运行时安装**：`e2e-suite/` 保持零 `npm install`，仅允许按 MIT 协议 Vendor 轻量单文件库并附完整许可证。
- **不在未提交编辑态刷基线**：保护基线的自动推进严格限定在「已验通过的提交落盘且无未批准测试改动」之后。
- **不替代远端 CI Merge Queue**：本地三模式用于把缺陷挡在开发与提交早期；团队协作的主干权威全量校验仍建议保留在 GitHub Actions / Merge Queue。
