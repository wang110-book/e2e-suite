# e2e-suite — 自进化测试脚手架家族

前后端联动测试的**技能家族 + 测试门禁**，设计为可跨平台迁移的测试能力资产。
本仓库同时是一个**插件市场**——客户端添加市场后可直接安装（一个整包，全功能）。

**v1.4.9** 包含[项目控制台与配置服务](docs/design/configuration.md)、Antigravity 原生钩子与控制面板交互升级、开发版/正式版双通道独立更新（数据共享 `~/.e2e-suite`）、主模型合法重建基线闭环（`test_gate_reset(reason)`）、预算预设档位（最高 1 小时 / 不限时）、L3–L5 任务验收与可验证资产闭环（[Phase 5](docs/design/phase-5.md)）、可选独立门禁分析模型以及多运行器证据与宿主兼容矩阵（[Phase 6](docs/design/phase-6.md)）。[产品需求](docs/design/product.md)与[实施路线](docs/design/roadmap.md)记录各阶段能力和后期可选扩展。

[第七阶段工作区说明](docs/design/phase-7.md)涵盖执行证据、选测保护、冲突恢复和模型请求权限。连接测试及失败请求均计入每日上限，技能正文需单独授权。旧版已验证但尚未应用的候选可能需要重新验证。

### 测试辅助的范围

插件帮助发现和定位程序错误、业务逻辑错误，并提示可能的需求偏离。普通开发可直接运行测试，无需创建任务。已有修改时，可用 `task_start(readOnly: true)` 仅验证。详见[测试边界与证据范围](docs/design/phase-8.md)。

### 如何看懂任务结果

| 任务结果 | 下一步 |
|---|---|
| `verified` | 指定检查与完整测试通过。若 `assessment.basis=tests`，只证明这些测试通过，未独立确认业务预期。 |
| `completed-with-history` | 本次检查通过，完整入口仍有历史失败。列出失败项，停止重复修补无关代码。 |
| `pending / historical-dependency` | 本次需求可能依赖仍失败的功能。核对 `dependencies` 指向的历史用例，在新调用处补边界样例后复验。 |
| `pending / boundary-review` | 已有方法改动涉及未覆盖边界。核对是否为误改，或按独立业务预期补充边界测试后完整复验，勿依据当前实现猜测预期值。 |
| `assertion-review` | 旧断言或输入范围已变化。即使同时有已提交的失败，也须恢复或复核保护资产。 |

Phase 7.1–7.3 在严格模式和 L5 自主模式下拦截零执行、缺少测试汇总及入口变化造成的假绿。默认模式保留警告。受控修复与自动补测受测试文件和 Git 写入检查约束。计划方法尚未实现时，补齐实现再调用 `task_verify` 可重试未落盘的自动补测。失败摘要会过滤常见凭据格式，仍应避免在异常中输出机密。面板显示运行代码的构建摘要和近期失败记录。详见[历史失败与验收范围](docs/design/phase-7.md#phase-73)。

## 首次打开测试门禁

| 客户端 | 打开面板 | 目录列表为空时 |
| --- | --- | --- |
| [ZCode Desktop](https://zcode.z.ai/cn/docs/ADE-tools) | 在本地工作区进入会话，点右侧面板的「+」→「测试门禁」 | 从命令中心打开本地工作区，再在该项目会话中打开面板 |
| [Antigravity App](https://antigravity.google/docs/mcp-apps/) | 插件根目录为 `e2e-suite/`。在侧栏插件菜单或左侧 Plugins 打开「测试门禁」 | 点击「添加项目」选择本机文件夹。若客户端管理工作区目录，新建项目时用 Add Folder 添加文件夹，再从项目会话打开面板 |
| [ChatGPT Apps](docs/chatgpt.md) | 运行 `npm run mcp:chatgpt -- --root <项目目录> --token <强口令>`，经 HTTPS 隧道将 `/mcp` 接入连接器（`text/html+skybridge`） | 在服务端通过 `--root` 或 `E2E_SUITE_PROJECT_DIRS` 显式授权本地目录 |
| [OpenAI Codex](docs/chatgpt.md#二openai-codexcodex-cli--codex-app-本地直连) | 使用 `e2e-suite/.codex-plugin/plugin.json` 或在 `~/.codex/config.toml` 配置本地 stdio `server.mjs`（`E2E_SUITE_HOST=codex`） | 确认 Codex 当前工作区或环境变量指向目标项目目录 |

1. 在「选择项目」中按名称或路径搜索，核对完整路径后点击目录。列表包括工作区和下一层有项目标记的文件夹。
2. 选到上层文件夹时，如果没有检测到测试命令，可点「浏览子目录」逐层打开，再点「选择此目录」。用「切换项目」返回列表，用右上角刷新按钮重新读取目录。
3. 选中项目只查看状态。运行测试、创建和验证任务、建立基线或重放候选都可能执行项目代码，请先确认项目和候选来源可信。

| 面板 | 常用操作 |
| --- | --- |
| 总览 | 选择全部测试、交付检查或局部反馈。查看运行结果、门禁判定和实际生效的能力。最近 25 次运行按时间排列，柱高代表耗时，点击柱子跳转到对应记录行展开详情。支持查看基线详情与历史基线弹窗。 |
| 运行记录 | 每页 20 条，按判定、待复核拦截、会话、日期和模块筛选。展开记录查看运行详情并复核。任务由宿主对话调用下方的任务工具创建和查找。 |
| 资产与技能 | 默认展开「测试用例资产」（合并保护基线、项目测试与 L5 回归资产，可分页搜索并预览源码片段）；折叠区含「回归资产候选（L5）」流水线与可搜索分页的「测试技能库」。 |
| 设置 | 检查策略（预设等待上限档位：跟随上级 / 1–60 分钟 / 不限时）、功能模块、目标守卫与分析模型统一为两级可折叠卡片。API Key 模式使用本机明文文件，推荐环境变量模式。 |

运行判定为「放行」时仍可能存在已知失败。柱图按门禁判定着色，点击指标查看仍保留的记录。默认保留最近 200 次运行，已复核的记录最多保留到最近 400 次。仅局部反馈不足以证明完整回归通过。

切换项目不会取消原项目的运行，原结果仍写回原项目。面板只允许停止本次请求对应的运行。更新开发版前请核对文件清单，开发源缺少插件清单、门禁核心、MCP 入口或面板时会拒绝更新。预览后文件发生变化，请重新检查更新。若提示未完全恢复，请保留提示中的备份目录。

反重力没有提供工作区根目录时，本地 App 面板可从 `~/.gemini/config/projects` 列出已保存且仍存在的本机项目。列表仅供面板选择，选中后才建立本次连接的绑定。可在 `mcp_config.json` 中将 `E2E_SUITE_RECENT_PROJECTS` 设为 `0` 关闭。额外选择文件夹时 Windows 使用系统对话框，macOS 使用 osascript，Linux 需要 Zenity。客户端提供工作区根目录时，以该列表为准。

在 Antigravity 和 ZCode 中，仅宿主会话挂载的工作区目录会执行回复结束后的自动收工检查；通过面板「添加项目」或最近项目清单单独打开、未挂载到当前会话的目录仅支持手动运行。其他没有交互页面的客户端可以调用 `project_overview`，传入 `view: "projects"` 获取当前已绑定目录列表。

大项目可以先点「单次设置」，选择「15 分钟」，再点「立即验证」。单次时限不会改写项目默认值。测试工具单独规定的超时仍然有效。

例如，在「设置」中选择「本机当前项目」，把等待上限改为「5 分钟」并保存。其他会话可读取这个默认值。临时验证时使用「只用一次」，或在宿主提供可靠会话标识时选择「仅本次会话」。保存后可撤销该层最近一次修改。

### 在改动前保护已有功能

已安装插件后，在有 Git 提交的 Node 原生测试、pytest、Jest 或 Vitest 项目中，**默认开启无感自动基线（`autoBaseline`）**：当编辑代码或打开控制面板时若尚无基线，插件会在后台基于干净的 `HEAD` 快照自动建立保护基线，**即使当前工作区已有未提交改动也不会把半成品混入基线，也不会打断你的编码**。也可随时在「总览 → 修改前的测试基线」点击「运行并建立基线」（支持 `fromHead: true` 从干净 `HEAD` 快照立即采集）。收工默认优先检查受影响范围，也可在「设置」中选择「完整入口」。

前台超时后可以在总览启动后台完整复验。运行详情保留测试范围、基线提交、缺失用例及复验来源。遇到误拦、漏测或假绿时，可在详情中提交复核。详见[保护基线与指标口径](docs/design/configuration.md#修改前保护与复核)。

### 自适应交付（Phase 4.4 开发分支）

默认保留标准模式。可在项目侧栏「设置 → 交付策略」启用[自适应交付](docs/design/phase-4-4.md)。改动前先在干净的 Git 提交准备基线。单个 Node 实现文件改动时，新增独立用例直接调用该实现，收工时自动执行完整检查。没有 Stop 的宿主可用 `project_run` 并传 `delivery: true`。复杂需求、授权修复和指定方法验收继续用完整任务。

### 按任务验收与修复

在已绑定项目的对话中，请主模型调用 `task_start` 创建任务，用 `task_get` 读取指定任务或最近任务，完成修改后调用 `task_verify`。新建 L5 回归测试请使用独立的新文件，已有目标文件不能被候选替换。

### 分析模型复核

默认只发送摘要。启用扩展范围可附带变更统计和脱敏错误尾部。在项目或全局的分析模型设置中，另行选择是否允许发送代码差异、失败测试源码。两项授权默认关闭，对手动、批量和自动复核都生效。没有当时的内容摘要，或复核时无法匹配模块与内容时，相关源码不会发送。失败归因与自动复核可独立开关。自动复核只处理有失败证据的拦截。人工确认模型结论后锁定，误拦率只统计人工复核。

### 连续开发与历史保护

[4.8 自主测试质量](docs/design/phase-4-8.md)将测试计划接入首次验收。已有明确分段或项目预先提交的业务规则时，可自动补测。唯一纯函数也可在 `task_verify` 同次提供 matrix。受控预期纠错和动态测试保护见[操作约定](docs/design/tasks.md#phase-48-自主补测和预期纠错)。

[4.9 历史测试资产保护与业务故障检出](docs/design/phase-4-9.md)跟踪旧测试的输入和预期，改进整数关系抽样与连续开发中的首次验证。

[4.7 业务行为覆盖](docs/design/phase-4-7.md)支持把需求中的多个输入和预期合并为一份测试。整数分段默认检查边界和代表值，可按需遍历小范围的全部整数。通过后可用 `task_probe` 检查测试能否发现典型错误。失败后只新增了独立测试时，可随修复补丁一起完整复验。参见[运费示例](docs/design/tasks.md#phase-47-业务行为补测)。

[4.6 连续开发](docs/design/phase-4-6.md)支持两种修复方式。已在编辑器里完成修改时，用现有绑定调用一次 `task_verify`，各视图都可续接当前提交与会话的唯一未完成任务，使用 `requestId` 或 `reuseRunId` 时须指定任务和版本。由插件应用修复时，可用 `task_repair` 的 `edits` 一次提交 1 至 8 个不同的授权文件，整批共用一次预算和一次完整复验。遇到中断保留现场，按[任务恢复说明](docs/design/tasks.md)核对。

见[效率专项与兼容说明](docs/design/phase-4-3.md)。MCP 的项目总览、项目运行和任务工具默认返回摘要。依赖原有完整字段的客户端请传 `view: "full"`。同一工作区可复用绑定，已知目标和用例时直接 `task_start`，按需检索资产。验收后可直接读取 `task_verify` 的三项结论和运行编号。重复请求只返回旧收据时，请勿据此判定当前代码通过。

参见[连续 20 轮开发对照、故障注入与规模样本](docs/design/phase-4-2-p2.md)。冻结文件有变化时，`recovery.change` 提供文本差异和可静态识别的用例名变化。这些信息仅用于定位，仍需保留原测试并在独立文件补充用例。

新函数可在授权文件内用 `planned: true` 登记。修复前查看 `task_get` 的 `guidance.changedFiles`，有变化先复验。任务侧栏的「开发流畅度」显示近期操作的拒绝、重复和重试受理次数，验收结论仍以实际运行结果为准。

在修改代码前，先查看 [Phase 4.2 的补测建议与恢复规则](docs/design/phase-4-2.md)。`task_start` 和 `task_get` 返回的 guidance 列出冻结文件、完整方法 ID 和可补条件。出现 `truncated` 时请按需获取详情，未列出的原测试仍受保护。请在独立文件新增测试，遇到拒绝时查看 recovery，按当前任务状态继续。

在干净的 Git 工作副本中，可以对当前会话说「先检查可复用的计价方法，给购物车增加满三件优惠，保留原价测试，修复范围只限 price.mjs」。会话建立任务并记录验收条件。侧栏「任务」显示最近任务的保护清单、补测依据、修复次数和复验结果。打开页面不会执行测试。

默认请求 L3，可在满足条件时补测。任务内修复需要用户明确开启 L4 或更高等级、自主模式和「任务内修复」，并保留正数预算。使用方式和适用边界见[开发任务流程](docs/design/tasks.md)。

Phase 4.1 增加了补测输入预检、重复编码纠错和外部编辑计数。若参数本身是数组或对象，请传原生 JSON 值。已生成的测试若需要纠错，先读[保护规则与参数示例](docs/design/phase-4-1.md)。

## 安装（推荐：插件市场）

在 ZCode 客户端的 插件 → 市场 → 添加市场 中填入仓库地址：

```
wang110-book/e2e-suite
```

添加后安装 **e2e-suite** 一个插件即得全部功能（技能家族 + 测试门禁 hooks + MCP 工具）：

| 组成 | 内容 |
|---|---|
| skills/（3 个顶层入口） + catalog/skills/（19 个按需子技能） | 仅常驻 `frontend-backend-e2e`、`gate-guide`、`test-namespace`（显著降低常驻 Skill Token）；其余 19 个按需经 `family_skills` 读取，并支持复制到项目层（`.e2e-suite/skills/`）或全局层（`~/.e2e-suite/skills/`）导入自定义技能、停用去契约与彻底卸载 |
| hooks/ | Stop 收工把关：改完代码自动跑测试栈，基线全自动、抖动隔离、回归拦截 |
| mcp/ | `project_overview` / `project_run` / `settings_*` / `runs_*` / `task_*` / `l5_assets`（含 `propose_and_verify`）/ `gate_model` / `test_gate_*` / `family_skills` + 面板专属 `modules_manage`（4 大工具能力包双层开关、三层技能、设计目标）与 `qa_assist`（全链路本地确定性兜底） |

## 仓库结构

```
marketplace.json           市场清单（github 源格式；.claude-plugin/ 下同步一份兼容）
CHANGELOG.md               版本历史（对外行为变化；发版时与 bump 同步维护）
e2e-suite/                 唯一插件（一体化）
  ├─ .zcode-plugin/plugin.json        ZCode 插件清单（声明 skills + hooks + mcpServers）
  ├─ .antigravity-plugin/plugin.json  Antigravity 插件清单
  ├─ .codex-plugin/plugin.json        OpenAI Codex 插件清单（配套 .codex-plugin/mcp.json）
  ├─ mcp/http-server.mjs              Streamable HTTP MCP 服务（ChatGPT Apps / Skybridge）
  ├─ mcp/runtime.mjs                  共享 MCP 协议分发核心（stdio / HTTP 共用）
  ├─ hooks.json                       Antigravity 钩子配置（PostToolUse / Stop）
  ├─ mcp_config.json                  Antigravity MCP 服务配置
  ├─ skills/                          3 个常驻入口技能（frontend-backend-e2e / gate-guide / test-namespace）
  ├─ catalog/skills/                  19 个按需子技能（经 family_skills 读取）
  ├─ lib/gate-core.mjs                平台无关判定引擎
  ├─ lib/gate-cli.mjs                 任意宿主 CLI 入口
  ├─ lib/family.mjs                   家族成员发现与 before/after 拓扑编排
  ├─ hooks/                           ZCode / Antigravity Stop & PostToolUse 薄壳
  └─ mcp/                             MCP stdio 薄壳（`server.mjs`）、控制台面板（`project.html`）、后台执行器（`tool-worker.mjs`）
tools/install.mjs                     本机热调部署（支持 `--antigravity` / `--all`）
tools/install-dev.mjs                 安装独立开发版轨道（`e2e-suite-dev`，共享 `~/.e2e-suite` 数据）
tests/unit/gate-core.test.mjs         门禁与编排的回归测试（node --test，零依赖）
.github/workflows/test.yml     CI：Node 20/22 × Ubuntu/Windows + 版本号一致性
tools/bump.mjs             统一版本号（发版必跑，否则客户端更新不到）
tools/sync.mjs             本机已安装插件/运行时 → 本仓库（维护者同步改动）
tools/install.mjs          本仓库 → 本机运行时（维护者热调，版本门控）
```

## 发版流程（重要）

ZCode 的插件更新是**版本号驱动**的：`marketplace.json` 里的 `version` 不变，即使仓库代码变了，客户端执行 `zcode plugins update` 也只会得到 `already up to date`，已安装缓存（`cache/<市场>/<插件>/<版本>/`）不会重新拉取。

因此**每次发版必须同步版本号**。

```bash
node tools/bump.mjs 1.3.0     # 同步仓库、市场、两端插件清单及 MCP 服务和面板版本
# 在 CHANGELOG.md 顶部追加本次条目（新增/修复/变更三栏，只记对外行为）
npm test
git add -A && git commit -m "..." && git push
```

`bump.mjs --check` 会校验所有版本号，已接入回归测试用例，漏改会被门禁拦下。发版时 `bump.mjs` 会自动调用 `tools/update-manifest.mjs` 刷新根目录 `update-manifest.json`（面板增量更新清单），CI 会校验清单与当前插件文件一致。

面板顶栏提供「检查更新」：按最新发布 tag 读取 `update-manifest.json`，只增量同步变化的托管文件（新增/更新/删除）并自动备份回滚，不触碰用户自定义文件；更新完成后需重启宿主使后端代码生效。

客户端更新（三步，缺一不可）：

```bash
zcode plugins update e2e-suite@e2e-suite   # 先刷新市场再拉新版本
# 重启 ZCode 宿主 —— hooks 与 MCP 只在启动时加载
```

版本号不会自动递增，也没有后台轮询：市场目录会自动刷新，但**已安装的插件不会自己更新**。

## MCP 工具（装完插件即可被 AI 调用）

| 工具 | 作用 | 典型场景 |
|---|---|---|
| `project_overview` / `settings_get` | 查看项目、绑定、配置来源和版本 | 打开面板，查询当前项目的实际检查策略 |
| `settings_update` / `settings_revert` | 保存指定字段或撤销最近修改 | 按用户指定范围调整预算，恢复继承 |
| `project_run` | 对绑定项目运行完整入口，接受仅本次有效的 `once` | 临时严格验收 |
| `task_assets` / `task_start` | 查找方法和用例，登记需求、保护证据和修复范围 | 在修改前规划任务 |
| `task_backfill` / `task_verify` | 为纯函数新增单例或多样本测试，严格运行完整入口 | 验证需求与旧功能 |
| `task_probe` | 在临时副本中单独检查生成测试对变异的敏感度 | 按需寻找遗漏的断言 |
| `task_characterize` | 在未修改的零测试项目上执行新写的旧行为测试 | 建立特征保护，保留原始空运行 |
| `task_correct_test` | 还原本任务尚未通过的生成用例中重复编码的参数，保留预期值并复验 | 受控纠错 |
| `task_repair` / `task_get` | 应用限定补丁并复验，查询证据 | 处理本任务关联失败 |
| `baseline_prepare` | 运行完整测试，保存当前模块的修改前证据和可选需求说明 | 开始改动前 |
| `project_resume` | 在后台严格复验当前代码 | 最近一次项目根目录检查超时或待复验 |
| `run_review` | 将用户反馈关联到运行 ID | 确认拦截、误拦、漏测或假绿 |
| `runs_list` / `run_detail` | 分页查询历史和运行快照 | 查某次失败的改动范围、执行证据与当时配置 |
| `test_gate_status` | 只读查询：检测到的测试栈、脏文件、基线（已知失败）、抖动隔离区、日志尾部 | 想知道"门禁现在怎么看这个项目" |
| `test_gate_run` | 立即完整跑一次判定（构建+测试+基线比对），不等 Stop 事件（不更新保护基线） | 想现在就要红绿灯结论（CI 式触发） |
| `test_gate_reset` | 归档并清除修改前保护基线、观察基线、绿史、隔离区和脏标记，保留运行历史；可选 `reason` 参数在核实后自动闭环关联保护类偏离告警 | 用户明确要求重置或合法重建基线（配合 `baseline_prepare`） |
| `family_skills` | **家族测试入口**：扫描契约块发现全部在册成员，返回清单（phase/inputs/outputs）+ 按 `before`/`after` 拓扑排出的执行计划（env→design→exec→assert→report，custom 按约束插入；成环会显式报告 conflicts） | 想知道"这个项目装了哪些家族成员、联动该按什么顺序跑"；拿到计划后用宿主 Skill 工具逐个加载执行 |

拦截本身在 hooks（Stop 收工把关）——MCP 工具只能被模型主动调用，无强制力；两者配合：hook 管"别忘了跑"，MCP 管"随时可查可触发"。`family_skills` 默认只发现与排程，不自动加载技能；传入 `skill` 参数可按需读取单个已开启技能的正文（供主模型核对契约与步骤），实际加载与计划确认仍是宿主/用户的职责（编排红线不变）。

### 三种判定结果

| decision | 含义 | hook 行为 |
|---|---|---|
| `pass` | 全绿 / 失败都在基线或隔离区内 / 抖动放行 / 本回合没改代码 | 放行 |
| `block` | 新增失败、回归、构建失败 | exit 2 打回会话 |
| `unevaluated` | **门禁无法评估**：测试器缺失、超时、输出溢出、输出不可解析 | 放行会话但显式告警（不伪装成绿） |

`unevaluated` 把"门禁坏了"与"测试通过了"区分开（此前超时、输出溢出、解析失败都被折叠成 `pass`）。各能力的版本沿革见 [CHANGELOG.md](CHANGELOG.md)。

### 测试文件命名空间

写测试文件的放置与命名规范，作为独立技能 [test-namespace](e2e-suite/skills/test-namespace/SKILL.md) 交付（`description` 命中"新建/移动测试、测试没跑起来、审查测试树"即触发）：目录 `tests/<层级>/`（unit/api/e2e/ui）+ 各语言镜像命名（JS `*.test.*`、Python `test_*.py`、Go 同位置 `*_test.go`、C++ 需注册进聚合目标）。

**为什么重要**：runner 只发现符合其命名规则的文件。写在规则之外的测试**永远不会执行**，而门禁照常判定绿色——这是"假绿"的主要来源。

门禁的自动提醒（都不拦截，`TEST_GATE_NS=0` 可关）：

- **写时**：PostToolUse 检测到偏离立刻在 stderr 打 `[test-gate][namespace]`，agent 当轮就能改；
- **收工**：Stop 判定结果的 `nsWarnings` 里带去重清单。

两类：`test-outside-namespace`（测试文件在 tests/ 树外，Go/Rust 同位置惯例除外）、`test-will-not-be-discovered`（tests/ 树内含测试声明但命名不符发现规则）。

**只检测测试文件，不误报普通项目文件**：`tests/` 下的 `setup.js`、`mocks/*`、`factories/*`、`helpers.js` 这类非测试代码不会被打扰——判定靠**读文件内容**（有没有 `test(` / `def test_` / `#[test]` / `[Fact]` 等测试声明），不是只看路径。

## 非 ZCode 宿主 / CI 用法

`e2e-suite/lib/gate-core.mjs` 是纯 Node 判定引擎（零宿主依赖），任何能跑 node 的地方：

```bash
node e2e-suite/lib/gate-cli.mjs run /path/to/your-project --ci    # 0=pass 1=block 3=unevaluated，stdout 为 JSON
```

CLI 的 `--ci`（或环境变量 `CI=true`）运行完整项目测试入口。它不会接受首红、更新开发基线或登记抖动。开发门禁区分放行决定、测试结果和执行范围。当前能核验 Node 与 pytest 改动测试文件的执行证据，范围以实际运行报告为准。

开发机可在修改前执行 `node e2e-suite/lib/gate-cli.mjs prepare /path/to/module "保留购物车结算"`。保护基线按本机工作副本保存，新检出的 CI 工作区不会自动获得开发机上的基线。

自己接宿主薄壳（hooks/MCP）参考 `e2e-suite/hooks/gate-hook.mjs` 即可。

## 自测

```bash
npm test          # Node 自动发现单测与 Node/MCP 集成测试
npm run test:pytest # 真实 pytest 集成测试，需先安装 pytest
npm run test:panel  # Chromium 浏览器与真实 MCP 进程，需 Playwright
```

面板验收可使用 `npm install --no-save --no-package-lock --ignore-scripts playwright@1.64.1` 和 `npx playwright install chromium` 准备依赖，也可通过 `NODE_PATH` 使用已有 Playwright。按需设置 `PANEL_OUTPUT` 保存截图。脚本使用临时 Git 项目和隔离配置，模拟 Antigravity 与 ZCode 的消息桥接，不代表真实客户端已通过验收。

单测位于 `tests/unit/`，真实运行器和 MCP 测试位于 `tests/integration/`。CI 在 Node 20/22 × Ubuntu/Windows 上执行两组测试，并独立检查版本一致性。

覆盖：基线生命周期（含 partial 基线补全）、TIA 子集跑测、各运行器失败名解析、超时/输出溢出、构建失败、跨盘符脏标记、Bash 外部写入兜底、hook 容错、家族拓扑编排与成环检测。

## 家族契约（接入新成员）

在成员技能 SKILL.md 正文加：

```markdown
## 家族契约（e2e-suite）

- phase: env|design|exec|assert|report|custom
- before: <phase/成员>
- after: <phase/成员>
- inputs: <消费的产物>
- outputs: <落盘的产物>
- idempotent: yes|no
```

总控下次运行自动发现，零改动。详见 `e2e-suite/skills/frontend-backend-e2e/references/suite-contract.md`。

## 设计立场

- **纪律沉淀自真实事故**：断言必须能红、skip 计 PASS 要报 NOT-RUN、PUT 200≠生效要读回、免鉴权端点有副作用按破坏性对待、读不到显式 UNAVAILABLE——每条都有实测踩坑背书（见 `harness-scaffold/SKILL.md` 的坑注记）。
- **自进化**：金丝雀成员对账种子命中/漏抓，漏抓产出"只增式"进化提案，留进化日志、可否决回退；用例集按结算纪律逐轮晋升。
- **门禁与内容分离**：gate 只回答"这个项目有什么测试、绿不绿"，不关心测试内容——所以它零配置、可迁移。测试内容由 harness-scaffold 在各项目现场生成。

## 安全模型与隐私边界

- **本机优先与零外部依赖**：核心运行代码零第三方依赖，基线、运行记录与设置仅保存在本机 `~/.e2e-suite/`（或 `E2E_SUITE_HOME`）。
- **API Key 系统级凭据保护**：Windows 使用 DPAPI（`CurrentUser`）、macOS 使用 Keychain、Linux 桌面使用 `secret-tool`（无桌面环境自动降级为 `0600` 权限文件）；也推荐使用 `env` 环境变量模式实现零落盘。
- **更新清单 Ed25519 签名**：官方自更新通道支持双公钥槽位（`primary` / `backup`）验签，防止同源清单篡改；自定义 Fork 与开发版通道不阻断。密钥生成与签发见 `tools/sign-manifest.mjs`。
- **外发脱敏与前端隔离**：诊断输出与复核证据在落盘/外发前经过脱敏与预算控制；`project.html` 声明严格 `Content-Security-Policy` meta；Streamable HTTP MCP 服务在非 loopback 地址监听时强制 `--token` 并启用 `/mcp` 速率限制。
- **社区与漏洞报告**：安全漏洞私密报告与贡献流程见 [SECURITY.md](SECURITY.md) 与 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 隐私声明

本仓库内容为通用方法论与引擎代码，不含任何特定项目的代码、凭据、私有路径或个人信息。

## License

MIT
