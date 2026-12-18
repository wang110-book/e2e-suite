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

- 单元测试覆盖 `diff-inputs`、`behavior-probe` 遮罩扫描、`fault-history` 严格解析。
- 集成测试覆盖隐藏联合故障检出、跨轮故障输入继承与分支隔离、未注册测试诊断、单元素 `edits`、全视图省略 `id`、重复失败压缩以及分级预算。
- 全仓 `npm test` 与 `npm run test:pytest` 全部通过，五处版本号保持一致。
