# e2e-suite — 自进化测试脚手架家族

前后端联动测试的**技能家族 + 测试门禁**，设计为可跨平台迁移的测试能力资产。
本仓库同时是一个**插件市场**——客户端添加市场后可直接安装（一个整包，全功能）。

**v1.3.0** 已正式合入[项目控制台与配置服务](docs/design/configuration.md)、L3–L5 任务验收与可验证资产闭环（[Phase 5](docs/design/phase-5.md)）、可选独立门禁分析模型以及多运行器证据与宿主兼容矩阵（[Phase 6](docs/design/phase-6.md)）。[产品需求](docs/design/product.md)与[实施路线](docs/design/roadmap.md)记录各阶段能力和后期可选扩展。

## 项目控制台（开发分支）

在支持的本地工作区打开插件面板，或在会话中说“打开当前项目的测试控制台”。多根工作区先选择目标项目。总览显示最近运行、可用等级和收工检查状态。设置页默认保存到本机当前项目。每个字段标出来源，保存后下一次调度生效。运行记录可按判定和会话筛选，点开查看当时的配置、测试尝试和失败证据。

例如，想把某个项目的前台预算调整到 5 秒，在「设置」中选择「本机当前项目」，填入 5 并保存。其他会话可读取这个默认值。临时验证时使用「只用一次」，或在宿主提供可靠会话标识时选择「仅本次会话」。保存后可撤销该层最近一次修改。

### 在改动前保护已有功能

在有干净 Git 提交的 Node 原生测试或 pytest 项目中，打开「总览 → 准备基线」，可填写要保护的行为，点击「运行并建立基线」。这一步会执行测试。已有改动时不会把当前结果倒推成旧版本状态。收工默认优先检查受影响范围，也可在「设置」中选择「完整入口」。

前台超时后可以在总览启动后台完整复验。运行详情保留测试范围、基线提交、缺失用例及复验来源。遇到误拦、漏测或假绿时，可在详情中提交复核。详见[保护基线与指标口径](docs/design/configuration.md#修改前保护与复核)。

### 自适应交付（Phase 4.4 开发分支）

默认保留标准模式。可在项目侧栏「设置 → 交付策略」启用[自适应交付](docs/design/phase-4-4.md)。改动前先在干净的 Git 提交准备基线。单个 Node 实现文件改动时，新增独立用例直接调用该实现，收工时自动执行完整检查。没有 Stop 的宿主可用 `project_run` 并传 `delivery: true`。复杂需求、授权修复和指定方法验收继续用完整任务。

### 按任务验收与修复

[4.8 自主测试质量](docs/design/phase-4-8.md)将测试计划接入首次验收。已有明确分段或项目预先提交的业务规则时，可自动补测。唯一纯函数也可在 `task_verify` 同次提供 matrix。受控预期纠错和动态测试保护见[操作约定](docs/design/tasks.md#phase-48-自主补测和预期纠错)。

[4.9 历史测试资产保护与业务故障检出](docs/design/phase-4-9.md)跟踪旧测试的输入和预期，改进整数关系抽样与连续开发中的首次验证。第五阶段暂缓。

[4.7 业务行为覆盖](docs/design/phase-4-7.md)支持把需求中的多个输入和预期合并为一份测试。整数分段默认检查边界和代表值，可按需遍历小范围的全部整数。通过后可用 `task_probe` 检查测试能否发现典型错误。失败后只新增了独立测试时，可随修复补丁一起完整复验。参见[运费示例](docs/design/tasks.md#phase-47-业务行为补测)。

[4.6 连续开发](docs/design/phase-4-6.md)支持两种修复方式。已在编辑器里完成修改时，用现有绑定调用一次 `task_verify`，各视图都可续接当前提交与会话的唯一未完成任务，使用 `requestId` 或 `reuseRunId` 时须指定任务和版本。由插件应用修复时，可用 `task_repair` 的 `edits` 一次提交 1 至 8 个不同的授权文件，整批共用一次预算和一次完整复验。遇到中断保留现场，按[任务恢复说明](docs/design/tasks.md)核对。

见[效率专项与兼容说明](docs/design/phase-4-3.md)。MCP 的项目总览、项目运行和任务工具默认返回摘要。依赖原有完整字段的客户端请传 `view: "full"`。同一工作区可复用绑定，已知目标和用例时直接 `task_start`，按需检索资产。验收后可直接读取 `task_verify` 的三项结论和运行编号。重复请求只返回旧收据时，请勿据此判定当前代码通过。

参见[连续 20 轮开发对照、故障注入与规模样本](docs/design/phase-4-2-p2.md)。冻结文件有变化时，`recovery.change` 提供文本差异和可静态识别的用例名变化。这些信息仅用于定位，仍需保留原测试并在独立文件补充用例。

新函数可在授权文件内用 `planned: true` 登记。修复前查看 `task_get` 的 `guidance.changedFiles`，有变化先复验。任务侧栏的「开发流畅度」显示近期操作的拒绝、重复和重试受理次数，验收结论仍以实际运行结果为准。

在修改代码前，先查看 [Phase 4.2 的补测建议与恢复规则](docs/design/phase-4-2.md)。`task_start` 和 `task_get` 返回的 guidance 列出冻结文件、完整方法 ID 和可补条件。出现 `truncated` 时请按需获取详情，未列出的原测试仍受保护。请在独立文件新增测试，遇到拒绝时查看 recovery，按当前任务状态继续。

在干净的 Git 工作副本中，可以对当前会话说「先检查可复用的计价方法，给购物车增加满三件优惠，保留原价测试，修复范围只限 price.mjs」。会话建立任务并记录验收条件。侧栏「任务」显示最近任务的保护清单、补测依据、修复次数和复验结果。打开页面不会执行测试。

默认请求 L3，可在满足条件时补测。任务内修复需要用户明确开启 L4 或更高等级、自主模式和「任务内修复」，并保留正数预算。使用方式和适用边界见[开发任务流程](docs/design/tasks.md)。

Phase 4.1 增加了补测输入预检、重复编码纠错和外部编辑计数。若参数本身是数组或对象，请传原生 JSON 值。已生成的测试若需要纠错，先读[保护规则与参数示例](docs/design/phase-4-1.md)。第五阶段暂缓。

## 安装（推荐：插件市场）

在 ZCode 客户端的 插件 → 市场 → 添加市场 中填入仓库地址：

```
wang110-book/e2e-suite
```

添加后安装 **e2e-suite** 一个插件即得全部功能（技能家族 + 测试门禁 hooks + MCP 工具）：

| 组成 | 内容 |
|---|---|
| skills/（22 个） | 总控 frontend-backend-e2e + 19 个契约化家族成员（含 test-namespace 命名空间、harness-scaffold 脚手架蓝图、gate-preflight / tdd-loop / test-case-design）+ gate-guide 门禁指南 + e2e-env-setup（detached，仅显式调用） |
| hooks/ | Stop 收工把关：改完代码自动跑测试栈，基线全自动、抖动隔离、回归拦截 |
| mcp/ | `test_gate_status` / `test_gate_run` / `test_gate_reset` + `family_skills`（家族发现与编排入口） |

## 仓库结构

```
marketplace.json           市场清单（github 源格式；.claude-plugin/ 下同步一份兼容）
CHANGELOG.md               版本历史（对外行为变化；发版时与 bump 同步维护）
e2e-suite/                 唯一插件（一体化）
  ├─ .zcode-plugin/plugin.json   插件清单（声明 skills + hooks + mcpServers）
  ├─ skills/<22 个技能>
  ├─ lib/gate-core.mjs     平台无关判定引擎
  ├─ lib/gate-cli.mjs      任意宿主 CLI 入口
  ├─ lib/family.mjs        家族成员发现与 before/after 拓扑编排
  ├─ hooks/                ZCode Stop/PostToolUse 薄壳
  └─ mcp/server.mjs        MCP stdio 薄壳
tests/unit/gate-core.test.mjs  门禁与编排的回归测试（node --test，零依赖）
.github/workflows/test.yml     CI：Node 20/22 × Ubuntu/Windows + 版本号一致性
tools/bump.mjs             统一五处版本号（发版必跑，否则客户端更新不到）
tools/sync.mjs             本机已安装插件/运行时 → 本仓库（维护者同步改动）
tools/install.mjs          本仓库 → 本机运行时（维护者热调，版本门控）
```

## 发版流程（重要）

ZCode 的插件更新是**版本号驱动**的：`marketplace.json` 里的 `version` 不变，即使仓库代码变了，客户端执行 `zcode plugins update` 也只会得到 `already up to date`，已安装缓存（`cache/<市场>/<插件>/<版本>/`）不会重新拉取。

所以**每次发版必须改版本号**，且五处要一致：

```bash
node tools/bump.mjs 1.3.0     # 统一 package.json / 两份 marketplace / plugin.json / server.mjs
# 在 CHANGELOG.md 顶部追加本次条目（新增/修复/变更三栏，只记对外行为）
npm test
git add -A && git commit -m "..." && git push
```

`bump.mjs --check` 会校验五处是否一致，已接入回归测试用例，漏改会被门禁拦下。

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
| `test_gate_run` | 立即完整跑一次判定（构建+测试+基线比对），不等 Stop 事件。**会更新基线/绿史/脏标记**（与 Stop hook 共用同一份状态），不是只读查询 | 想现在就要红绿灯结论（CI 式触发） |
| `test_gate_reset` | 清除修改前保护基线、观察基线、绿史、隔离区和脏标记，保留运行历史 | 仅在用户明确要求重置时 |
| `family_skills` | **家族测试入口**：扫描契约块发现全部在册成员，返回清单（phase/inputs/outputs）+ 按 `before`/`after` 拓扑排出的执行计划（env→design→exec→assert→report，custom 按约束插入；成环会显式报告 conflicts） | 想知道"这个项目装了哪些家族成员、联动该按什么顺序跑"；拿到计划后用宿主 Skill 工具逐个加载执行 |

拦截本身在 hooks（Stop 收工把关）——MCP 工具只能被模型主动调用，无强制力；两者配合：hook 管"别忘了跑"，MCP 管"随时可查可触发"。`family_skills` 只发现与排程，不加载技能——加载与计划确认是宿主/用户的职责（编排红线不变）。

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
```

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

## 隐私声明

本仓库内容为通用方法论与引擎代码，不含任何特定项目的代码、凭据、私有路径或个人信息。

## License

MIT
