# Agent instructions

- [Prose](docs/fleet/development/documentation.md) — Package naming, chart context paragraphs, and unit formatting.
- [Documentation](docs/repo/development/toolchain.md) — `docs/repo/` vs `docs/fleet/`, benchmark assets, and translations.
- [Developer workflow](docs/fleet/development/commands.md) — Guided tasks, managed sessions, and async CI monitoring.
- [Branches and worktrees](docs/fleet/development/worktrees.md) — Worktree placement, branch ownership, and cleanup.
- [Usability and shared agent guidance](docs/fleet/design/usability.md) — Skills, state machines, null-prototype rules, and aliases.
- [Style](docs/fleet/style/practices.md) — `.mts` types, test mirroring, complexity, and comment limits.
- [Module loading](docs/fleet/agents.md/code-style.md) — `.mts` automation and static imports over dynamic `import()`.
- [Benchmarking and iteration](docs/fleet/perf/practices.md) — Skip re-testing reverted states and move to the next hypothesis.
- [Codify and intent routing](agents/codify.md) — Deterministic governance gates (`check:codify`, `fix:codify`), wiring checks, and intent routing (`do`, aliases: `code-is-law`, `code-as-law`).

<!-- commands:start -->

## Command routing (generated from `.config/commands.json`)

| Command | Category | Purpose |
| --- | --- | --- |
| `pnpm run bench:compare` | bench | Archive a baseline git ref, build both, and compare benchmarks. |
| `pnpm run build` | build | Build all browser, legacy, adapter, external, and CLI bundles. |
| `pnpm run agents:check` | check | Verify generated agent aliases, skill references, and AGENTS.md links. |
| `pnpm run check` | check | Run all auto-discovered repository verification gates. |
| `pnpm run check:codify` | check | Run unified codify governance gates (wiring, commands, agents, docs links, entrypoints, naming, workflows, and budgets). |
| `pnpm run codify:wiring:check` | check | Verify every script, hook, workflow, and manifest path referenced in repo wiring exists on disk. |
| `pnpm run commands:check` | check | Validate .config/commands.json parity with package.json, mise.toml, DRY_RUN_ENTRIES, and AGENTS.md. |
| `pnpm run docs:links:check` | check | Verify relative Markdown links across AGENTS.md, README.md, docs/repo/, and skills. |
| `pnpm run es5-helpers:check` | check | Verify built browser bundles emit zero SWC ES5 runtime helpers. |
| `pnpm run format:check` | check | Check repository code formatting without modifying files. |
| `pnpm run get-green` | check | Run scoped repository verification (staged, changed, or all). |
| `pnpm run lint:check` | check | Run type-aware oxlint checks across repository source and scripts. |
| `pnpm run size:check` | check | Enforce raw, gzip, and brotli byte ceilings from .config/size-budget.json. |
| `pnpm run type:check` | check | Run TypeScript type-checking across source, scripts, and tests. |
| `pnpm run ci:prune` | ci | Preview or prune old completed GitHub Actions workflow runs. |
| `pnpm run ci:status` | ci | Inspect recent GitHub Actions workflow runs for the active branch. |
| `pnpm run do` | dev | Route a natural-language intent to canonical repository commands (--exec to run top match). |
| `pnpm run wiz` | dev | Agent and contributor router (lookup, doctor, verify, --list, --task, --sweep). |
| `pnpm run git:hygiene` | git | Inspect branch, dirty files, worktree count, and node_modules symlink hygiene. |
| `pnpm run worktree:create` | git | Create an isolated git worktree under os.tmpdir() for a branch. |
| `pnpm run worktree:ensure-deps` | git | Inspect, clean, or transiently link worktree node_modules with guaranteed cleanup. |
| `pnpm run fix:codify` | lint | Run safe, deterministic mechanical codify autofixers (AGENTS.md table and agent aliases). |
| `pnpm run release:qualify` | release | Run full pre-release qualification suite and emit a structured JSON receipt. |
| `pnpm run security` | security | Run zizmor, actionlint, AgentShield, and Skill Scanner audits. |
| `pnpm run test` | test | Run unit tests with standard lane budgets. |
| `pnpm run test:ci` | test | Plan and execute affected Node tests for the current change set. |
| `pnpm run test:integration` | test | Run integration tests with standard lane budgets. |
| `pnpm run update` | update | Run all subject update scripts (pass -- --check for read-only verification). |

Use `pnpm run do "<intent>"` or `pnpm run wiz lookup <intent> --json` to search all declared commands.

<!-- commands:end -->
