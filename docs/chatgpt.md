# 适配 ChatGPT 与 OpenAI Codex 指南

`e2e-suite` 支持以两种形态接入 OpenAI 生态：

1. **ChatGPT 网页版 / 桌面端（Apps / Developer Mode 连接器 + Skybridge 交互控制台）**：通过本地启动的零依赖 Streamable HTTP MCP 服务（`/mcp`）与 HTTPS 隧道连接，自动输出 `text/html+skybridge` 与 `openai/*` 元数据，`project.html` 自动切换至 `window.openai` 桥接。
2. **OpenAI Codex（Codex CLI / Codex App / IDE）**：通过 `e2e-suite/.codex-plugin/plugin.json` 或本地 stdio MCP 服务直接运行测试与读取技能，无需隧道。

> **兼容状态说明**：Streamable HTTP 服务、鉴权、白名单隔离与 `window.openai` 交互桥已在本地通过真实 HTTP 测试及 Playwright 模拟宿主验证；在真实 ChatGPT / Codex 云端账号环境完成端到端实测前，兼容矩阵中仍诚实标记为 `unverified-external`。

---

## 一、ChatGPT 网页版 / 桌面端（Apps 连接器）

### 1. 前置条件
- Node.js `>= 20.11`
- ChatGPT 账号已开启 Apps / Developer Mode（支持自定义远程 MCP 连接器）
- 一个 HTTPS 隧道工具（如 `cloudflared` 或 `ngrok`），用于把本机 `127.0.0.1` 端口安全暴露给 ChatGPT

### 2. 启动 Streamable HTTP MCP 服务

在仓库根目录执行（建议务必设置强口令 `--token`，并用 `--root` 显式授权项目目录，可重复传入多个）：

```powershell
npm run mcp:chatgpt -- --root "C:\path\to\your-project" --port 8787 --token "replace-with-strong-secret"
```

也可以通过环境变量配置：

| 环境变量 | 说明 |
| --- | --- |
| `E2E_SUITE_PROJECT_DIRS` | 授权工作区目录列表（Windows 用 `;`、macOS/Linux 用 `:` 分隔） |
| `E2E_SUITE_HTTP_HOST` | 监听地址（默认 `127.0.0.1`） |
| `E2E_SUITE_HTTP_PORT` | 监听端口（默认 `8787`） |
| `E2E_SUITE_HTTP_TOKEN` | Bearer 鉴权口令（强烈建议公网隧道开启） |
| `E2E_SUITE_ALLOWED_ORIGINS` | 逗号分隔的允许 Origin 列表 |

加 `--plain-mcp` 可关闭 ChatGPT Skybridge 扩展元数据，仅返回标准 MCP Apps MIME（`text/html;profile=mcp-app`）。

### 3. 建立 HTTPS 隧道

```powershell
cloudflared tunnel --url http://127.0.0.1:8787
```

将得到的 HTTPS 地址拼接 `/mcp`，例如：`https://xxx.trycloudflare.com/mcp`。

### 4. 在 ChatGPT 中添加连接器

1. 打开 ChatGPT **Settings → Apps & Connectors**（或 Developer Mode 下的 **Create App / Connector**）。
2. MCP Server URL 填入 `<https-url>/mcp`。
3. 鉴权方式选择 **Bearer Token**，填入启动时的 `--token`。
4. 保存并刷新工具列表。调用 `project_overview` 时将加载「测试门禁」交互控制台。

### 5. 安全边界

- 默认仅绑定 `127.0.0.1`，不直接暴露到局域网。
- `--root` 白名单严格隔离：`project_root` 越界访问会被拒绝，且 `findRoot` 不会向上越过白名单。
- 远程 HTTP 模式强制禁用 `project_pick_folder` 与 `project_recent`，避免远程调用触发本机弹窗或读取项目历史。
- Bearer Token 使用 SHA-256 + `crypto.timingSafeEqual` 校验；默认仅放行 `chatgpt.com`、`chat.openai.com`、`*.oaiusercontent.com`、`*.oaistatic.com` 与本地回环 Origin。
- Skybridge Widget 的 CSP `connect_domains` 与 `resource_domains` 均为空数组，控制台零外连资源。

---

## 二、OpenAI Codex（Codex CLI / Codex App 本地直连）

本仓库已在根目录与 `e2e-suite/.codex-plugin/` 提供符合真实 Codex 规范的本地市场清单、插件清单与 MCP 配置：

- `.agents/plugins/marketplace.json`（Codex 本地/Git 市场清单，指向 `./e2e-suite`）
- `e2e-suite/.codex-plugin/plugin.json`（相对路径均基于 `e2e-suite/` 插件根目录）
- `e2e-suite/.codex-plugin/mcp.json`（声明 `./mcp/server.mjs` 本地 stdio 服务，`E2E_SUITE_HOST=codex`）

### 一键安装到本机宿主（ZCode + Antigravity + Codex）

```powershell
node tools/install.mjs --all --force
```

或仅安装/更新 Codex 插件：

```powershell
codex plugin marketplace add .
codex plugin add e2e-suite@e2e-suite
```

安装后可用 `codex plugin marketplace list` 与 `codex plugin list` 核对注册状态。

若希望手动在 `~/.codex/config.toml` 中挂载本地 stdio MCP 服务，可添加：

```toml
[mcp_servers.e2e-suite]
command = "node"
args = ["C:/Users/40425/Desktop/Rhino插件开发/e2e-suite/e2e-suite/mcp/server.mjs"]

[mcp_servers.e2e-suite.env]
E2E_SUITE_HOST = "codex"
```

在 Codex 中直接使用 `project_overview`、`project_run`、`task_*` 与 `family_skills` 即可执行完整本地测试与技能按需加载。
