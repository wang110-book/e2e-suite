# e2e-suite

<p><strong>简体中文</strong> · <a href="README.en.md">English</a></p>

给 AI 编程助手装上一道**“收工测试门禁”**——改完代码自动跑回归，防止改 A 坏 B、偷改断言和假绿。

![e2e-suite 测试门禁概览](docs/assets/overview.png)

## 为什么需要它？

- **防止改 A 坏 B**：自动从干净的 `HEAD` 留底建基线；AI 结束本轮修改时自动触发检查，出现新增回归直接打回，老问题和新问题分开算。
- **防止“假通过”和偷删断言**：零执行、缺少测试汇总、弱化旧断言或删改保护测试，都会被直接识破并拦截。
- **日常改动快、提交前严**：平时只测受影响范围，不拖慢开发；提交/交付前先过 6 条红线检查，必要时自动升级全量测试。
- **对你的仓库 100% 只读**：门禁只负责检查、归因和提示，绝不偷偷改你的业务代码，也绝不覆盖你的测试文件。

## 三种门禁模式怎么选？

| 模式 | 一句话说明 | 适合场景 |
| --- | --- | --- |
| **智能（`smart`，默认推荐）** | 日常只测受影响范围；提交/交付先过 6 条红线，触发就自动升级全量 | 大多数项目日常开发 |
| **标准（`standard`）** | 日常跑受影响测试，提交/交付固定跑全量 | 想更稳妥的中小项目 |
| **严格（`strict`）** | 每次都跑全量，并硬拦截假绿与公开接口移除 | 发版期 / 核心基础设施 |

## 快速安装

当前主线版本 **`v1.5.0`**（支持 Node 原生测试、pytest、Jest、Vitest，含可视化测试门禁控制台）：

- **ZCode**：插件 → 市场 → 添加市场，填入 `wang110-book/e2e-suite` 后安装 `e2e-suite`。
- **Antigravity**：安装仓库内的 `e2e-suite/` 目录即可（自带原生钩子与控制面板）。
- **Codex / ChatGPT Apps**：详见下方 [首次打开测试门禁](#首次打开测试门禁) 与 [docs/chatgpt.md](docs/chatgpt.md)。

> 历史技术细节：[配置与三模式说明](docs/design/configuration.md) · [第七阶段工作区说明](docs/design/phase-7.md)（连接测试及失败请求计入每日上限，技能正文需单独授权；旧版候选可能需重验）

---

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

严格模式（`strict`）下硬拦截零执行、缺少测试汇总、测试入口变化造成的假绿以及公开导出接口移除（`public-api-removed`）；智能与标准模式保留提示/基线保护。测试插件对用户项目仓库 100% 只读，不代改业务代码，也不代写或覆盖测试文件。失败摘要会过滤常见凭据格式，仍应避免在异常中输出机密。面板显示运行代码的构建摘要和近期失败记录。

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
| 资产与技能 | 默认展开「测试用例资产」（合并保护基线与项目测试，可分页搜索并预览源码片段）；下方含可搜索分页的「测试技能库」。 |
| 设置 | 仅管当前项目（`project` 层）；顶栏「全局设置」独立页管个人全局默认（`global` 层）。核心字段收敛为 4 项：`gateMode`（智能 / 标准 / 严格）、`foregroundBudgetMs`（10 / 20 / 60 分钟 / 不限时，默认 20 分钟）、`autoBaseline`、`namespaceWarnings`。外部辅助分析模型独立折叠配置。API Key 模式使用系统安全存储或本机受控文件，推荐环境变量模式。 |

运行判定为「放行」时仍可能存在已知失败。柱图按门禁判定着色，点击指标查看仍保留的记录。默认保留最近 200 次运行，已复核的记录最多保留到最近 400 次。仅局部反馈不足以证明完整回归通过。

切换项目不会取消原项目的运行，原结果仍写回原项目。面板只允许停止本次请求对应的运行。更新开发版前请核对文件清单，开发源缺少插件清单、门禁核心、MCP 入口或面板时会拒绝更新。预览后文件发生变化，请重新检查更新。若提示未完全恢复，请保留提示中的备份目录。

反重力没有提供工作区根目录时，本地 App 面板可从 `~/.gemini/config/projects` 列出已保存且仍存在的本机项目。列表仅供面板选择，选中后才建立本次连接的绑定。可在 `mcp_config.json` 中将 `E2E_SUITE_RECENT_PROJECTS` 设为 `0` 关闭。额外选择文件夹时 Windows 使用系统对话框，macOS 使用 osascript，Linux 需要 Zenity。客户端提供工作区根目录时，以该列表为准。

在 Antigravity 和 ZCode 中，仅宿主会话挂载的工作区目录会执行回复结束后的自动收工检查；通过面板「添加项目」或最近项目清单单独打开、未挂载到当前会话的目录仅支持手动运行。其他没有交互页面的客户端可以调用 `project_overview`，传入 `view: "projects"` 获取当前已绑定目录列表。

默认 `smart` 模式：日常编辑收工基于运行时依赖图与 `file-cache` 精准选测；交付/提交里程碑先校验 6 条硬安全红线，任一命中安全升档全量，全部通过则执行 100% 受影响测试闭环（无预算截断）。`standard` 模式日常跑受影响测试、提交/交付跑全量；`strict` 模式每次强制全量并硬拦截假绿与公开导出移除。

大项目可在「设置 → 等待上限」或顶栏「全局设置」中将默认 20 分钟调整为 10 分钟、60 分钟或不限时（保存后可撤销最近一次修改）。测试工具单独规定的超时仍然有效。

### 在改动前保护已有功能

已安装插件后，在有 Git 提交的 Node 原生测试、pytest、Jest 或 Vitest 项目中，**默认开启无感自动基线（`autoBaseline`）**：当编辑代码或打开控制面板时若尚无基线，插件会在后台基于干净的 `HEAD` 快照自动建立保护基线，**即使当前工作区已有未提交改动也不会把半成品混入基线，也不会打断你的编码**。也可随时在「总览 → 修改前的测试基线」点击「运行并建立基线」（支持 `fromHead: true` 从干净 `HEAD` 快照立即采集）。收工默认优先检查受影响范围，也可在「设置」中选择「完整入口」。

前台超时后可以在总览启动后台完整复验。运行详情保留测试范围、基线提交、缺失用例及复验来源。遇到误拦、漏测或假绿时，可在详情中提交复核。详见[保护基线与指标口径](docs/design/configuration.md#修改前保护与复核)。

### 按任务只读验收

在已绑定项目的对话中，请主模型调用 `task_start` 创建只读验收任务，用 `task_get` 读取指定任务或最近任务，在工作区完成代码与测试修改后调用 `task_verify` 复验。插件不替主模型修改业务源码或编写测试文件，仅提供验收结论、失败归因与只读诊断简报。

### 分析模型复核

分析模型默认关闭，启用后默认不限次数（`maxCallsPerDay: 0`）、单次超时 15 分钟（`timeoutMs: 900000`），所有诊断与证据强制脱敏并支持通过 `excludePaths` 排除敏感路径。自动触发随 `gateMode` 联动：`smart` 自动辅助失败诊断与覆盖盲区；`strict` 额外自动辅助交付复核；`standard` 仅在手动点击排查/复核时调用。人工确认模型结论后锁定，误拦率只统计人工复核。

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
| mcp/ | `project_overview` / `project_run` / `settings_*` / `runs_*` / `task_*`（只读验收）/ `gate_model` / `test_gate_*` / `family_skills` + 面板专属 `modules_manage`（三层技能与面板操作）与 `qa_assist`（全链路本地确定性兜底） |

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
tools/build-ui.mjs                    将 ui/ 模块化源码构建为单文件 e2e-suite/mcp/project.html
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
| `settings_update` / `settings_revert` | 保存指定字段（仅支持 `project` / `global` 两层）或撤销最近修改 | 按用户指定范围调整模式或等待上限，恢复继承 |
| `project_run` | 对绑定项目运行测试（可选 `feedbackOnly` 或 `delivery`） | 主动完整验证或交付检查 |
| `task_assets` / `task_start` | 查找方法和用例，登记只读验收清单与保护基线 | 在修改前规划验收条件 |
| `task_verify` / `task_get` | 对当前工作区执行完整只读验收，返回失败归因与诊断简报 | 验证需求与旧功能 |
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
- **GitHub 正式版增量校验与回滚**：面板自更新仅拉取官方 GitHub 正式发布标签与 `update-manifest.json`，逐文件校验 **SHA-256**、路径边界与 `planHash` 过期状态，原子写入并在任意失败时自动回滚，不修改用户数据与自定义文件。
- **外发脱敏与前端隔离**：诊断输出与复核证据在落盘/外发前经过脱敏与预算控制；`project.html` 声明严格 `Content-Security-Policy` meta；Streamable HTTP MCP 服务在非 loopback 地址监听时强制 `--token` 并启用 `/mcp` 速率限制。
- **社区与漏洞报告**：安全漏洞私密报告与贡献流程见 [SECURITY.md](SECURITY.md) 与 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 隐私声明

本仓库内容为通用方法论与引擎代码，不含任何特定项目的代码、凭据、私有路径或个人信息。

## License

MIT
