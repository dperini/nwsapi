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
