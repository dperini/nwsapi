# [NWSAPI (Rust)](http://dperini.github.io/nwsapi/)

<a href="https://badge.socket.dev/npm/package/nwsapi"><img src="https://badge.socket.dev/npm/package/nwsapi" alt="Socket Badge" height="20"></a>
<picture><img src="https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/coverage.generated.svg?v=d3f1fd881dda" height="20" alt="Coverage" /></picture>

Pure-Rust CSS Selectors Level 4 engine and Structure-of-Arrays DOM (`prerelease/3-rs`), with optional Cranelift JIT compilation and Node-API / WebAssembly bridges.

`nwsapi` builds on [`nwmatcher`](https://github.com/dperini/nwmatcher) with [Selectors Level 4](https://drafts.csswg.org/selectors-4/) features such as `:is()`, `:where()`, and `:has()`, plus state selectors such as `:open` and `:modal`.
The Rust DOM and selector core in [`rust/dom/`](rust/dom/README.md) is adapted from [`miaskiewicz/turbo-dom`](https://github.com/miaskiewicz/turbo-dom) (upstream `76e67f55`, [MIT license](rust/dom/LICENSE)).
For the pure TypeScript/JavaScript v3 branch, see [`prerelease/3-ts`](https://github.com/dperini/nwsapi/tree/prerelease/3-ts).

See the [Rust DOM and selector API](rust/dom/README.md) and [measured selector compatibility](docs/repo/selector/compatibility.md).

## Performance

[![nwsapi (Rust) vs turbo-dom 0.8.7: all-results evaluation, first-match queries, and retained Rust heap](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/rust-perf-hero.generated.svg?v=67b76ae0e740)](docs/repo/perf/benchmarks.md)

<details>
<summary>How the benchmarks work</summary>

- **Speed:** `query_selector_all()` and `query_selector()` against upstream `turbo-dom` `0.8.7` in the same `--release` binary, with per-tree result caches invalidated outside timers.
- **Memory:** exact live Rust heap via counting `GlobalAlloc` across 40 trees and 100 distinct queries.
- **Data:** [cases, methodology, and recorded samples](docs/repo/perf/benchmarks.md).

</details>

[Performance](docs/repo/perf/benchmarks.md) · [Chart SVG](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/rust-perf-hero.generated.svg?v=67b76ae0e740) · [Memory](docs/repo/perf/benchmarks.md#memory-footprint) · [File size](docs/repo/perf/benchmarks.md#file-size) · [Compliance](docs/repo/selector/compatibility.md#comparison-results) · [Inside the compiler](docs/repo/perf/design.md)

## Drop-in for `turbo-dom`

`nwsapi` re-exports the `turbo-dom` public surface (`Dom`, `Tree`, `Handle`, `Event`, `ParseOptions`, `DocumentExt`, `NodeRef`). Swap it into an existing `turbo-dom` project via Cargo package renaming with no code changes:

```toml
[dependencies]
turbo-dom = { package = "nwsapi", git = "https://github.com/dperini/nwsapi", branch = "prerelease/3-rs" }
```

Or use `nwsapi` directly:

```rust
use nwsapi::Tree;

let tree = Tree::parse(r#"<main><button class="primary">Save</button></main>"#);
let buttons = tree.query_selector_all("main > button.primary");
```

See [`rust/dom/README.md`](rust/dom/README.md) for the full Rust DOM and selector API.

## Rust workspace

The `rust/` workspace pins Rust `1.100.1` in [rust-toolchain.toml](rust-toolchain.toml) and ships four crates:

| Crate                       | Path                                 | Purpose                                                                                                                              |
| --------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| <code>nwsapi&#8209;has</code>  | [`rust/`](rust/Cargo.toml)           | Selector parser, evaluator, and optional Cranelift JIT backend                                                                       |
| `nwsapi`                    | [`rust/dom/`](rust/dom/Cargo.toml)   | Pure-Rust Structure-of-Arrays DOM & selector engine adapted from [`miaskiewicz/turbo-dom`](https://github.com/miaskiewicz/turbo-dom) |
| <code>nwsapi&#8209;node</code> | [`rust/node/`](rust/node/Cargo.toml) | Optional Node-API (`napi-rs`) bridge                                                                                                 |
| <code>nwsapi&#8209;wasm</code> | [`rust/wasm/`](rust/wasm/Cargo.toml) | Optional `wasm-bindgen` WebAssembly bridge (`wasm32-unknown-unknown`)                                                                |

Provision Rust `1.100.1`, Mr. Boxington (`mbx`), Blaze, `cargo-fixit`, `wasm-bindgen-cli`, and locked crates, then run Rust formatting, clippy, and tests:

```sh
pnpm run setup:rust
pnpm run rust:check
```

<!-- <onboarding> -->

## Contribute

From the checkout root, install and prepare the checkout:

<!-- onboarding:pnpm-install:start -->

```sh
pnpm i
pnpm run wiz
```

<!-- onboarding:pnpm-install:end -->

This installs dependencies, prepares pinned tools, builds the package, and opens the setup wizard.

[Make your first change](docs/repo/development/first-change.md) · [Toolchain and setup help](docs/repo/development/toolchain.md)

<details>
<summary>Use npm or repair setup</summary>

<blockquote>

Setup provisions the pinned tools. With npm, use:

<!-- onboarding:npm-install:start -->

```sh
npm i
```

<!-- onboarding:npm-install:end -->

Repair setup with pnpm:

<!-- onboarding:bootstrap:start -->

```sh
pnpm go
```

<!-- onboarding:bootstrap:end -->

With npm, run `npm run go`. If a package-manager command cannot start, run Node directly from the checkout root:

```sh
node scripts/setup/bootstrap.mts
```

[Missing tools? Start here](docs/repo/development/toolchain.md).

</blockquote>

</details>

<details>
<summary>For agents</summary>

<blockquote>

List tasks:

<!-- onboarding:task-discovery:start -->

```sh
pnpm --silent run wiz --list --json
```

<!-- onboarding:task-discovery:end -->

Check setup:

<!-- onboarding:readiness:start -->

```sh
pnpm --silent run wiz --task setup:check --json
```

<!-- onboarding:readiness:end -->

[Agent task contract](docs/repo/development/toolchain.md#agent-harnesses).

</blockquote>

</details>

<!-- </onboarding> -->

[Testing](docs/repo/testing/upstream.md) · [Build and packaging](docs/repo/build/design.md) · [Contributor tools](docs/repo/development/contributor-tools.md)

## Sponsor

[GitHub Sponsors](https://github.com/sponsors/dperini) · [Open Collective](https://opencollective.com/nwsapi) · [Patreon](https://www.patreon.com/dperini)
