# Phase 4.2 · 减少开发中的无效拦截

[实施路线](roadmap.md) · [任务流程](tasks.md) · [上一阶段保护规则](phase-4-1.md)

## 目标与基准

4.1 八场盲测中，58 次插件调用有 6 次被拒。S3、S4 合计有 3 次补测请求因为方法、路径或验收条件不匹配被拒。S5 在受保护文件中追加了用例，S7 在补测试后使用旧快照修复，S8 试图在建任务时登记尚不存在的方法。六次都由会话自行恢复。拒绝次数不能等同于误拦次数。

本阶段先让会话在写入前拿到准确的候选项，出错后能够选择下一步。默认权限、冻结粒度、修复预算、纠错边界和完整验收要求沿用 4.1。第五阶段继续暂缓。

## P0.1 提供可用的补测参数

1. 建任务前用 `task_assets` 查找已有方法。直接使用 methods 中的完整 id。返回项目测试文件和推荐的新文件路径，查询过滤只影响检索结果，不隐藏需要避开的文件。新方法尚未存在时先写明行为，不能冒充已登记方法。
2. 建任务、建立特征保护或调用 `task_get` 后读取 guidance。也可带任务 id 调用 `task_assets`。仅对当前项目和会话返回相应任务信息。建议不持久化为授权，实际提交时重新检查版本、文件、等级和声明。
3. methodIds 只列当前可识别、与运行器相符且明确声明无副作用的任务方法。eligibleChecks 只列仍可补测的验收 ID。recommendations 按用例列出 test 和 file。会话按业务语义选取 method，并自行提供 args 和 expected，不猜测方法与条件的对应关系。
4. Node 使用独立的 .test.mjs 文件。pytest 沿用已声明的 文件::test_函数，不能静默替换文件名或重写条件。优先复用现有测试目录。建议避开已有文件、链接和 Git 忽略项。静态建议无法保证动态导出、夹具或工程自定义入口可运行，最终仍核对实际测试证据。

例如在方法声明与权限都满足时，任务可以给出以下建议。

```json
{
  "protectedFiles": ["tests/regular.test.mjs"],
  "methodIds": ["price.mjs#total"],
  "eligibleChecks": ["bulk"],
  "recommendations": [{"test":"bulk","file":"tests/bulk.test.mjs"}],
  "canBackfill": true
}
```

## P0.2 提前说明保护范围

protectedFiles 来自任务的冻结清单，涵盖起点测试、特征测试和已生成的补测。它和 protectedCases 分别表示文件保护和需保持通过的用例。历史失败文件仍冻结。不要在冻结文件末尾追加测试，改用独立文件。新增需求不自动扩大实现文件的修复范围。手工编写的测试仍须执行和核验。

建任务前的 `task_assets` 返回 testFiles 和 recommendedTestFile。它们仅说明已有测试与可用路径。带任务 id 查询时查看 guidance，任务总览的 protectedFiles 也可用于侧栏展示。只读的 `task_get` 只传 binding 和 id，写操作另传最新 revision。

若 canBackfill 为 false，先读取 reason。characterization-required 表示缺少原始保护，level-required 表示当前能力不支持自动模板，no-pure-method 表示没有适用的已声明方法。no-missing-check 表示没有仍需自动补测的条件，no-target 表示本轮没有可推荐路径。建议无法计算时返回 guidance-unavailable，保留任务和原始记录。候选名只做有限次尝试，不保证找到仓库中所有可能的空闲路径。

## P0.3 结构化恢复

对常见可预见的拒绝返回 code、retryable、message 和 recovery。recovery.action 表示下一步操作，tool 指向可用的工具，必要时附候选值或文件名。文本客户端也应看到恢复提示。retryable 只表示满足前提后可再次请求，禁止原样循环重试。

| 情况 | 会话下一步 |
|---|---|
| 方法标识或测试路径错误 | 核对完整方法 ID 与独立目标路径，保留原需求 |
| 条件不在任务内或已有用例 | 复用已有证据或核对验收清单，不自动增加条件 |
| 冻结文件变化 | 保留现场，核对差异，禁止自动回滚用户改动 |
| 版本落后或修复快照改变 | 分别读取最新任务或在当前范围内完整复验 |
| 权限、预算不足或连续无改善 | 停止对应自动写入，只读检查或手动验证，不自动调高设置 |

错误示例如下。若仅收到文本，原因后会附相同的恢复字段。重新选择路径时保持原来的验收 ID 和预期值。工具不会自动执行 recovery 中的动作。

```json
{
  "code": "invalid-test-target",
  "message": "仅可新增测试目录内的用例文件。请使用独立文件 tests/bulk.test.mjs",
  "retryable": true,
  "recovery": {
    "action": "review-target",
    "tool": "task_get",
    "test": "bulk",
    "file": "tests/bulk.test.mjs"
  }
}
```

unexpected-fields 和 missing-field 分别列出允许字段和必填字段。unknown-method、ineligible-method 仅提供候选方法 ID，不推断副作用。ineligible-check 返回仍可补测的条件。protected-file-changed、repair-stopped、out-of-scope 禁止直接重试。stale-revision 需重新读取，snapshot-changed 需重新验证。旧版本客户端仍可用 message 和原有任务字段判断。

## 验收与后续工作

- 用 Node 与 pytest 的实际项目核对建议可以直接用于生成测试。覆盖同名、文件已存在、忽略路径、特征保护、过期版本、权限降级、预算和跨会话边界。拒绝与只读查询不能增加任务版本或消耗修复次数。
- 对照 4.1 的六次请求，检查提示是否足够让调用方自主恢复。脚本回归与真实会话重测分别记录，避免把可恢复性当成实际误拦率改善。
- P1 规划新增方法、具体变动文件说明、恢复次数和耗时统计、真实旧模板交接。P2 研究用例级保护和多模块、多语言持续迭代盲测。文件级冻结在专项评估前继续生效。

## 拒绝请求重放

在 Windows 和 Node 20.11.1 使用上轮证据包中的初始项目、请求和最终实现重建五个场景。替换项目绑定、任务 ID 和版本，保留错误参数与验收目标。每次拒绝后重新读取任务，核对已有任务的版本和预算没有变化。S8 在建任务前被拒。脚本在受控副本中完成恢复，未启动新模型会话。

| 场景 | 原请求遇到的问题 | 返回的恢复依据 | 重放结论 |
|---|---|---|---|
| S3 货单 | 方法只填符号名、测试路径指向实现文件 | 完整方法 ID、独立测试路径 | 按建议生成，完整通过 |
| S4 共享借期 | 请求补测未登记的条件 | ineligible-check，当前无可补条件 | 未扩大任务范围，完整通过 |
| S5 配送 | 向冻结文件追加用例 | protected-file-changed，指出原文件，停止写入 | 从原始字节恢复样本并独立补测，发票历史失败保留 |
| S7 预订 | 新增用例后沿用旧快照请求修复 | snapshot-changed，先运行 task_verify | 拒绝未扣次，使用剩余一次预算后通过 |
| S8 续费 | 注册尚不存在的方法 | unknown-method，先核对已有方法 | 沿用原验收目标建任务并通过 |

S5 还检出了 Windows 副本与原始文件之间的换行符差异。插件继续逐字节核对冻结文件。重放脚本只还原其自身创建的测试样本，不自动处理用户工作区的修改。
