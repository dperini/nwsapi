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
| `pnpm run bench:atlas` | bench | Render two-engine warm benchmark results into standalone SVG charts and a searchable HTML atlas. |
| `pnpm run bench:compare` | bench | Archive a baseline git ref, build both, and compare benchmarks. |
| `pnpm run bench:rust` | bench | Run the Rust selector benchmark suite (Divan or JSON corpus benchmark). |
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
| `pnpm run ci:triage` | ci | Inspect recent failed GitHub Actions workflow runs and classify failing jobs. |
| `pnpm run codify:scaffold` | codify | Scaffold a new canonical .mts script, unit test, package.json entry, and commands.json metadata. |
| `pnpm run codify:ship` | codify | Run dual-branch codify pre-push readiness checks across 3-ts and 3-rs (previews by default). |
| `pnpm run play` | codify | List, preview, or execute declarative multi-step playbooks from .config/playbooks.json. |
| `pnpm run do` | dev | Route a natural-language intent to canonical repository commands (--exec to run top match). |
| `pnpm run doctor` | dev | Run read-only checkout diagnostics covering tools, deps, hooks, skills, Rust readiness, and worktree hygiene. |
| `pnpm run wiz` | dev | Agent and contributor router (lookup, doctor, verify, --list, --task, --sweep). |
| `pnpm run report:serve` | docs | Serve interactive benchmark and docs reports locally via pinned portless or Node HTTP. |
| `pnpm run git:hygiene` | git | Inspect branch, dirty files, worktree count, and node_modules symlink hygiene. |
| `pnpm run git:issue` | git | List, view, comment, label, close, or reopen GitHub issues via gh with dry-run previews. |
| `pnpm run git:pr` | git | Preview, create-or-update, edit, view (comments/reviews/mergeable), or watch checks on a GitHub pull request. |
| `pnpm run git:push:3-rs` | git | Gated single-root squash-push helper for prerelease/3-rs (previews by default). |
| `pnpm run git:ship` | git | Run preflight hygiene, build, check:codify, optional squash/drift check, and safely push the current branch (previews by default). |
| `pnpm run git:sync` | git | Safely fetch origin and fast-forward the current branch (previews by default). |
| `pnpm run worktree:create` | git | Create an isolated git worktree under os.tmpdir() for a branch. |
| `pnpm run worktree:ensure-deps` | git | Inspect, clean, or transiently link worktree node_modules with guaranteed cleanup. |
| `pnpm run fix:codify` | lint | Run safe, deterministic mechanical codify autofixers (AGENTS.md table and agent aliases). |
| `pnpm run format` | lint | Format repository TypeScript, JSON, and Markdown files with oxfmt. |
| `pnpm run release:diagnose` | release | Read-only release recovery probe inspecting GitHub runs, releases, and npm registry state. |
| `pnpm run release:qualify` | release | Run full pre-release qualification suite and emit a structured JSON receipt. |
| `pnpm run rust:abi:check` | rust | Verify #[napi] and #[wasm_bindgen] Rust exports match TypeScript adapter types. |
| `pnpm run rust:audit` | rust | Audit locked Rust crates against rust/deny.toml licenses, crates.io sources, and advisories. |
| `pnpm run rust:bloat` | rust | Analyze Rust and WASM binary size breakdown using twiggy, cargo-bloat, or WASM section inspection. |
| `pnpm run rust:budget:check` | rust | Enforce zero Cranelift/banned crates (including wasm32), rust/crates.json parity, freshness, and raw/brotli byte ceilings. |
| `pnpm run rust:build` | rust | Deterministically build dist/nwsapi.node, browser WASM pkg/, and streaming WASM pkg-stream/ using rust/budgets.json. |
| `pnpm run rust:check` | rust | Run Rust rustfmt, multi-target Clippy matrix (including wasm32 and jit), workspace tests, and JIT tests. |
| `pnpm run rust:cover` | rust | Measure Rust workspace code coverage with LLVM source-based instrumentation and enforce the 99% gate. |
| `pnpm run rust:gitignore:check` | rust | Verify no Rust source, test, bench, fixture, or manifest file under rust/ is silently ignored by .gitignore. |
| `pnpm run security` | security | Run zizmor, actionlint, AgentShield, and Skill Scanner audits. |
| `pnpm run setup:rust` | setup | Install and verify pinned Rust toolchain, mbx, blaze, cargo-fixit, wasm-bindgen-cli, wasm-opt, and locked crates. |
| `pnpm run sync:3-ts` | sync | Sync shared codify files declared in rust/sync-manifest.json from prerelease/3-ts. |
| `pnpm run sync:3-ts:check` | sync | Verify shared codify files declared in rust/sync-manifest.json match prerelease/3-ts byte-for-byte. |
| `pnpm run test` | test | Run unit tests with standard lane budgets. |
| `pnpm run test:browser` | test | Run browser e2e and Playwright state-pseudo tests cross-platform. |
| `pnpm run test:ci` | test | Plan and execute affected Node tests for the current change set. |
| `pnpm run test:integration` | test | Run integration tests with standard lane budgets. |
| `pnpm run test:native` | test | Build/verify fresh Rust/WASM/Node artifacts and run all native integration tests fail-closed (0 skipped). |
| `pnpm run test:wpt` | test | Prepare browser prerequisites, build bundles, and run upstream WPT selector tests. |
| `pnpm run dependency:update` | update | Check for and apply pinned npm dependency updates across package.json. |
| `pnpm run update` | update | Run all subject update scripts (pass -- --check for read-only verification). |
| `pnpm run worktree:sweep` | worktree | Preview or remove clean, merged helper-owned git worktrees under os.tmpdir(). |

Use `pnpm run do "<intent>"` or `pnpm run wiz lookup <intent> --json` to search all declared commands.

<!-- commands:end -->

<!-- playbooks:start -->

## Playbooks (generated from `.config/playbooks.json`)

| Playbook | Purpose | Steps |
| --- | --- | --- |
| `pnpm run play codify-audit` | Run all Code-as-Law governance checks and emit compliance scorecard. | `check:codify --scorecard` |
| `pnpm run play perf-compare` | Build distribution bundle and preview unified JS/Rust benchmark comparison plan. | `build` -> `bench:compare --suite rust --dry-run` |
| `pnpm run play pr-ready` | Build artifacts, run repository checks, codify gates, and unit tests before opening a PR. | `build` -> `check` -> `check:codify` -> `test:unit` |
| `pnpm run play release-check` | Verify build, size budgets, ES5 helpers, security audit, and release qualification. | `build` -> `es5-helpers:check` -> `size:check` -> `security` -> `release:qualify --dry-run` |
| `pnpm run play rust-verify` | Build deterministic Rust/WASM/Node artifacts, enforce budgets, audit deps/ABI, run Clippy/tests, and execute fail-closed native tests. | `rust:build` -> `rust:budget:check` -> `rust:audit --offline` -> `rust:abi:check` -> `rust:check` -> `test:native` |
| `pnpm run play worktree-bootstrap` | Inspect checkout readiness, git hygiene, and worktree dependency health. | `doctor` -> `worktree:ensure-deps --check` -> `git:hygiene` |

<!-- playbooks:end -->
