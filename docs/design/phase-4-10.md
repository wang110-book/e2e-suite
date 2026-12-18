# Phase 4.10 变更驱动的故障检出与自主开发效率

从 4.9 的 `1675038` 开始。[实施路线](roadmap.md) · [任务约定](tasks.md) · [上一阶段](phase-4-9.md)

## 交付目标

针对 Phase 4.9 验收中暴露的两个主要短板进行专项改进：

1. **复杂业务内部隐蔽故障漏检**：大域规则下固定抽样难以命中任意分支常量或组合条件。
2. **自主修复与工具调用效率偏低**：未注册测试文件诊断不明确、单文件误用批量参数、非 repair 视图无法省略唯一活动任务 ID、重复失败返回冗余载荷，以及变异探针遇到注释或字符串提前中止扫描。

所有改进不降低既有保护能力（33/33 固定故障、117/117 可复现历史故障、零未经授权丢失、零普通正常改动误拦），继续暂缓第五阶段与独立总结模型。

## P0 实施范围

### P0-1 变更驱动的高价值测试输入选择（`diff-inputs.mjs`）与变异探针修复（`behavior-probe.mjs`）

- 在开工规则（`e2e.behaviors.json`）已提交的前提下，读取工作区相对开工提交的 `git diff`（新增方法或未跟踪文件读取函数体代码行），识别变更类型并提取高价值候选输入：
  - 单参数边界比较（`>= c` / `> c` / `<= c` / `< c` / `=== c`）自动提取 `[c - 1, c, c + 1]`。
  - 多参数联合守卫（如 `x === 173 && y === 420`、`x == 173 and y == 420`）优先构造精确联合元组及邻域点。
  - 整数除法/取余分母与乘积取整临界点、参数间比较差值（`x - y`）及布尔守卫分支。
- 预期值始终仅从开工提交绑定规则的 `expected(rule, args)` 计算，绝不以被测实现输出反推预期。
- 修复 `behavior-probe.mjs` 中 `variants()` 遇到 `//`、`/*...*/`、`#` 或字符串字面量即 `break` 的缺陷，改为等长空格遮罩，保持原始行列坐标精确不变。

### P0-2 精确到故障输入的历史保护（`fault-history.mjs`）

- 在小规模（`<= 64`）生成测试断言中补充 JSON 序列化输入参数信息，使其与大样本测试同样能在失败时提供可解析的触发参数。
- 仅在严格完整验证实际产生相关断言失败、且随后在同一任务中未修改测试预期（排除 `task_correct_test`）通过验证后，记录经过运行时证据确认的 `{ method, entry, args, expected, failedRun, fixedRun }` 到项目目录 `faults/<baselineId>/`。
- 跨轮按 Git 祖先提交血缘（`rev-list head ^baseline.commit`）继承历史故障输入，兄弟分支不串用；在后续 `combinations()` 规划中优先安排于 `anchors` 之后、常规抽样之前。没有可靠运行证据时保持文件级证据，绝不伪造记录。

### P0-3 减少 AI 异常修复中的重复调用与冗余载荷

- `inspectIndependentTests` 返回结构化诊断（`unregistered-test-file`、`duplicate-test-name`、`invalid-test-path`、`modified-existing-file`、`ignored-test-file`、`non-test-dirty-file`、`too-many-files`），在 `task_get(view='repair')` 与 `task_repair` 拒收（保持 `code: 'snapshot-changed'`）时直接指明原因与可执行的修复提示。
- `task_repair` 的 `edits` 放宽为 `1..8` 项，兼容单文件场景误传 `edits: [{ file, before, after }]`。
- `task_get` 全部视图及不带 `requestId`/`reuseRunId` 的 `task_verify` 全部视图支持在唯一活动任务时省略 `id`；缺 `binding` 时返回结构化恢复提示；`stale-revision` 返回当前版本号、状态与下一步。
- `compactTask` 在 `verified` 后显式返回 `next: 'done'`；连续相同失败记录 `repeatFailure` 并裁剪重复静态上下文。

### P0-4 变更风险分级测试预算

- `samplingPlan(budgetMs, asynchronous, perCallUs, risk)` 根据变更类型调节大域随机填充上限：
  - 仅注释/文档变更（`docs-comments`）且无历史故障输入：保留全部 `anchors`、历史故障输入、关系对与核心边界，常规抽样上限收紧至 `128`。
  - 无副作用纯重构（`refactor`）且不涉及金额/库存关键字、无历史故障：上限 `512`。
  - 分支变化、算术/取整变化、公开入口变化、涉及金额/库存或存在历史故障输入（以及无明确变更信息的默认场景）：保持 `1024` 预算。

## 验收要求

- 单元测试覆盖 `diff-inputs`、`behavior-probe` 遮罩扫描、`fault-history` 严格解析与 `task-flow` 耗时趋势统计。
- 集成测试覆盖隐藏联合故障检出、跨轮故障输入继承与分支隔离、未注册测试诊断、单元素 `edits`、全视图省略 `id`、重复失败压缩、分级预算、Python/pytest 一致性及控制台展示。
- 全仓 `npm test` 与 `npm run test:pytest` 全部通过，五处版本号保持一致。

## P0/P1 本地开发与对照验收记录 · 2026-12-18

### P1 实施内容

- **控制台可见性与趋势统计**：[task-flow.mjs](../../e2e-suite/lib/task-flow.mjs) 增加 `flowTrend()` 输出最近 100 次任务操作的 `avgMs`、`p95Ms` 与 `byTool` 分布；[project.html](../../e2e-suite/mcp/project.html) 新增展示继承历史故障输入数、捕获精确故障输入数、变更驱动新增输入项次、历史故障输入重放项次、风险分级标签与单次耗时均值/P95。
- **pytest 计数解析修复**：修复 [gate-core.mjs](../../e2e-suite/lib/gate-core.mjs) `testCount()` 对末尾含数字的用例名（如 `test_pay_v2 FAILED`）误计为 `2 failed` 导致 `unparsable` 的缺陷，并修复 [fault-history.mjs](../../e2e-suite/lib/fault-history.mjs) `extractPytestFault()` 在长 `json.loads(...)` 回溯下截断 `AssertionError` 的缺陷。

### 本地同条件 A/B 对照（`1675038` Phase 4.9 vs Phase 4.10）

在本机 Windows（Node `24.18.1`、pytest `9.1.1`）使用临时 `git worktree` 对比 `1675038` 与当前 Phase 4.10 实现：

| 对照项 | Phase 4.9 (`1675038`) | Phase 4.10 |
|---|---:|---:|
| Node 支付联合分支 (`x === 173 && y === 420`) | 0/1 | **1/1** |
| pytest 支付联合分支 (`x == 173 and y == 420`) | 0/1 | **1/1** |
| Node 库存联合分支 (`n === 317 && held === 128`) | 0/1 | **1/1** |
| 跨模块 `sameAs` 单边联合分支 (`x === 412 && y === 777`) | 0/1 | **1/1** |
| 比较边界翻转 (`>= 1000` → `> 1000`) | 1/1 | **1/1** |
| 跨提交非字面量历史故障输入重放 (`(x ^ y) === 265`) | 0/1 | **1/1** |
| `behavior-probe` 注释/字符串后扫描（JS & Python） | 0/2 | **2/2** |
| **8 项定向检出合计** | **1/8** | **8/8** |
| 未注册测试文件精准诊断 (`unregistered-test-file`) | 不支持 | **支持** |
| 单元素 `edits` 修复与全视图省略唯一任务 `id` | 不支持 | **支持** |
| 连续重复失败载荷字节数 | 1,916 B | **1,308 B (-31.7%)** |
| 仅注释修改大域抽样数 | 1,024 | **128 (-87.5%)** |
| 三项目 60 次正常变更误拦 | 0/60 | **0/60** |

注：本对照为本地受控场景实验，不包含真实大模型 API 盲测与 50 轮连续开发；真实 AI 端到端 Token/调用次数对照将在实机/云端环境单独复测。
