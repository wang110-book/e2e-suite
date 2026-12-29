---
name: gate-guide
description: 测试门禁和只读任务验收指南。当用户要求开发功能并保护已有行为、核对回归、复验任务、查询或恢复门禁状态时使用。Explains the three gate modes, read-only repo policy, task verification, and gate recovery.
---

# 测试门禁指南（gate-guide）

## 核心原则

1. **对用户项目仓库 100% 只读**：测试插件既不替主 AI 修改业务源码，也不替主 AI 编写或覆盖测试文件。所有写入严格限定在 `~/.e2e-suite/`（配置、保护基线、运行记录、复核记录、依赖缓存）。
2. **收工自动检查常开**：改完代码结束回合时自动触发门禁检查（仅单次应急逃生使用环境变量 `TEST_GATE_SKIP=1`）。
3. **不靠削弱测试消红**：不要通过删除断言、跳过测试或随意重置基线来消除回归。

## 三种运行模式（单轴统筹全插件）

- **`smart`（智能模式，默认）**：
  - 日常编辑收工：基于运行时依赖图与 `file-cache` 精准选测，慢套件可按预算快验或暂缓极重全量。
  - 交付 / 提交里程碑：先校验 **6 条硬安全红线**（存在保护基线、运行器支持安全子集、`file-cache` 就绪、配置/入口未变、无高风险改动/公开导出删除/未跟踪非代码资产/冻结测试改动、无未纳入依赖闭环的新代码文件、受影响测试占比 < 70%）。任一红线命中则**安全升档全量**；全部通过则执行 **100% 受影响测试闭环**（绝不做预算截断）。
  - 分析模型联动（启用时）：失败诊断与高危覆盖盲区自动辅助。
- **`standard`（标准模式）**：
  - 日常编辑收工：运行完整受影响测试（不做预算截断或核心单测降级）。
  - 交付 / 提交里程碑：固定运行全量测试。
  - 分析模型联动（启用时）：仅在手动点击排查/复核时调用。
- **`strict`（严格模式）**：
  - 每次收工与交付强制运行全量测试（跳过子集选测与复用捷径）。
  - 假绿（无用例执行、缺汇总、测试入口变更等）、删断言、覆盖下降、移除公开导出接口（`public-api-removed`）一律硬拦截。
  - 分析模型联动（启用时）：失败诊断、覆盖盲区与交付复核均自动触发。

## 三种判定结果

- `pass` — 全绿 / 失败都在保护基线或抖动隔离区内 / 抖动复验翻绿 / 本回合无改动。
- `block` — 新增失败、回归、构建失败、冻结测试被改、或严格模式拦截假绿 / 移除公开导出（hook 以 exit 2 打回）。
- `unevaluated` — 门禁无法评估（测试器缺失、执行超时、输出不可解析等）。默认不伪装成绿灯，需人工核对。
- 涉及受保护测试或基线/入口变更（`frozen-test` / `assertion-review` / `coverage-reduced` / `runner-changed`）且结果携带 `nextAction.askPrompt` 时，须通过 `ask_question` / `AskUserQuestion` 向用户发起确认，不得擅自绕过或削弱测试。

## 只读任务验收流

- `task_assets` — 检索当前项目的测试文件、用例名与共享方法。
- `task_start` — 在干净模块（或传 `readOnly: true`）登记任务标题、`files` 与 `checks`，对照保护基线建立验收清单。
- `task_verify` — 对当前工作区执行完整验证并返回验收结论、失败归因（`failureKind`）与只读诊断简报（`next: 'fix-in-workspace'` / `'check-evidence'` / `'review-boundary'` / `'done'`）。
- `task_get` — 读取任务最新状态、历史与诊断简报。
- 所有实现修复与补充测试均由主 AI 在工作区直接完成，完成后调用 `task_verify` 复验。

## 常用 MCP 工具

- `project_overview` — 查询项目总览、运行模式、基线状态、最近运行与覆盖盲区提示。
- `project_run` — 立即运行项目测试（传 `feedbackOnly: true` 做局部快检，传 `delivery: true` 做交付检查）。
- `baseline_prepare` — 在无保护基线时建立基线；支持 `fromHead: true`、`advance: true`（增量推进）、`files: [...]`（定向批准合法改写的测试文件）。
- `test_gate_status` / `test_gate_run` / `test_gate_reset` — 查询门禁状态、主动执行门禁、显式重置基线（旧基线自动归档）。
- `settings_get` / `settings_update` / `settings_revert` — 仅支持 `project`（当前项目）和 `global`（个人全局默认）两层配置，字段仅含 `gateMode`、`foregroundBudgetMs`（默认 20 分钟）、`autoBaseline`、`namespaceWarnings`。
- `gate_model` — 可选的外部辅助分析模型配置与手动排查（默认关闭、不限次、超时 15 分钟、强制脱敏并支持 `excludePaths` 敏感路径排除）。
- `run_review` — 仅依据用户明确反馈记录复核结论（`confirmed` / `false-block` / `missed` / `false-green`）。
- `project_resume` — 后台复验超时或待复验记录。
- `family_skills` — 发现并按序读取已启用的测试技能。

## 覆盖盲区提示与测试卫生（测试解耦与去重规范）

- 面板中的「覆盖盲区提示」为纯静态只读扫描，仅提醒新增高风险分支或缺失边界，绝不自动向仓库写测试文件。
- 写时/收工测试卫生检查（耦合 `couplingMetrics`、命名规范、疑似重复测试 `redundancyWarnings`）为建议性提示，不篡改 `pass` / `block` / `unevaluated` 判定。
- 新增测试前先检索已有覆盖，聚焦公开行为与契约，避免跨模块过度耦合（可用 `TEST_GATE_HYGIENE=0` 关闭卫生提示）。
