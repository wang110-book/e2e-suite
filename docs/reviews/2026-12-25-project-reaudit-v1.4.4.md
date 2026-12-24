# 项目二次复审报告（v1.4.4 整改后）

- 日期：2026-12-25
- 分支 / 提交：`feat/v1.4.4-contract-and-ux`（含初审主提交 `cb7ddb7` 与复审修复提交 `f9b0814`）
- 复审范围：对照审查报告 `docs/reviews/2026-12-23-project-audit-v1.4.0.md` 第九~十二章整改成果，对后端契约、存储兼容性、MCP 接口、前端交互、冻结测试边界、打包清单与全量回归做独立复核。

---

## 一、总体结论

**整改范围整体达成设计目标，本地全量测试与三端面板浏览器测试全绿。**
在复审过程中又发现并修复了 **4 处真实缺陷 / 边界回归风险**（均已写入回归测试或经过真实验证），修正后未发现新的 P0/P1 阻塞缺陷。遗留少量 P2 级已知边界，见第四节。

---

## 二、复审发现的 4 个问题与修复证据（均已修复并验证）

| 编号 | 级别 | 问题与根因 | 修复方案 | 验证证据 |
|---|---|---|---|---|
| R-01 | **P1（存储兼容风险）** | 初版 `publishProtection` 改为直接 `atomicWriteJson` 覆盖 `protection.json`，会破坏原有「保护基线不可静默覆盖」契约：`tasks.mjs:420` 的特征测试流程（characterization）在已有保护基线时调用它本应抛错拒绝覆盖，初版改动会让特征基线**静默覆盖既有保护基线**。 | `publishProtection(root, data, opts)` 恢复默认不可覆盖语义（用原子独占 `publish` 写入，已有基线时抛错「设置已变化」），只有显式传 `{ overwrite: true }` 才归档并替换（供需要显式替换的调用方使用）。面板「重建保护基线并运行」原本就先 `project_reset` 再 `project_run`，走的就是无基线正常创建路径，不受影响。 | `tests/unit/v144-contract.test.mjs` 新增测试「未显式指定 overwrite 时重复 publishProtection 不得覆盖现有保护基线」通过；`task-bootstrap`、`auto-baseline`、`protection` 集成测试全部通过。 |
| R-02 | **P2（交互正确性）** | ① 筛选/翻页后列表重渲染仍保留旧的 `selectedRunId`，用户筛选后**第一次点击某行反而触发「收起」逻辑**（点不开详情）；② 切换筛选瞬间 `busy=true` 时点击记录行会被 `perform` 的 `if (busy) return` 静默吞掉；③ `records()` 重挂详情用 `$('detail').querySelector('h2')` 判断，但标题已改为 `<strong class="detail-title">`，导致条件恒假不重挂。 | 1) `loadRecords` 刷新列表时清空 `selectedRunId` 与旧选中态；2) `openRunDetail` 在 `busy` 时最多等待 5 秒（80ms 轮询）再执行，不再丢弃点击；3) 重挂选择器改为 `.detail-title`。 | Playwright 三端（Antigravity / ZCode / ChatGPT-Skybridge）测试中原「筛选后原地复核」流程在修改前稳定复现失败（`selId: null`），修复后连续稳定通过。 |
| R-03 | **P3（展示顺序与样式）** | ① 总览 25 根柱图直接 `slice(0, 25)` 取了「最新 25 条」，但数组按时间倒序，未反转，柱子左新右旧与图注「较早 → 最近」矛盾；② 测试用例资产区多处使用 `el('p', text, 'muted')` 多参写法（`el` 函数只接收 `(tag, text)`），导致 muted 样式未生效。 | ① 先按 `at` 时间正序排序再取末尾 25 条（左早右晚）；② 统一改为先创建节点再赋 `className = 'muted'`。 | 代码核对与面板测试通过。 |
| R-04 | **P2（防护误伤）** | 面板「一键启用 L5」引导建基线初版调用 `baseline_prepare` 默认 `prepare: true`（要求工作区完全干净），用户工作区有未提交改动时建基线静默失败、按钮点了像没反应。 | 引导改为 `baseline_prepare { fromHead: true }`（基于隔离干净 HEAD 快照建基线，不碰工作区），并检查返回结果：`decision === 'pass'` 才提示成功，否则 Toast 明确展示未建基线的具体原因；非 Git 无提交目录给出清楚提示而不是静默失败。 | Playwright 测试覆盖引导建基线分支与「L4 / L5 前置条件已全部满足」状态断言，全部通过。 |

---

## 三、本地全量验证结果（最终提交 `f9b0814` 及后续文档提交）

| 测试栈 | 结果 |
|---|---|
| Node 单元测试（`tests/unit/*.test.mjs`） | **153/153 通过（复审新增防覆盖断言后 154/154）** |
| Node 集成测试（两批 108 + 110） | **218/218 通过** |
| pytest 相关测试（`pytest.mjs`、`method-evidence-pytest.mjs`） | **41/41 通过** |
| Playwright 面板三端（Antigravity / ZCode / ChatGPT-Skybridge） | **全部 OK（exit 0）** |
| `node tools/bump.mjs --check` | **9 处版本号一致：1.4.4** |
| `node tools/update-manifest.mjs --check` | **一致（103 个托管文件）** |

所有既有冻结测试断言均未被修改（仅用户此前明确授权的 `phase-5.test.mjs:91` 除外）；新增测试全部放在独立新文件 `tests/unit/v144-contract.test.mjs`。

---

## 四、残余边界与后续注意事项（非阻塞，记录在案）

1. **后端 `gate_model` 的 `action: 'analyze'` 保留兼容**：因冻结测试 `phase-5.test.mjs` 与 `phase-6.test.mjs` 直接调用它做配额/熔断测试，后端接口不能删除；前端「测试分析」输入框、「最近分析记录」、运行详情与统计区的分析模型按钮均已删除，`gateModelConfig()` 也不再向调用方返回 `recentAnalyses` 噪音字段。
2. **运行记录默认窗口与轮转参数**：
   - 前端未筛选时默认限制在最近 50 条内分页（20 条/页），按日期筛选时可查看更早记录并翻页；
   - `appendRun` 默认保留最新 200 条详情 JSON（`E2E_SUITE_MAX_RUNS` 可调，最小 50），超限时优先清理无复核记录。
3. **本仓保护基线重建**：旧保护基线（`d5fbf15` 时期采集，319 项）中混入了 `e2e-suite/lib/test-safety.mjs` 库文件（默认 `node --test` 的 `test-*` glob 误收所致）。应在 v1.4.4 合入 `main` 后基于干净 HEAD 重新执行保护基线建立，净化保护用例集合（届时归档原基线到 `protection-history/`）。
4. **「任务」页收纳观察项**：已按方案 A 收进「运行记录」的「按条件验收任务（高级）」折叠框，顶栏精简为 4 个标签。用户后续使用观察效果，若仍低频可考虑进一步只保留总览横幅。
