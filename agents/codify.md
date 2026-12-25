# Codify and intent routing (aliases: code-is-law, code-as-law)

Codify replaces prose-only conventions with deterministic, machine-verified repository scripts, wiring gates, and intent routing.

## Canonical commands

- `pnpm run check:codify` — Run unified codify governance gates (wiring, command registry parity, agent aliases, documentation links, script entrypoints, naming layout, workflow hygiene, ES5 helper checks, size budgets, and Rust/sync gates when present). Backwards-compatible aliases: `pnpm run check:code-as-law`, `pnpm run check:code-is-law`.
- `pnpm run fix:codify` — Apply safe mechanical codify fixes (regenerate the `AGENTS.md` command routing table from `.config/commands.json`, refresh generated agent aliases, and verify). Backwards-compatible aliases: `pnpm run fix:code-as-law`, `pnpm run fix:code-is-law`.
- `pnpm run codify:wiring:check` — Verify every script, hook, workflow, task, and sync-manifest path referenced across `package.json`, `.config/commands.json`, `.claude/settings.json`, `.codex/hooks.json`, `mise.toml`, `.github/workflows/*.yml`, and `rust/sync-manifest.json` exists on disk.
- `pnpm run do "<intent>"` — Deterministic IDF-weighted intent router backed by `.config/commands.json` (pass `--exec` to run the top match, `--json` for machine output, or `--limit <N>` to adjust result count). Also searchable via `pnpm run wiz lookup <intent> --json`.

## Generated artifacts and data conventions

- Name script-generated files `*.generated.<ext>` where practical so humans and agents never hand-edit them.
- Keep `.config/commands.json` synchronized with `package.json#scripts`, `mise.toml`, `DRY_RUN_ENTRIES`, and the generated command routing table in `AGENTS.md` (enforced by `pnpm run commands:check`).
- Author shared agent guidance once in `AGENTS.md`, `agents/`, and `.claude/skills/`; regenerate `CLAUDE.md` and `.agents/skills/` aliases via `pnpm run setup:agents` (enforced by `pnpm run agents:check`).
- On `prerelease/3-rs`, shared codify scripts, docs, and tests stay synchronized with `prerelease/3-ts` via `rust/sync-manifest.json` (`pnpm run sync:3-ts:check` and `pnpm run sync:3-ts -- --apply`).

<!-- gates:start -->

## Codify gates (generated from `scripts/codify/gates.mts`)

| Gate | Scope | Entrypoint | Mechanical Fix |
| --- | --- | --- | --- |
| `codify:wiring:check` | core | `scripts/codify/wiring/check.mts` | — |
| `commands:check` | core | `scripts/commands/check.mts` | `commands:update` |
| `codify:outputs:check` | core | `scripts/codify/outputs/check.mts` | `codify:catalog:update` |
| `codify:prose:check` | core | `scripts/codify/prose/check.mts` | — |
| `codify:timeless-docs:check` | core | `scripts/codify/timeless/check.mts` | `codify:timeless-docs:fix` |
| `codify:hooks:check` | core | `scripts/codify/hooks/check.mts` | `build:codify` |
| `codify:upstreams:check` | core | `scripts/codify/upstreams/check.mts` | — |
| `codify:state-machines:check` | core | `scripts/codify/state-machines/check.mts` | — |
| `agents:check` | core | `scripts/agents/check.mts` | `setup:agents` |
| `docs:links:check` | core | `scripts/docs/links/check.mts` | — |
| `docs:fleet-enforcers:check` | core | `scripts/docs/fleet-enforcers/check.mts` | — |
| `script-entrypoints:check` | core | `scripts/script-entrypoints/check.mts` | — |
| `scripts:tests:check` | core | `scripts/codify/script-tests/check.mts` | — |
| `naming:check` | core | `scripts/naming/check.mts` | — |
| `workflows:check` | core | `scripts/workflows/check.mts` | — |
| `es5-helpers:check` | core | `scripts/es5-helpers/check.mts` | — |
| `size:check` | core | `scripts/size/check.mts` | — |
| `rust:gitignore:check` | rust | `scripts/rust/gitignore/check.mts` | — |
| `rust:budget:check` | rust | `scripts/rust/budget/check.mts` | — |
| `rust:audit` | rust | `scripts/rust/audit/run.mts` | — |
| `rust:abi:check` | rust | `scripts/rust/abi/check.mts` | — |
| `sync:3-ts:check` | rust | `scripts/sync/3-ts/check.mts` | `sync:3-ts` |

<!-- gates:end -->
