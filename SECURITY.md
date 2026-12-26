# 安全政策（Security Policy）

## 支持的版本

| 版本 | 安全维护状态 |
| --- | --- |
| `1.4.x` | 积极支持 |
| `< 1.4.0` | 不再支持，请升级到最新版本 |

## 报告安全漏洞

请**不要**在公开 Issue 中直接贴出可利用的漏洞细节、私钥或凭据。

- 推荐通过 GitHub 仓库的 **Security Advisories（Private vulnerability reporting）** 提交私有报告。
- 请附上：受影响版本、宿主环境（Antigravity / ZCode / Codex / ChatGPT Apps）、复现步骤、潜在影响与建议修复思路。
- 维护者会在收到报告后尽快确认并评估修复排期。

## 安全架构与边界

- **零外部运行时依赖**：核心插件与更新/签名/凭据模块仅依赖 Node.js 20+ 原生 API。
- **本机优先**：测试记录、基线与配置默认仅保存于用户本机 `~/.e2e-suite/`（或 `E2E_SUITE_HOME`）。
- **系统级凭据保护**：分析模型 API Key 在 Windows 使用 DPAPI（`CurrentUser`）、macOS 使用 Keychain、Linux 桌面使用 `secret-tool`（无桌面环境自动降级为 `0600` 文件）；推荐使用 `env` 环境变量模式实现零落盘。
- **更新清单签名**：官方自更新通道支持 Ed25519 清单签名（双公钥槽位 `primary` / `backup`），自定义 Fork 与开发版通道不强制阻断；使用 `node tools/sign-manifest.mjs` 管理密钥与签发。
- **诊断脱敏与内容安全**：测试输出、模型请求与复核证据在落盘与外发前经过脱敏与预算截断；`project.html` 内置严格 CSP meta；Streamable HTTP MCP 服务在非本机地址监听时强制要求 `--token` 并启用 `/mcp` 速率限制。
- **Hook 注入隔离**：Antigravity Stop Hook 的系统续跑消息绝不拼接不可信文件名、用例名或测试输出。
