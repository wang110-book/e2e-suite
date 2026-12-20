# Phase 5 · L5 持续维护可验证的测试资产与可选独立门禁模型

从 [4.12](phase-4-12.md) 提交 `d7a50ea` 开始。保持版本号 `1.2.5` 和草稿状态，不合并 `main`。

## 1. L5 可验证测试资产闭环（`e2e-suite/lib/l5-assets.mjs`）

将 `capabilities(level: 5)` 解锁为显式授权等级（仍需 `mode: autonomous`、`taskRepair: true`、`repairLimit > 0` 与有效保护基线；共享配置 `.e2e-suite/config.json` 无法越权提升至 L5）。

全部 L5 状态按项目隔离保存在 `<E2E_SUITE_HOME>/projects/<projectDigest>/l5/`：

- **缺陷归并（`reportDefect`）**：接入 `run_review`（`missed` / `false-green`）与 `l5_assets`。按 `[module, behavior, failureSignature]` 归一化指纹去重归并重复上报，完整保留每次来源与运行证据；普通成功任务不产生重复候选，`extraSummaryCalls === 0`。
- **候选资产池（`proposeCandidate`）**：支持 `regression-test`、`selection-rule`、`shared-method` 三类候选，初始状态始终为 `candidate`，绝不自动应用。
- **隔离重放验证（`verifyCandidate`）**：
  - `regression-test`：使用独立临时 `git clone --local` + 隔离 `E2E_SUITE_HOME` 分别在 `bugCommit` 与 `fixedCommit` 上运行常规测试入口（`gate-cli.mjs --ci`）。仅当 **缺陷提交失败且命中目标用例**、**修复提交通过**、**常规入口发现并执行该测试文件** 三项同时成立时晋升为 `verified`；缺样本则标记 `unreproducible` 并保持候选。
  - `selection-rule`：重放全部历史样本，严格要求命中漏跑目标且不丢失任何已有选测覆盖；缺样本保持 `candidate`，覆盖缩减则 `rejected`。
  - `shared-method`：在隔离 `HEAD` 副本上通过常规全量测试入口验证无回归。
- **受控应用与回退（`applyCandidate` / `revertAsset`）**：仅 L5 授权且状态为 `verified` 的候选可应用；写入前记录文件快照/规则快照及不可变审计日志。撤销可精确恢复前一状态（新建文件删除，覆盖文件还原，选测规则移除），保留验证与撤销审计，不影响其他项目。
- **真实门禁接入（`gate-core.mjs`）**：已应用的 `selection-rule` 会在 `testScope: 'affected'` 下并入 pytest TIA 与满足安全条件的 `node --test` 选测目标；任何目标文件缺失或存在风险文件均安全回退全量。

## 2. 可选独立 API / 授权模型门禁分析（`e2e-suite/lib/gate-model.mjs`）

默认关闭（零外部依赖，仅使用 Node 20+ 内置 `fetch`），不影响未配置用户的零额外调用体验：

- 支持 `openai-compatible`、`anthropic`、`gemini`、`custom-bearer` 与 `api-key` / `env` / `authorized-host` 三种认证模式。
- 配置与密钥仅保存在本机 `global` 或 `project` 作用域（密钥单独存放在 `0o600` 的 `gate-model.secret.json`），绝不写入 `.e2e-suite/config.json`，永不回显明文。
- URL 仅允许 `https://`（及本机 `localhost` / `127.0.0.1` / `[::1]` 的 `http://`）。
- 支持 `dataScope`（`summary-only` / `diff-and-errors`）、`maxCallsPerDay`、`timeoutMs`、`maxOutputTokens`、`maxInputChars`。
- **故障安全降级**：网络异常、超时、HTTP 非 2xx 或超每日预算时返回 `{ ok: false, degraded: true, gateVerdictUnchanged: true }`，绝不改变确定性测试门禁判定。

## 3. MCP 工具与控制台

- 新增 `l5_assets`（`summary` / `report_defect` / `propose` / `verify` / `apply` / `revert`）与 `gate_model`（`get` / `configure` / `test_connection` / `analyze`）。
- `mcp/server.mjs` 支持异步工具返回值（供 `gate_model` 的 `test_connection` 与 `analyze` 使用）。
- `mcp/project.html` 在「总览」新增 **L5 资产与缺陷闭环** 面板，在「设置」新增 **独立门禁模型（可选）** 配置与连接测试面板。
