# 贡献指南（Contributing）

感谢参与 `e2e-suite` 开源项目！

## 环境要求

- Node.js `>= 20.11`
- Python `>= 3.12` + `pytest`（仅运行 pytest 集成测试时需要）
- Git

## 核心工程原则

1. **零外部运行时依赖**：`e2e-suite/` 下运行代码只使用 Node.js 原生模块，避免引入第三方运行时依赖或原生编译包。
2. **门禁与测试安全**：不要静默弱化断言或跳过受保护测试；涉及受保护测试文件的改动需保留清晰理由并同步更新测试。
3. **跨平台兼容**：避免硬编码路径分隔符或仅在单平台成立的文件权限假设；Windows、macOS、Linux 三平台均应正常运行。

## 本地验证命令

```bash
# 版本号与更新清单一致性（修改 e2e-suite/ 下任何文件后需刷新清单）
node tools/update-manifest.mjs
node tools/bump.mjs --check
node tools/update-manifest.mjs --check

# 运行 Node 单元与集成测试
npm test

# 运行 pytest 真实运行器集成测试
npm run test:pytest

# 运行控制面板 Chromium E2E 测试（建议单独运行，勿与 npm test 并发）
npm run test:panel
```

## 提交 Pull Request

- 保持改动聚焦，说明问题背景、修改范围与本地实际运行过的验证命令。
- 若新增了 `e2e-suite/` 托管文件，请确保执行 `git add -N <file>` 与 `node tools/update-manifest.mjs`，保证 `update-manifest.json` 一致。
- 涉及安全敏感路径（更新签名、凭据存储、HTTP MCP、Hook 注入）时，请补充对应边界测试并参照 [SECURITY.md](SECURITY.md)。
- 禁止在仓库、测试夹具或日志中提交任何真实 API Key、私钥或个人私有路径。
