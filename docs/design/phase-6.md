# Phase 6 · 多运行器执行证据与多宿主兼容声明矩阵

从 [Phase 5](phase-5.md) 提交 `4fa327e` 开始。保持版本号 `1.2.5` 和草稿状态，不合并 `main`。

## 1. 多运行器执行证据与保护矩阵

| 运行器 | 失败解析 | 通过用例解析 | 执行证据与总数/跳过 | 未发现测试文件检测 | 修改前基线 (`baseline_prepare`) | L5 重放验证 |
| --- | --- | --- | --- | --- | --- | --- |
| `node-test` | ✅ | ✅ | ✅（进程级探针） | ✅ | ✅ | ✅ |
| `pytest` | ✅ | ✅ | ✅（`-vv` 用例输出） | ✅ | ✅ | ✅ |
| `vitest` | ✅ | ✅（跳过文件汇总行） | ✅（`Tests  ... (N)`） | ✅ | ✅（含 `.test.ts`/`.tsx` 断言链） | ✅ |
| `jest` | ✅ | ✅ | ✅（`Tests: ... total`） | ✅ | ✅（含 `.test.ts`/`.tsx` 断言链） | ✅ |
| `gotest` | ✅ | ✅（`--- PASS:`） | ✅（`-v` 用例 / 包汇总） | —（按包执行） | 暂未开放 | 暂未开放 |
| `dotnet` | ✅（支持 `.sln` 及独立 `.csproj`） | ✅（`Passed`） | ✅（中英文汇总行） | — | 暂未开放 | 暂未开放 |

注：`dotnet` 现已识别无 `.sln` 的独立测试 `.csproj`（含 `Microsoft.NET.Test.Sdk` / `xunit` / `nunit` / `MSTest`），方便 C# / Rhino 插件测试项目接入；实际 Rhino 宿主运行时仍标注为未验证外部环境。

## 2. 客户端 / 宿主兼容与降级矩阵（`e2e-suite/lib/host-compat.mjs`）

遵循“某一环境通过不代表整条产品线都支持”原则，严格区分已验证环境与未验证外部环境：

| 宿主 / 环境 | 状态 | 入口 | 隔离与降级说明 |
| --- | --- | --- | --- |
| `gate-cli.mjs`（local-cli） | `verified` | `node e2e-suite/lib/gate-cli.mjs <run\|prepare\|status\|reset\|doctor>` | 无 Stop hook 与图形侧栏，按退出码 `0/1/3` 判定 |
| `server.mjs`（MCP stdio） | `verified` | JSON-RPC 2.0 over stdio | 支持异步 `gate_model`，无 UI 客户端走文本工具 |
| ZCode Desktop 4.2.0（Windows） | `verified` | 会话侧栏 `ui.surfaces`（`project.html`） | 输入框常驻按钮尚未确认第三方扩展点 |
| GitHub Actions CI | `verified` | `ubuntu-latest` / `windows-latest`（Node 20, 22） | 固定严格判定，不吸收首红与抖动 |
| VS Code Copilot | `unverified-external` | 待实机验收 | 未验证前不宣称支持侧栏 UI |
| Codex App / IDE | `unverified-external` | 待实机验收 | 未验证前不宣称支持内嵌 UI |
| Remote / Web / Mobile | `unverified-external` | 仅文本 MCP 工具 | 需独立实机验收 |
| Rhino Desktop Plugin Runtime | `unverified-external` | `dotnet test`（`.sln` / `.csproj`） | 已支持证据解析，待真实 Rhino 宿主验证 |

## 3. CLI 自检与 MCP / UI 透出

- 新增只读命令 `node e2e-suite/lib/gate-cli.mjs doctor [projectRoot]`，输出宿主检测、运行器、能力上限、配置来源、L5 摘要、脱敏后的 `gateModel` 状态与完整兼容矩阵。
- `project_overview`（`view: 'full'`）附带 `host` 检测与降级清单，`project.html` 顶部展示宿主与当前降级说明，不新增 MCP 工具数量（保持 22 个工具、`< 13.5 KiB`）。
