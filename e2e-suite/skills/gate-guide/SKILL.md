---
name: gate-guide
description: 测试门禁和任务验收。当用户要求开发功能并保护已有行为、按需求补测、处理本轮回归、复验任务、查询或恢复门禁状态时使用。Explains task acceptance, test reuse, scoped repair and gate recovery.
---

# 测试门禁指南（gate-guide）

开启自动检查后，插件会在收工（Stop）时检查改动。改动前可通过 `project_overview` 查看保护状态。在干净 Git 提交上用 `baseline_prepare` 记录 Node 原生测试或 pytest 的用例和既有失败。**不要通过删除断言、跳过测试或重置基线消除回归。**

## 三种判定结果

- `pass` — 全绿 / 失败都在基线或隔离区内 / 抖动放行 / 本回合没改代码。
- `block` — 新增失败、回归、构建失败（hook 以 exit 2 打回）。
- `unevaluated` — **门禁无法评估**：测试器没装、执行超时、输出超出缓冲、输出无法解析。此时 hook 放行会话但会打印 `⚠ 本次门禁无法评估`，**不要把它当成绿灯**——需要手动确认测试状态。

## 在当前会话完成开发任务

- 修复中给 task_verify、task_repair 传 `view: "repair"`。已有最新结果直接用 binding、id、revision 和 next 继续。交接缺少上下文时才用同一视图读 task_get。仅只读 task_get 在单根、稳定会话、当前提交只有一个未完成任务时，可同时省去 binding 和 id。多任务按业务目标选择 id。focus 是关联失败与缺失证据，候选路径不能证明故障原因。
- next 为 task_repair 且原因明确时，使用 binding、id、revision、reason。单文件传 before、after，多文件联动用 edits 数组，每项含 file、before、after。每批 1 至 8 个不同授权文件，自动完整复验一次。按 requireFailure 指定关联失败，单文件按 requireFile 指定文件。出现回归或未改善先核对范围，勿重复失败补丁。
- repairable 后仅新建独立测试文件、用例名不重复且修复明确时，可直接 task_repair 合并复验。遇 snapshot-changed 先复验。其他连续编辑用一次 task_verify。已知 binding 且本会话当前提交只有一个未完成任务时，各视图均可同时省去 id 和 revision，传 requestId 或 reuseRunId 时须提供两者。多候选按业务选择，勿猜测。遇到 interrupted 先检查各文件再复验，禁止重放整批或覆盖现场。冻结测试被改动或提示 stop-writing 时停止自动写入。
- next 为 wait 时已有进程在修复。等它结束后读最新任务，避免并发写入或立即重复复验。若进程退出后仍为 pending 且提示 task_verify，直接恢复验证。

- 查看总览的 deliveryMode。自适应模式下，已建基线的单个 Node 实现改动应在独立文件直接引用并验证该实现。允许宿主 Stop 自动全量检查，缺少 Stop 时可用 project_run 的 delivery。已登记任务、共享模块、复杂改动、需要方法调用证据或明确业务验收时仍用完整任务流程。项目检查通过仅证明本次测试和补测检查通过。
- 连接未变时复用已有 binding。单项目只读工具可省略绑定。切换项目后重新取绑定。精简工具目录缺少专项能力时，使用完整目录，不绕过验收。

- 连续编辑后按需用 `project_run` 的 `feedbackOnly: true` 快速定位局部问题。局部通过仍为 pending，不签发验收结论。临近交付直接执行一次 `task_verify`，不要例行额外跑预检。登记的方法必须在测试中实际调用，静态候选只用于检索。

- 冻结文件变化时先查看 recovery.change 的 kind、missing、added 和 truncated。它们仅描述文本与静态名称差异，不能证明旧断言等价。不要自动还原或覆盖用户改动；新增用例应写入独立文件。

- 同一工作区复用 binding。读过实现、已知目标文件和验收条件时直接 task_start，使用返回的 relatedAssets 和 guidance。只在信息不足时查 task_assets。现有方法用文件#符号；授权文件内新方法显式填 planned: true。原测试均冻结，手写补测也须独立文件。
- MCP 默认只返回摘要。truncated 表示还有未展示内容，完整记录加 view: "full"。资产用 page.next 翻页。条件读取可传上次 etag 到 ifNoneMatch，unchanged 只表示读取结果未变。task_verify 成功可直接报告三项结论和 runId，不要例行再读 task_get。原样重发才复用 requestId。仅核对已完成任务的历史证据时可传 reuseRunId 和明确的任务版本，证据失效会重跑。duplicate 是旧收据，不能代替新验收。
- 若 focus 中有 generated 且从未通过，检查有无重复编码。需要核对时按 id 读 full 的 added 和 history。
- 明确唯一方法无副作用时可用 checks[].pure=true 省略 methods。重启后用 task_get 的 repair 视图核对当前任务。若有 resume，按提示只调用 task_verify，不重复提交矩阵。
- 业务预期来自用户或项目。唯一授权纯函数有明确示例时，开工传 checks[].examples，例如 [[[3],75]]。仅有文字时不猜预期。assessment.basis=tests 只说明指定测试结果，不能据此声称业务需求全部满足。check-evidence 先核对用例和调用，reproduce 是失败输入线索。已有改动可传 task_start 的 readOnly:true 仅验证，不写测试或修复。普通测试直接 project_run。
- 先看 testPlan。range、property 可随首次 task_verify 自动补测。supply-matrix 可在首次 task_verify 直接带 matrix，已有同名测试优先复用。关闭 autoBackfill 时遵守设置。复杂用例可独立编写。
- 仅在 expectationReview 和开工前独立业务规则一致时，用最新版本、file、fromPlan=true、reason 调用 task_correct_test。不得改规则迎合实现。动态补测名称无法确认时按提示复验，勿重复原补丁。
- 同一纯函数有多组明确预期时，task_backfill 用 matrix.examples（每项 [参数数组,预期]）或 matrix.ranges（固定其余参数，按整数起点分段）。传 matrix.auto=true 按业务、规模和前台预算选择深度。单参数连续整数可直接用明确验收条件如「0至9件收5元，10至20件收0元」。未明确的范围不外推。高风险明确小范围可显式指定 exhaustive 替代 auto。禁止照抄实现输出作为预期。仅高风险或怀疑断言不足且严格通过后按需 task_probe，存活或未知不能判定业务失败。核对 review 的阈值或输出差异，排除等价变体后补独立测试。failureKind=check-expectation 先核对需求和断言，execution 或 missing-evidence 先恢复执行证据。
- 补测前检查 guidance.canBackfill，从 recommendations 选对应需求的 test 和 file，从 methodIds 选语义匹配的完整 文件#符号。不要猜测或自动替换业务条件。建议失效时用 task_get 更新，或带 id 调用 task_assets。
- 工具拒绝时看 structuredContent.recovery 和 message。按提示先调整参数、读取最新任务或复验，勿重复原请求。retryable 为 false 时停止该自动操作。发现冻结文件变化时保留现场，禁止自动覆盖、重置或删除用户修改。

- 零用例时 task_start 返回受限任务。先只新增独立的旧行为特征测试，勿改实现。调用 task_characterize 并确认 bootstrap.status 为 characterized 后再开发。特征测试和任务验收条件使用不同名称。未建立保护时即使测试全绿也须报告保护缺口。
- 有副作用的方法，cleanup 填已有测试的准确名称或 checks 中声明的专门清理用例 ID。清理方式填 cleanupNote。清理用例必须真实执行并通过。
- 分别查看 assessment.requirements、protection、health。completed-with-history 表示本次检查通过但完整入口仍有历史失败。列出历史失败，不改无关模块。verified 只报告实际检查范围内通过。
- historical-dependency 表示本次需求可能调用历史失败涉及的方法。按 dependencies 查看仍失败的用例，核对失败输入在新调用方的预期，补充独立边界测试后完整复验。未获授权不要自动修改旧模块。assertion-review 与历史失败同时出现时，先恢复或复核原有断言。

1. 新任务没有 binding 或绑定失效时用 `project_overview` 取得 binding。接手已有任务沿用原 id。阅读实现与调用方，按用户意图写出可验证行为和目标值，不得用当前实现的返回值替代需求。
2. 干净的 Node 原生测试或 pytest 模块可用 `task_start` 启动完整检查。传入 title、checks（behavior 和运行器实际 test 名）、files（只列获准修复的实现文件）。methods 使用文件#符号、purpose、output、sideEffects。存在副作用时指定独立的 cleanup 用例。保留返回的 id 和每轮最新 revision。已有本地改动时保留用户现场，标明未建立任务的原因。
3. 复用已有用例。L3 以上可用 `task_backfill` 为缺少覆盖的纯函数补充示例。数组和对象直接嵌入 args，例如 `[[{"qty":1,"price":10000}],{"member":true}]`。遇到 `ambiguous-json` 时按位置重发原生值。业务确实要求 JSON 文本时才能用 `literalStrings` 确认，例如 `["/args/0"]`。可先用 `previewOnly: true` 检查实际类型。复杂用例由会话按项目规范编写并验证清理步骤。先检查失败是否指向目标行为，实现功能后调用 `task_verify`。
   - 已生成但从未通过的本任务测试若存在重复编码，使用 `task_correct_test`，传入 binding、id、revision、file、decode 和 reason。例如 `decode: ["/args/0","/args/1"]`。该工具保留原始模板、预期与断言，并自动复验。不要用 shell 覆写或删除原文件，不要复制一份测试来规避保护。
   - 旧用例、已通过的示例、手工更改后摘要不匹配的文件、需要修改断言的测试不能自动纠错。保留现场并说明待核对原因。若写入中断，先 `task_get`，再 `task_verify`。
4. 只有 state 为 repairable、原因明确且属于本轮回归或需求必需缺陷时，才用 `task_repair`。不要自行开启修复权限或扩大范围。不要通过新建任务、重置基线、改动断言或绕过工具来规避停机条件。
5. 外部编辑无法标明修改人。首次实现后，仍有关联失败时每批范围内实现改动都计入共享修复预算；读取 used、attempts、externalAttempts 与最新 history 的 budget。超限后停止自动写入。只在 verified 时报告任务通过。其他情况报告实际失败、未验证项、无关缺陷与运行 ID。停止后保留已有改动，说明上一次修复结果。遇到超时或版本冲突，先用 `task_get` 读取状态再决定下一步。

## 被 [test-gate] 打回后怎么办

1. 读打回信息里的失败清单：
   - `新增失败（基线外、重跑仍红）` → 对照本次需求和改动定位原因，优先修复实现。行为变更有意时核对验收条件并保留证据。
   - `本仓库曾全绿，现失败（回归）` → 直接当回归修，**不要重置基线**。
2. 若信息里有 `重跑翻绿 … 判为抖动放行` → 该测试被记了一次 flakyHit（不阻塞）。累计 2 次自动进**隔离区**：隔离期内它红不再打回，但会出现在 `test_gate_status` 的 quarantine 里，连续 10 个全绿回合自动回炉主集。抖动测试该修还是要修（隔离是止血不是治疗）。
3. `baseline-unknown` 表示缺少可比的修改前证据，不得宣称失败早已存在。`coverage-reduced` 表示原有用例缺失或未执行，检查改名、删除、跳过和测试入口变化。
4. 修完再跑一次收工判定即可，无需其他操作。

## 抖动隔离与影响面选择（v0.2 新增，自动，无需配置）

- **抖动隔离**：基线外新增失败时自动复验。只有找到同一用例的通过证据才累计抖动次数，目前支持 Node 和 pytest。重跑仍有新增失败会打回。重跑异常、缺少通过证据或输出不完整时报告无法评估。
- **TIA 影响面选择**：pytest/go 项目会按本回合脏文件映射只跑受影响的测试/包（省 SMR 磁盘 I/O）；映射不可靠时自动退回全量——**安全侧只多跑、不漏跑**。子集跑测全绿时**不清基线、不立绿史**（未跑的用例状态未知）；子集跑测为红且基线不完整时**退回全量**再判定（否则下一轮跑到别的模块，既有红会被误判成新增）；jest/vitest/mocha/node --test/C++ 聚合 exe 暂为全量。
- **按运行器解析失败名**：jest、vitest、mocha、`node --test`、pytest、cargo、go、dotnet、CMake `unit_tests` 各用各的解析器；解析不出的名字剔除耗时后缀后再比较，避免"每次重跑名字都不同 → 永远判抖动"。
- 隔离区在 `test_gate_reset` 时一并清除。

## MCP 工具（主动查询/触发，不等 Stop）

- `test_gate_status` — 只读。检测栈、脏文件、基线、隔离区（quarantine）、**changeSurface 改动面分类**（`jointE2eSuggested=true` 表示本回合前后端双侧都有改动，该做一轮 e2e-suite 联动回归——只提示不自动跑）、日志尾部。
- `test_gate_run` — 立即运行项目完整测试入口并更新绿史/脏标记（**不会覆盖保护基线**）。（代码规范：任何门禁测试执行必须经 `runGate()` 进入，不允许绕过 `runGate()` 裸 spawn 测试命令；包装测试脚本需在 `package.json` `e2eSuite.runner` 声明运行器或内部调用对应测试器，避免 `runner-changed`。）分别读取 `decision`、`testResult`、`scope`，同时查看证据或缺失原因。
- `project_resume` — 用户要求后台复验时，传入最新超时或待复验记录的 ID。查看新记录后再报告结果。
- `run_review` — 仅根据用户明确反馈记录确认、误拦、漏测或假绿。
- `test_gate_reset` — 清除保护基线、观察基线、绿史、隔离区和脏标记。旧保护基线会先自动归档到 `~/.e2e-suite/projects/<项目>/protection-history/`（最多保留 20 份），不会真丢。仅在用户明确要求时使用。
- `baseline_prepare` — 在**当前没有保护基线**时基于干净提交或 HEAD 建立保护基线（已有基线时不会覆盖）；**已有基线增量推进**用 `baseline_prepare({ binding, advance: true, reason: "..." })`（CLI: `gate-cli.mjs prepare --advance`），基于 `file-cache-v1.json` 结转未变测试文件、只重跑受影响/新增文件并归档旧基线；**单文件定向批准**（仅限用户确认合法改写的 `frozen-test`）用 `baseline_prepare({ binding, files: ["tests/..."], reason: "..." })`（CLI: `gate-cli.mjs prepare --files tests/... --reason "..."`），仅重跑并更新目标文件的基线分片。

### 合法改名或运行器升级时如何重建保护基线（主模型流程）

当 `coverage-reduced` 或目标守卫报「用例缺失」，但你核实发现只是**用例改名 / 断言增强 / 测试入口升级**，而非删除或跳过测试：
1. **核实证据**：用 `git log -S <旧用例名>` 或 `git diff` 对比基线提交，确认旧用例只是改名/扩充，且本次 `skipped` 没有异常增加。
2. **征得用户同意**：凡遇到需要用户拍板的门禁拦截（如 `frozen-test` 修改受保护测试、`assertion-review` 旧断言变更、`runner-changed` 运行器变更、`baseline-unknown` 或需要重置/重建保护基线），先用大白话讲清具体改动、原因以及「旧基线会自动归档」，并**优先调用宿主的交互提问弹窗工具（如 `ask_question` / `AskUserQuestion`）**给出 2–3 个清晰选项让用户直接点选（例如「认可改动并重建保护基线」「恢复原受保护测试」），不要只用纯文本提问等待用户手打回复；也绝不自行静默覆盖基线来消除回归。
3. **带原因重置闭环告警**：调用 `test_gate_reset(project_root, reason="<核实结论与改名依据>")`。它会：① 归档旧基线并清除；② 把与该基线关联的测试保护类偏离告警（含已交主模型核实的 `sent` 状态）标记为已解决并写入你的 `reason`，不会把同类告警加入永久屏蔽名单。
4. **重建基线**：紧接着调用 `baseline_prepare({ binding, requirement: "...", fromHead: true })`（不带 `fromHead` 则在干净工作区直接跑全量建基线），并在重建后跑一次 `project_run` 确认新基线有效。

### 需用户确认时的交互提问规范（事件驱动，不强绑工具）

- **触发时机**：仅当门禁拦截原因需要人类拍板且当前无红盘失败用例时（`frozen-test`、`assertion-review`、`runner-changed`，或人工确认重建保护基线）；普通代码 bug / 回归失败、或同时存在失败用例时先修复复验，不自动注入弹窗引导也不打扰用户。
- **事件驱动注入**：Antigravity / ZCode 的 Stop Hook 会在命中上述原因时自动注入引导提示，不要求主模型去调用任何插件自定义弹窗工具。
- **灵活填写原生弹窗**：可直接结合当前上下文（或参考 `run_detail` 返回的 `nextAction.askPrompt` 模板）用大白话自由调整 `question` 与 2–3 个清晰 `options`，优先填入宿主原生提问弹窗（如 `ask_question` / `AskUserQuestion`）供用户点选；若当前宿主无原生提问弹窗工具，则自然降级为编号文字选项。

## 与 e2e-suite 家族的接合（gate-preflight，env 槽）

前后端联动测试开跑前，总控会自动发现 `gate-preflight` 成员：它调 `test_gate_run` 出"门禁绿了才开联动、unit 红先修便宜层"的环境说明（落盘 `<被测系统>/e2e-artifacts/gate-preflight.md`）。unit 级门禁与联动黑盒各守一层：本插件管"每回合快而便宜"，exec 成员管"里程碑全链路"，两层互不越界（联动绝不进 Stop 钩子）。

## 环境变量逃生口（对用户，非模型）

- `TEST_GATE_SKIP=1` — 单次收工跳过。
- `TEST_GATE_NS=0` — 关闭测试文件命名空间检查。
- `TEST_GATE_GIT_CHECK=0` — 关闭"无脏标记时用 git 工作区兜底"的检测（默认开启：Bash/sed/生成器改的文件不会记脏，靠 git 兜底才不会误判成 clean-turn）。
- 数据目录：共享目录 `~/.e2e-suite/projects/<项目哈希>/`（`protection.json` 保护基线、`protection-history/` 归档基线、`runs/` 运行记录、`settings/` 项目设置）与 `%TEMP%\zcode-test-gate\<项目哈希>\`（运行日志与兼容状态）。

## 测试文件命名空间（v1.2.2 起）

写测试文件时遵循 [test-namespace 技能](../test-namespace/SKILL.md)：`tests/<层级>/`（unit/api/e2e/ui）+ 各语言镜像命名。**写在 runner 发现规则之外的文件永不执行**，门禁会照常绿——这是假绿的头号来源。

门禁在两种时机给出命名空间警告（都不拦截，`TEST_GATE_NS=0` 可关）：

- **写时**（PostToolUse）：你刚把测试写到规范外，立刻在 stderr 看到 `[test-gate][namespace]`；
- **收工**（Stop）：判定结果的 `nsWarnings` 里带本回合去重后的清单。

两类警告：`test-outside-namespace`（测试命名的文件在 tests/ 树外，Go/Rust 同位置惯例除外）、`test-will-not-be-discovered`（tests/ 树内含测试声明但命名不匹配发现规则）。**门禁只检测测试文件**——判定靠读内容有没有测试声明，`tests/` 下的 setup/mocks/factories/helpers 等普通代码不误报。

## 测试解耦与去重规范

编写或补充测试时遵循以下 4 条原则（降低耦合与爆炸半径、防止套件膨胀）：

1. **只测公开行为与契约**：断言导出接口、返回值、错误语义和持久化结果，避免耦合内部实现细节。
2. **测试文件与模块一一对应**：单元测试优先放在 `tests/unit/<module>.test.mjs`，避免引入无关模块（单测本地导入超过 4 个、集成/其他测试超过 8 个，或深层引用 `internal/` / `private/` / `vendor/` 等内部路径时触发建议警告）。
3. **fixture 局部且最小化**：尽量局部构造最小测试夹具，避免公共测试 hub 造成改动扩散到大量测试。
4. **新增前先查已有覆盖**：先确认现有 `tests/` 是否已覆盖同一目标与层级；仅在覆盖新行为、分支或边界时新增，避免换名重复堆砌。

**建议性检查（不改变门禁 `pass`/`block`/`unevaluated` 判定）**：
- 写时（PostToolUse）：输出 `[test-gate][hygiene]` 提醒耦合（`high-import-fanout`）、内部路径依赖（`deep-internal-import`）与疑似重复重叠（`duplicate-test-overlap`）。
- 收工（Stop）：新增测试的重复重叠摘要挂载于 `redundancyWarnings`，运行时依赖扇出与源码爆炸半径挂载于 `couplingMetrics`（含 `testFanIn` / `sourceBlast`），仅作反馈指导，不拦截也不伪造绿灯。
- 可用 `TEST_GATE_HYGIENE=0` 关闭测试卫生与耦合建议。

## 栈检测范围（自动，零配置）

npm/pnpm/yarn/bun（package.json test 脚本，按脚本内容识别 jest/vitest/mocha/node --test）、pytest（+TIA）、Python 标准库 unittest（自动发现 `tests/` / `test/` 下 `test_*.py` / `*_test.py`、结构化 JSONL 证据与 TIA）、cargo、go（+TIA）、dotnet(.sln)、CMake+VS（unit_tests 目标，cmake 路径自动从 CMakeCache 解析）、make（test 目标）。检测到疑似测试文件但无可执行入口时返回 `unrecognized-test-stack`（而非静默 `no-test-stack`）；测试器缺失/超时/输出溢出 → `unevaluated` 并告警（门禁坏了绝不卡会话，但也绝不谎报绿）。

## 重型全量测试的智能四层调度与原生后台卡移交

自动收工检查按影响面与开发阶段分层调度（避免每次小改动都强跑 8 分钟全量）：
1. **按文件运行时依赖缓存优先**：基于 `file-cache-v1.json`（Node V8 覆盖率+子进程+`fs.readFile*`，Python `unittest` `sys.setprofile`+`open`+导入图）精确只跑受影响测试（`file-cache-affected`），或超预算时按 `previous-failure` → 新增测试 → `unit/` → 最快 `durationMs` 切片快验（`file-cache-budgeted`）；仅冷缓存时回退核心单测快验（`smart-hub-smoke`）。
2. **日常编辑暂缓重型全量**：未提交的日常迭代若无法缩减为快测且全量预计耗时超过阈值（默认 25 秒，`E2E_SUITE_STOP_BG_MS` 可调，`0` 关闭），返回 `deferred-full-run` 并直接放行收工（仅轻量提示）。
3. **里程碑触发后台任务卡**：提交代码后（`committedEdit`）、严格模式（`profile: 'strict'`）、显式全量（`testScope: 'full'`）或设置 `E2E_SUITE_AUTO_BG_FULL=1` 时，返回 `background-handoff`，请用原生后台命令将 `node "<cliPath>" run "<root>" --full --stream` 挂载到会话原生后台任务卡（Antigravity 用 `run_command(WaitMsBeforeAsync: 500, IsDaemon: false)`，Claude/ZCode 用 `Bash(run_in_background: true)`）。
4. **运行中去重**：启动后用一句话告知用户后台测试已启动即可结束本轮，**不要轮询等待**；后续同一改动的 Stop 命中 `run-in-progress` 会毫秒级放行。
