# Selector benchmarks and footprint

New to benchmark reports? Read the [performance work guide](guide.md) first.
It explains how to read ratios and why each chart names its host and workload.

The Rust `nwsapi` crate (`prerelease/3-rs`) and upstream [`turbo-dom`](https://github.com/miaskiewicz/turbo-dom) `0.8.7` run head-to-head as pure-Rust libraries in the same `--release` binary over identical `html5ever` Structure-of-Arrays DOM trees.
**Every chart on this page compares `nwsapi` (Rust) directly against upstream `turbo-dom` `0.8.7`, without `jsdom` or browser JS boundaries.**
Per-tree result caches are invalidated outside timed regions so both engines actually evaluate every selector against the DOM.
The saved reports identify the Rust toolchain, CPU, crate versions, and raw samples.

## Latest results

The saved full comparison ran on November 30, 2026, using an Apple M1 Max and Rust `1.100.1` (`--release`, `opt-level = 3`, `lto = "thin"`). It measured `nwsapi` (Rust) `3.0.0-prerelease` against upstream `turbo-dom` `0.8.7`.

| Measure                                    | Result                           | How to read it                                                                        |
| ------------------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------- |
| All-results selector evaluation (80 cases) | 530.34× faster geometric mean    | 80/80 faster, 76/80 >= 10×, up to 3,339× faster on `.example pre code`.               |
| First-match `query_selector()` (12 cases)  | 40.46× faster geometric mean     | Warm first-match geomean; 21.40× faster cold on freshly parsed trees.                 |
| Retained Rust heap (40 trees, 100 queries) | 1,898.32 KiB vs. 10,133.71 KiB   | `nwsapi` retains 81.3% less live Rust heap via shared parse pool and compact slices.  |
| Brotli-compressed release `.rlib` crate    | 4,114.04 KiB vs. 3,400.95 KiB    | `nwsapi` is 21.0% larger (`nwsapi-wasm`: 424.7 KiB; `nwsapi-node`: 1,241.9 KiB).      |

Lower time, memory and file size are better. The query result is an equal-weight geometric mean over the listed fixtures; it does not mean every selector is 530.34× faster. These numbers describe the saved workloads, not every application. The [query data](../../../assets/repo/bench/results.json), [memory data](../../../assets/repo/bench/memory-footprint.json) and [file-size data](../../../assets/repo/bench/file-size.json) include the run metadata and samples.

The curated cases cover component, documentation, and utility-class queries. They represent plausible workloads, not telemetry from websites. Case selection prioritizes distinct behavior and realistic DOM shapes over suite size.

The [README summary](../../../README.md#performance) uses the geometric mean of comparison-library time divided by `nwsapi` time for repeated queries that return every matching element.
Each query has equal weight. Its memory and file size figures use the retained heap after 100 queries and Brotli bytes reported below.

## All-results comparison

The category charts call `Tree::query_selector_all()` directly on both `nwsapi` (Rust) and upstream `turbo-dom` `0.8.7` in the same `--release` binary.
Both engines parse identical HTML into 16 trees per fixture; before each of the 9 timed rounds, a benign attribute is updated outside the timer to invalidate per-tree result caches while keeping compiled selectors warm so both engines actually evaluate every selector against the SoA DOM.
Match counts are verified for parity across all 80 queries.
The timing charts use thin bars on a shared logarithmic scale so sub-microsecond queries remain visible. Shorter bars are faster.

<details>
<summary>How measurements work</summary>

- **Toolchain:** Rust `1.100.1` (`--release`, `opt-level = 3`, `lto = "thin"`), rotating engine order across 9 rounds with `std::hint::black_box` guards.
- **Result cache invalidation:** both `nwsapi` and `turbo-dom` `0.8.7` maintain version-keyed per-tree result caches (`qcache`). Updating a benign `data-bench-tick` attribute on `<body>` outside the timer forces real selector evaluation on every timed call instead of measuring a 7–8 ns cache lookup.
- **Raw data:** [components](../../../assets/repo/bench/results.json), [documentation](../../../assets/repo/bench/documentation/results.json), [utility classes](../../../assets/repo/bench/atomic/results.json), and the combined [Rust benchmark report](../../../assets/repo/bench/rust-results.json).
- **Standalone Rust corpus runner:** `cargo run --release --manifest-path rust/Cargo.toml --locked -p nwsapi --example bench_corpus -- <corpus.json>`.

</details>

<details>
<summary>Cold and warm samples</summary>

<a id="cold-and-warm-samples"></a>

The first-match comparison calls `Tree::query_selector()` directly on both `nwsapi` (Rust) and upstream `turbo-dom` `0.8.7`.
Cold means the first query on a freshly parsed `Tree::parse(html)` (8 fresh trees per round, divided by 8).
Warm means repeated calls with the per-tree result cache invalidated outside the timer across 16 trees per round.
The chart shows medians across 9 rounds and highlights the four queries with the largest warm speedups for `nwsapi`.
The [raw first-match report](../../../assets/repo/bench/first-query-states.json) retains all 12 queries.

Each line connects cold and warm times on a shared logarithmic scale. Further left means less time.
The SVG tooltips retain absolute timing values.

</details>

## Component queries

![Component queries](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/components-1.generated.svg?v=c176aff93833)

These queries find controls inside repeated cards by combining classes, attributes and parent-child relationships.
The cases include primary buttons, cards containing inputs, alternatives grouped with `:is()`, and inputs filtered with `:not()`.
They measure compound selectors against repeated component structures, where similar controls appear under many parents.
Both engines return every matching control in document order.

## Documentation queries

![Documentation queries](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/documentation/documentation-1.generated.svg?v=42401d12b76a)

These queries find content within a large documentation fixture, including list links, definition-description links and table cells.
The example-content case follows a direct-child path from an example container through a paragraph to an anchor.
The comparison covers both descendant searches and constrained child traversal across different document structures.
It measures selector execution against the existing document, with parsing and document construction excluded.

## Utility-class queries

![Utility-class queries](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/atomic/atomic-1.generated.svg?v=7fc956324584)

These queries follow class-based paths through nested navigation and card content.
The cases locate sidebar links, links within card rows, badges within content cards, and anchors reached through a chain of direct children.
They exercise selectors whose matches depend on several ancestor or parent conditions.
The fixture contains static HTML, so the timings exclude framework rendering and application code.

## Basic selectors

![Basic selectors](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/identifiers-1.generated.svg?v=97dfdbb97070)

These cases query an ID, a class, a tag and a combined tag/class selector in the component fixture.
The result sets range from one targeted input to collections of cards or buttons.
They provide a baseline for simple selection before the relationship, attribute and pseudo-class cases below.
Compare the engines within each query, since different queries return different numbers of elements.

## Attribute selectors

![Attribute selectors](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/attributes-1.generated.svg?v=ce3640e56f15)

These cases test attribute presence, exact values, value prefixes and whitespace-separated tokens.
The test-ID queries distinguish finding a specific control from matching a broader set of similarly named controls.
The class-attribute case uses `~=` to match a complete token rather than a substring.
Together, they compare attribute filtering across several matching rules on the same component fixture.

## Relationships

![Relationships](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/relationships-1.generated.svg?v=dc32cb1994a9)

These queries find elements through descendant, direct-child, adjacent-sibling and general-sibling relationships.
The descendant and child cases select buttons beneath `div` elements, with different restrictions on nesting depth.
The sibling cases find inputs immediately after labels and spans after buttons under the same parent.
The comparison measures these traversal patterns while requiring both engines to return the same ordered results.

## Position selectors

![Position selectors](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/positional-1.generated.svg?v=6f57e9390334)

These queries select `div` elements by their positions among element siblings.
The cases cover the first child, last child, even-numbered children and the third child counted from the end.
Position depends on the element's sibling group, including siblings with other tag names.
The comparison measures positional filtering in the component fixture, with expected matches checked against native Chromium.

## Logical selectors

![Logical selectors](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/logical-1.generated.svg?v=d516e2457e1c)

These queries combine exclusion, selector alternatives and relational conditions through `:not()`, `:is()`, `:where()` and `:has()`.
The cases exclude buttons with a particular class, select buttons or inputs, and find buttons beneath matching cards.
The relational case selects a parent based on whether it contains a matching direct child.

## Form state selectors

![Form state selectors](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/forms-1.generated.svg?v=bcfec62ef63d)

These queries select enabled, optional and read-write inputs, along with disabled buttons.
They exercise form-state pseudo-classes using the native controls in the component fixture.
Expected matches come from Chromium, so each engine must respect the applicable control types and state attributes.
The comparison measures queries against those existing states, with no user interaction or state mutation inside the timed calls.

## First matches

![Direct library cold and warm first-match times](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/first-matches.generated.svg?v=9e79cea84e86)

This chart compares direct `first()` and `querySelector()` calls with cold and warm engines.
Each library receives its own native document containing identical HTML, and initialization happens before timing starts.
The lines connect the first-query and repeated-query times on the same logarithmic scale.
The chart highlights the four queries with the largest warm-query speedups for `nwsapi`.
The [raw report](../../../assets/repo/bench/first-query-states.json) retains all 12 queries.

## Memory footprint

![Standalone engine retained memory](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/memory-footprint.generated.svg?v=3dccd0021c68)

This comparison measures **exact live Rust heap bytes** via a counting `GlobalAlloc` wrapper across 40 parsed trees and 100 distinct queries per tree (median of 5 rounds).
`nwsapi` shares parsed `Rc<PreparedList>` plans and `Rc<str>` keys through a bounded thread-local parse pool and stores candidate dependencies as compact `Box<[Box<str>]>` slices, retaining **1,898.32 KiB** vs. **10,133.71 KiB** for `turbo-dom` `0.8.7` (**81.3% less live heap**).

The chart reports medians. The [raw memory report](../../../assets/repo/bench/memory-footprint.json) also includes minimums, maximums, and every sample.

## File size

![Readable and compressed crate artifact sizes](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-rs/assets/repo/bench/file-size.generated.svg?v=958c66aa4308)

This is a release crate artifact size report, not a timing benchmark.
It compares compiled `--release` (`opt-level = 3`, `lto = "thin"`) `.rlib` artifacts for `nwsapi` and `turbo-dom` `0.8.7` uncompressed, with gzip level 9, and with Brotli quality 11.
Optional FFI bridge artifacts are measured separately: `nwsapi-wasm` is **424.7 KiB** Brotli (`2,120.7 KiB` raw) and `nwsapi-node` is **1,241.9 KiB** Brotli (`4,390.4 KiB` raw, including the Cranelift JIT).
The [raw size report](../../../assets/repo/bench/file-size.json) records exact byte counts.
