export function detectHost(env = process.env, opts = {}) {
  const surface = opts.surface || 'mcp-stdio'
  let host = 'mcp-stdio'
  if (typeof env.E2E_SUITE_HOST === 'string' && env.E2E_SUITE_HOST.trim()) host = env.E2E_SUITE_HOST.trim()
  else if (env.ZCODE_PROJECT_DIR) host = 'zcode-desktop'
  else if (env.CLAUDE_PROJECT_DIR) host = 'claude-code'
  else if (env.CODEX_CI || env.CODEX_SANDBOX) host = 'codex'
  else if (env.VSCODE_PID) host = 'vscode'
  else if (surface === 'cli') host = 'cli'
  else if (surface === 'hook') host = 'hook'

  const environment = env.CI
    ? 'ci'
    : (env.SSH_CONNECTION || env.REMOTE_CONTAINERS || env.CODESPACES)
      ? 'remote'
      : surface === 'cli'
        ? 'local-cli'
        : 'local-desktop'

  const sessionIsolation = Boolean(opts.session || env.E2E_SUITE_SESSION_ID)
  const surfaces = {
    mcpTools: surface === 'mcp-stdio',
    mcpAppsUi: host === 'zcode-desktop' && environment === 'local-desktop',
    stopHook: host === 'zcode-desktop' || surface === 'hook',
    sessionIsolation,
    rootsBinding: Boolean(opts.useRoots),
  }

  const degradations = []
  if (!sessionIsolation) {
    degradations.push('无可靠会话标识：禁用会话级设置覆盖，仅可使用项目默认或单次 once')
  }
  if (!surfaces.stopHook) {
    degradations.push('当前宿主不自动派发 Stop hook：请通过 project_run 或 gate-cli.mjs 手动触发检查')
  }
  if (!surfaces.mcpAppsUi) {
    degradations.push('当前宿主未验证内嵌 UI 侧栏：通过文本 MCP 工具或 gate-cli.mjs 执行等效操作')
  }

  return { host, environment, surface, surfaces, degradations }
}

export function hostCompatibilityMatrix() {
  return [
    {
      id: 'local-cli',
      client: 'gate-cli.mjs',
      environment: 'local-cli / windows & linux',
      status: 'verified',
      entry: 'node e2e-suite/lib/gate-cli.mjs <run|prepare|status|reset|doctor>',
      binding: 'explicit projectRoot or cwd',
      settingsReadback: 'doctor / run JSON',
      isolation: 'project-dir hash under E2E_SUITE_HOME',
      degradation: '无 Stop hook 与图形侧栏，按退出码 0/1/3 判定',
    },
    {
      id: 'mcp-stdio',
      client: 'server.mjs (MCP stdio)',
      environment: 'local Node >= 20.11',
      status: 'verified',
      entry: 'JSON-RPC 2.0 over stdio',
      binding: 'MCP roots or ZCODE_PROJECT_DIR / CLAUDE_PROJECT_DIR',
      settingsReadback: 'project_overview / settings_get',
      isolation: 'binding UUID + optional E2E_SUITE_SESSION_ID',
      degradation: '无 UI 的客户端通过文本工具完成等效读写',
    },
    {
      id: 'zcode-desktop',
      client: 'ZCode Desktop 4.2.0',
      environment: 'local-desktop / windows',
      status: 'verified',
      entry: '会话侧栏 ui.surfaces (project.html)',
      binding: 'workspace root binding',
      settingsReadback: 'project_overview / settings_get',
      isolation: 'per-project local store + session override',
      degradation: '输入框常驻按钮尚未确认第三方扩展点',
    },
    {
      id: 'github-actions-ci',
      client: 'GitHub Actions',
      environment: 'ci / ubuntu-latest & windows-latest (Node 20, 22)',
      status: 'verified',
      entry: '.github/workflows/test.yml',
      binding: 'checkout workspace',
      settingsReadback: 'strict CI JSON output',
      isolation: 'ephemeral runner',
      degradation: 'CI 固定严格判定，不吸收首红与抖动',
    },
    {
      id: 'vscode-copilot',
      client: 'VS Code Copilot',
      environment: 'desktop / unverified',
      status: 'unverified-external',
      entry: 'MCP Apps (pending real host test)',
      binding: 'unverified',
      settingsReadback: 'unverified',
      isolation: 'unverified',
      degradation: '未在实机验证前不宣称支持侧栏 UI',
    },
    {
      id: 'codex-app',
      client: 'Codex App / IDE',
      environment: 'desktop / unverified',
      status: 'unverified-external',
      entry: 'MCP tools (composer UI unverified)',
      binding: 'unverified',
      settingsReadback: 'unverified',
      isolation: 'unverified',
      degradation: '未在实机验证前不宣称支持内嵌 UI',
    },
    {
      id: 'remote-web-mobile',
      client: 'Remote / Web / Mobile',
      environment: 'remote / unverified',
      status: 'unverified-external',
      entry: 'text MCP tools only',
      binding: 'unverified',
      settingsReadback: 'unverified',
      isolation: 'unverified',
      degradation: '仅按文本工具降级，需独立实机验收',
    },
    {
      id: 'rhino-desktop-host',
      client: 'Rhino Desktop Plugin Runtime',
      environment: 'local-desktop / unverified',
      status: 'unverified-external',
      entry: 'dotnet test (.sln / .csproj)',
      binding: 'workspace root',
      settingsReadback: 'unverified',
      isolation: 'unverified',
      degradation: '已支持 .csproj/.sln 证据解析，Rhino 宿主实测待真实环境验证',
    },
  ]
}
