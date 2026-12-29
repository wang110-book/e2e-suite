# e2e-suite

<p><a href="README.md">简体中文</a> · <strong>English</strong></p>

A **regression quality gate** for AI coding assistants — runs scoped checks automatically when an edit turn finishes, stopping regressions, weakened assertions, and fake greens.

![e2e-suite Test Gate Overview](docs/assets/overview.en.png)

## Why `e2e-suite`?

- **Stop "fix A, break B"**: Automatically snapshots a protection baseline from clean `HEAD`. When the AI finishes an edit turn, the Stop hook runs checks and blocks new regressions while separating pre-existing failures.
- **Block fake greens & weakened assertions**: Zero-test runs, missing test summaries, weakened assertions, or deleted protection tests are caught and blocked directly.
- **Fast on edits, strict before delivery**: Runs only affected tests during regular edits; evaluates 6 safety checks before commit/delivery and escalates to full suite when triggered.
- **100% read-only on your repository**: The gate inspects, classifies, and reports only — it never modifies your source code and never overwrites or weakens your test files.

## Choosing a Gate Mode

| Mode | In one sentence | Best for |
| --- | --- | --- |
| **Smart (`smart`, default)** | Affected tests during edits; 6 safety checks before commit/delivery, escalating to full suite when needed | Most day-to-day development |
| **Standard (`standard`)** | Affected tests during edits; always runs the full suite before commit/delivery | Small-to-medium projects wanting predictable full runs |
| **Strict (`strict`)** | Full suite every run, hard-blocking fake greens and removed public exports | Release branches & critical infrastructure |

## Quick Install

Current release track: **`v1.5.0`** (supports Node built-in test runner, pytest, Jest, and Vitest, with an embedded Test Gate Console).

- **ZCode**: Open **Plugins → Marketplace → Add Marketplace**, enter `wang110-book/e2e-suite`, and install `e2e-suite`.
- **Antigravity**: Install the `e2e-suite/` subfolder from this repository (includes native hooks and the MCP Apps console panel).
- **Codex**: Point to `e2e-suite/.codex-plugin/plugin.json` or configure local stdio `server.mjs` in `~/.codex/config.toml` (`E2E_SUITE_HOST=codex`). See [docs/chatgpt.md](docs/chatgpt.md).
- **ChatGPT Apps**: Run `npm run mcp:chatgpt -- --root <project-dir> --token <secret>` and expose `/mcp` over HTTPS (`text/html+skybridge`). See [docs/chatgpt.md](docs/chatgpt.md).

> Technical references: [Configuration & 3 Modes](docs/design/configuration.md) · [Test Boundaries & Evidence](docs/design/phase-8.md) · [Phase 7 Workspace](docs/design/phase-7.md)

---

## Scope & Task Verdicts

The plugin helps detect bugs, logic regressions, and potential requirement drift. Ordinary development can run tests directly without creating a task; when you already have uncommitted edits, call `task_start(readOnly: true)` to verify without modifying your workspace.

| Verdict | Next step |
| --- | --- |
| `verified` | Targeted checks and full test suite passed (`assessment.basis=tests` proves tests passed, not independent spec confirmation). |
| `completed-with-history` | Current checks passed, while pre-existing failures remain in the full suite. Report historical failures without chasing unrelated code. |
| `pending / historical-dependency` | Current work may depend on a still-failing feature. Review the listed `dependencies`, add boundary cases at the new call site, and re-verify. |
| `pending / boundary-review` | Edits to an existing method touch uncovered boundaries. Confirm intent or add independent boundary tests before re-verifying. |
| `assertion-review` | Existing assertions or input ranges changed. Restore or explicitly review protected test assets. |

## Protecting Existing Behavior

Once installed in a Git repo using Node test runner, pytest, Jest, or Vitest, **`autoBaseline` is enabled by default**: when you edit code or open the console without an existing baseline, a protection baseline is created in the background from a clean `HEAD` snapshot — half-finished workspace edits never pollute the baseline and your flow is never interrupted.

You can also open the **Test Gate Console** (`project_overview`) to view:
- **Overview**: run affected/delivery/full checks, inspect the last 25 run durations, view baseline details & history.
- **Run History**: paginated (20/page) with verdict, review status, session, date, and module filters.
- **Assets & Skills**: search protected test assets and inspect the skill library (`3` resident + `19` on-demand).
- **Settings**: scoped cleanly to **project** or **global** defaults (`gateMode`, `foregroundBudgetMs`, `autoBaseline`, `namespaceWarnings`), plus an optional redacted analysis model (off by default).

## MCP Tools

| Tool | Purpose |
| --- | --- |
| `project_overview` / `settings_get` | Inspect bound projects, configuration sources, and active policy/version |
| `settings_update` / `settings_revert` | Save `project` or `global` fields or undo the last change |
| `project_run` | Trigger a test run (`feedbackOnly` or `delivery`) |
| `task_assets` / `task_start` / `task_verify` / `task_get` | Plan and run read-only task verification with failure attribution |
| `baseline_prepare` | Run full tests and record pre-change baseline evidence |
| `project_resume` | Resume strict background verification after a foreground timeout |
| `run_review` / `runs_list` / `run_detail` | Query history and attach human review verdicts |
| `test_gate_status` / `test_gate_run` | Read detected runner/dirty files/baseline/quarantine or trigger an immediate check |
| `test_gate_reset` | Archive and reset baselines/quarantine (accepts optional `reason` to close drift alerts) |
| `family_skills` | Discover contracted suite skills and return a topologically sorted execution plan |

### Gate Decisions

| Decision | Meaning | Hook behavior |
| --- | --- | --- |
| `pass` | Green, or failures are strictly within the known baseline/quarantine | Allows turn to finish |
| `block` | New failure, regression, or build failure | Exits with code `2` to return control to the agent |
| `unevaluated` | Gate could not evaluate (missing runner, timeout, truncated/unparseable output) | Allows turn with explicit warning (never disguised as green) |

## Non-ZCode / CI Usage

`e2e-suite/lib/gate-core.mjs` is a standalone, zero-dependency Node engine:

```bash
node e2e-suite/lib/gate-cli.mjs run /path/to/your-project --ci    # 0=pass, 1=block, 3=unevaluated (JSON stdout)
```

In `--ci` mode (or `CI=true`), the full project test entry runs without accepting first-red baselines or recording flake quarantines.

## Self-Test

```bash
npm test            # Node unit & MCP integration tests
npm run test:pytest # Real pytest integration tests (requires pytest)
npm run test:panel  # Chromium + real MCP panel tests (requires Playwright)
```

## Security & Privacy

- **Local-first & zero runtime dependencies**: Baselines, run history, and settings stay locally under `~/.e2e-suite/` (or `E2E_SUITE_HOME`).
- **OS-protected credentials**: Optional analysis-model API keys use Windows DPAPI, macOS Keychain, or Linux `secret-tool` (falling back to `0600` file permissions), or zero-disk `env` variables.
- **SHA-256 verified GitHub updates & rollback**: Panel self-updates pull exclusively from official GitHub release tags and `update-manifest.json`, enforcing per-file SHA-256 checksums, path-traversal guards, `planHash` staleness checks, atomic writes, and automatic rollback.
- **Redaction & CSP isolation**: Diagnostics and evidence are redacted before persistence; `project.html` enforces strict `Content-Security-Policy`; non-loopback HTTP MCP mode requires `--token` and rate-limits `/mcp`.
- See [SECURITY.md](SECURITY.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
