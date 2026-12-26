# e2e-suite v1.4.9 审查问题修复与复验

2026-12-26 · 本机 Windows · 起点 `3b3d4ba` 加工作区改动

对应 [原审查报告](2026-12-26-project-audit-v1.4.9.md)。下列编号沿用原报告。优先级保留原值，便于按风险复查。

## 工作区边界

本次在原工作区分批修改，未提交、推送、发版或替换已安装插件。开始时已存在面板、面板验证脚本及更新清单的修改。先保存三份原件，面板和验证脚本按片段增补。清单基于最终工作区重新生成。原审查报告保持原样。

| 文件 | 修复前已存在的 Git 文件对象 | 修复后文件对象 |
|---|---|---|
| `e2e-suite/mcp/project.html` | `da0849187a3d7c2de72d162f6f7c6f3daa8022dd` | `c28b44774ac9e11e69361a5c7bcd22245ffac33a` |
| `tools/verify-panel.mjs` | `0df18ac403bdca9f47f8cc7a7bdaa766a1bfefd2` | `87bf957b93f7bff64a4c8f0363cafd2d3e286a80` |

## 四批交付

| 批次 | 发现 | 代码或行为变化 | 实际验收 |
|---|---|---|---|
| A | 01 · P0 | 开发源必须有当前宿主的 e2e-suite 清单、面板、MCP 服务和门禁核心。预览和应用都核对 | 空源、仅有清单的源均被拒绝，完整源仍可同步 |
| A | 02 · P0 | 有可识别的新失败时，覆盖下降保留失败和缺失两份清单，门禁硬拦截 | Node 真实 Stop 首次及重复均退出 2。纯缺失仍返回无法评估。pytest 的失败加跳过也拦截 |
| A | 03 · P0 | 编辑时保存与脏标记分开的待验记录，状态查询不能免除提交后的检查 | 编辑、提交、先查状态、再收工仍拦截。修复后完整回归通过，随后无改动不重复跑 |
| A | 07 | 令牌绑定预览时的来源、布局、动作、文件摘要与安装元数据，正式通道下载后再核对 | 模拟安装预览后本地修改，旧计划被拒，改动仍在 |
| A | 13 | 两条通道共用文件还原逻辑，按逆序核验。还原不完整时返回冲突列表和备份目录 | 注入清单写入失败和文件还原失败，确认 `rolledBack=false` 且备份内容完整 |
| B | 04 | 回归候选只允许新文件，检查当前目标及两个重放版本，应用时排他创建 | 原复现项目拒绝替换测试，旧用例继续通过。仅缺陷版本中存在同名文件也被拒绝 |
| B | 05 | 记录运行时的模块、HEAD、差异和测试内容摘要，复核时重新匹配，取消错误的历史提交回退 | 暂存与未暂存并存、后续修改、还原、未跟踪源码和子模块同名文件均有回归断言 |
| B | 06 | 扩展范围下，代码差异与失败测试源码分别授权，默认关闭。测试片段只用索引里唯一匹配的测试 | 捕获最终适配器请求，旧配置不发送这两类代码，普通说明文件未被当成用例源码 |
| B | 10 | 先分配证据预算，再截断说明。只有实际进入正文的证据才能记入 `evidenceUsed` | 500 字符预算下核对实际变更行和请求长度。无法容纳有效差异时不对绿色记录调用模型 |
| C | 08 | 异步操作关联项目绑定及请求标识。切换后旧回包不能覆盖项目或结束新运行 | Chromium 暂扣“转换器”真实回包，切换到“订单服务”后放回，标题和 binding 保持一致 |
| C | 09 | 自动复核的默认值、全局设置与项目覆盖按顺序合并 | 全局勾选、项目继承，两个模拟桌面宿主都核对了后端有效值和复选框 |
| C | 11 | 失败归因和自动复核独立判断，批量复核与用户主动请求不依赖失败归因开关 | 关闭失败归因、开启自动复核，真实请求路径以本地响应替身完成复核 |
| C | 12 | 自动和批量复核跳过证据不足的记录，人工与模型复核分开统计 | 空证据保留在待复核队列。仅模型样本时人工误拦率为空，人工确认后转入人工分母 |
| C | 14 | 进度按运行标识隔离，取消必须匹配当前连接、项目和运行。过期进度不再显示 | 两个所有者分别写入和清理。旧标识和空标识无法停止运行，正确标识终止真实测试进程 |
| C | 16 | 人工原样确认模型结论也发布独立人工记录，保留原模型结论 | 同内容人工重试幂等，随后提交不同结论被拒绝 |
| D | 15 | 修正任务入口、保留窗口、复核来源、从 HEAD 准备基线及暂存区说明 | 核对 README 中的任务工具和服务声明，执行历史轮转与面板契约测试 |

## 分批验证记录

| 检查 | 结果 | 证据 |
|---|---|---|
| A · 门禁、自动基线、双通道更新、回滚 | 40/40 | `batchA2.log`，另有独立的 `probeA2.log` |
| B · 模型请求、L5 应用、历史证据 | 28/28 | `batchB2.log`、`probeB.log` |
| C · 复核、取消、控制台与保护 | 47/47 | `batchC.log` |
| C · 浏览器 | 三段通过，两个模拟桌面宿主的继承和延迟回包检查通过 | `panelC.log` |
| D · 清单、文档契约及交叉场景 | 10/10 | `batchD2.log`、`checks.log` |

分批用例有重叠，未把各批通过数相加。首轮 A 的一个模拟安装缺少新要求的文件，补全后保留原断言通过。首轮 B 的合成绿色记录仍含失败列表，发生额外片段采集。已限定通过记录不附带失败片段，原断言通过。对应首次失败日志一并保留。

## 完整回归与一致性核验

以下结果均基于同一份未漂移工作区快照（`before-full.sha256` 记录的 207 个文件逐一核对 SHA-256，**0 个文件发生漂移**）：

| 套件 / 检查 | 命令 | 结果 | 耗时 / 备注 |
|---|---|---|---|
| Node 全量测试 | `node tools/run-tests.mjs` | **410/410 通过，0 失败** | `575.4s`（`full-node.log`） |
| pytest 集成测试 | `node --test tests/integration/pytest.mjs tests/integration/method-evidence-pytest.mjs` | **42/42 通过，0 失败** | `350.8s`（`full-pytest.log`） |
| 控制面板 E2E（单独复跑） | `NODE_PATH=<playwright> node tools/verify-panel.mjs` | **通过（退出码 0）** | `1m43s`；依次输出 `Antigravity inherited settings and delayed response OK`、`Antigravity OK`、`ZCode inherited settings and delayed response OK`、`ZCode OK`、`ChatGPT-Skybridge OK` |
| 控制面板 E2E（并发首跑记录） | `node tools/verify-panel.mjs`（与 `full-node` / `full-pytest` 并发） | 超时（无 JS 错误） | `full-panel.log` 在第 558 行等待 `/已应用「全部开启」技能预设/` Toast 时超时；单独复跑稳定通过 |
| 版本号一致性 | `node tools/bump.mjs --check` | **通过** | 9 处版本号均为 `1.4.9` |
| 更新清单一致性 | `node tools/update-manifest.mjs --check` | **通过** | `105 个文件，v1.4.9` |
| 空白字符与补丁格式 | `git diff --check` | **通过（退出码 0）** | 无尾随空白或冲突标记 |
| 文件完整性快照 | 对比 `before-full.sha256` | **207/207 一致，0 漂移** | 确认完整回归期间源码与测试未变动 |

> 证据日志位置：Codex 会话工作目录 `C:\Users\40425\.codex\visualizations\2026\12\26\01a2b0d1-f3e6-7b10-8552-9ed65a655c3d\audit-fix\`。

## 修改与新增文件清单

### 已修改（22 个）
- 文档：`README.md`、`docs/design/configuration.md`、`docs/design/phase-5.md`、`docs/design/phase-7.md`
- 核心库：`e2e-suite/lib/gate-core.mjs`、`e2e-suite/lib/gate-model.mjs`、`e2e-suite/lib/l5-assets.mjs`、`e2e-suite/lib/plugin-update-service.mjs`、`e2e-suite/lib/plugin-update.mjs`、`e2e-suite/lib/project-store.mjs`、`e2e-suite/lib/qa-assistant.mjs`
- 面板与 MCP：`e2e-suite/mcp/project.html`、`e2e-suite/mcp/project.mjs`、`e2e-suite/mcp/runtime.mjs`
- 测试与工具：`tests/integration/pytest.mjs`、`tests/unit/audit-v148-fixes.test.mjs`、`tests/unit/bulk-review.test.mjs`、`tests/unit/dev-channel-identity.test.mjs`、`tests/unit/dev-channel.test.mjs`、`tests/unit/model-review-config.test.mjs`、`tools/verify-panel.mjs`
- 更新清单：`update-manifest.json`

### 新增（6 个，含本报告）
- 报告：`docs/reviews/2026-12-26-project-audit-v1.4.9.md`、`docs/reviews/2026-12-26-project-audit-v1.4.9-fixes.md`
- 夹具与回归测试：`tests/harness/dev-source.mjs`、`tests/integration/audit-batch-a.test.mjs`、`tests/integration/audit-batch-b.test.mjs`、`tests/unit/audit-batch-c.test.mjs`

## 仍需注意 / 后续建议

1. **尚未提交或发布**：所有改动均保留在当前工作区，未执行 `git commit`、`git push`、版本升级或替换已安装插件。确认后可按常规流程提交并同步更新已安装插件。
2. **既有保护基线落后于 HEAD**：本机门禁保存的保护基线仍指向旧提交 `64202410`，早于当前 HEAD `3b3d4ba`。如果提交前运行 Stop Hook 收工检查，可能会就历史受保护测试差异（如 `tests/unit/model-review-config.test.mjs`）给出 `frozen-test` 提示；确认差异符合预期后再按流程重建基线。
3. **浏览器 E2E 对并发负载敏感**：`tools/verify-panel.mjs` 在与重 CPU 回归套件并行时可能因 Toast 自动消失或 `busy` 状态错过断言，建议保持独立运行。
