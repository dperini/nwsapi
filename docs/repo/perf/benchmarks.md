# Selector benchmarks and footprint

New to benchmark reports? Read the [performance work guide](guide.md) first.
It explains how to read ratios and why each chart names its host and workload.

The V3 prerelease source and `@asamuzakjp/dom-selector` run as standalone libraries on native Chromium DOMs.
**Every chart on this page compares library to library, without `jsdom`.**
The separate [public `jsdom` benchmark](jsdom.md) compares `jsdom` using the same pinned comparison-library version with the `nwsapi` override and its `css-tree` peer.
The browser's own selector methods are used only as the correctness oracle, outside measured calls.
The saved reports identify the browser version, CPU, library versions, source hashes, fixture hashes and raw samples.

## Latest results

The saved full comparison ran on November 30, 2026, using an Apple M1 Max, Node.js 26.12.0 and Chromium 154.0.8037.0. It measured a V3 prerelease production build (SHA-256 `5aff879f`) with typed-array Structure-of-Arrays (SoA) DOM snapshots against `@asamuzakjp/dom-selector` 10.0.4.

| Measure                              | Result                        | How to read it                                              |
| ------------------------------------ | ----------------------------- | ----------------------------------------------------------- |
| Warm query time                      | 349.44× faster geometric mean | The average ratio favors `nwsapi`; individual queries vary. |
| Retained heap after 100 queries      | 100.45 KiB vs. 545.96 KiB     | `nwsapi` retained 81.6% less JavaScript heap.               |
| Brotli-compressed browser JavaScript | 66.43 KiB vs. 78.03 KiB       | The `nwsapi` core was 14.9% smaller.                        |

Lower time, memory and file size are better. The query result is an equal-weight geometric mean over the listed fixtures; it does not mean every selector is 349.44× faster. These numbers describe the saved workloads, not every application. The [query data](../../../assets/repo/bench/results.json), [memory data](../../../assets/repo/bench/memory-footprint.json) and [file-size data](../../../assets/repo/bench/file-size.json) include the run metadata and samples.

The curated cases cover component, documentation, and utility-class queries. They represent plausible workloads, not telemetry from websites. Case selection prioritizes distinct behavior and realistic DOM shapes over suite size.

The [README summary](../../../README.md#performance) uses the geometric mean of comparison-library time divided by `nwsapi` time for repeated queries that return every matching element.
Each query has equal weight. Its memory and file size figures use the retained heap after 100 queries and Brotli bytes reported below.

## All-results comparison

The category charts call `nwsapi`'s `select()` and the comparison library's `querySelectorAll()` directly.
They measure warm queries and retain every timing sample.
Queries must return the same nodes in the same order as native Chromium, before and after measurement.
The timing charts use thin bars on a shared logarithmic scale so fast queries remain visible.
Bars span from the lowest labeled time to each measured value. Each axis step multiplies time by ten. Shorter bars are faster.
Unsupported or incorrect results receive no bar and fail the comparison run.

<details>
<summary>How measurements work</summary>

```sh
pnpm run bench
pnpm run compare:memory
pnpm run report:size
pnpm run gen:bench
```

Install the pinned Chrome for Testing beta with `pnpm run setup:browser` if needed. Benchmarks and selector tests use the same browser pin.
The benchmark runner uses `performance.now()` in a cross-origin-isolated browser context for precise timers.
It runs nine rounds and rotates engine order. Each query warms for at least 20ms. A short calibration sets a batch target near one-eighth of the 50ms minimum round, capped by `--iterations`, so slow queries do not overshoot the measurement window by thousands of calls.
The median is the middle sample. The JSON files retain all samples and call counts.
Fixture scripts cannot execute. Both libraries run against native DOMs through the same harness.
Document creation, script loading, engine construction and correctness checks happen outside the timers.

For a smoke run:

```sh
pnpm run bench --rounds 3 --iterations 100 --min-round-ms 5 --cold-count 2 --output /tmp/nwsapi-bench
```

Run `pnpm run bench:selectors:expanded` for broader diagnostics, including mixed form states, sparse matches, and element-rooted queries. It saves a timestamped report under `.cache/bench/`. This five-round screening run does not affect the published score above.

The raw all-results data lives in [components](../../../assets/repo/bench/results.json), [documentation](../../../assets/repo/bench/documentation/results.json) and [utility classes](../../../assets/repo/bench/atomic/results.json).
The [first-match report](../../../assets/repo/bench/first-query-states.json) includes [cold and warm samples](#cold-and-warm-samples).
Run measurements separately from tests and other CPU work. The hero generator rejects reports with different library versions, candidate builds, or dependency lockfiles. Browser versions, machine identifiers, and browser bundle hashes must also agree when recorded.
Results describe these queries and fixtures, not every application's performance.

</details>

<details>
<summary>Cold and warm samples</summary>

<a id="cold-and-warm-samples"></a>

The first-match comparison calls `nwsapi`'s `first()` and the comparison library's `querySelector()` directly.
Each engine receives its own native document containing identical HTML and is initialized before timing starts.

Cold means the first query on a freshly initialized engine and document.
The runner times a batch of eight cold calls, each on a separate engine/document, and divides by eight to reduce timer noise.
Warm means repeated calls after at least 20ms of warmup.
The chart shows medians across nine rounds.

The first-match chart selects the four queries with the largest warm-query speedups for `nwsapi`.
The [raw first-match report](../../../assets/repo/bench/first-query-states.json) retains all 12 queries, covering tags, classes, attributes, relationships, positions, lists, negation, `:is()` and `:where()`.
The fixture contains component, utility-class and test-ID patterns. It does not execute application frameworks.

Each line connects cold and warm times on a shared logarithmic scale. Further left means less time.
The SVG tooltips retain absolute timing values.
See the [performance design](design.md) for compiler implementation details.

</details>

<details>
<summary>Other measurements</summary>

The existing Node-based diagnostics remain available, separately from the browser comparisons above:

```sh
pnpm run bench:selectors --list
pnpm run bench:accessors --doc components
pnpm run bench:cache --limits 1000,4096
pnpm run bench:memory --count 200
pnpm run compare:memory:jsdom
```

These diagnostics use jsdom and are not the source of any chart on this page.
The memory diagnostics enable explicit garbage collection.

</details>

## Component queries

![Component queries](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/repo/bench/components-1.svg?v=0e3155c830a1)

These queries find controls inside repeated cards by combining classes, attributes and parent-child relationships.
The cases include primary buttons, cards containing inputs, alternatives grouped with `:is()`, and inputs filtered with `:not()`.
They measure compound selectors against repeated component structures, where similar controls appear under many parents.
Both engines return every matching control in document order.

## Documentation queries

![Documentation queries](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/repo/bench/documentation/documentation-1.svg?v=63baf1b94a74)

These queries find content within a large documentation fixture, including list links, definition-description links and table cells.
The example-content case follows a direct-child path from an example container through a paragraph to an anchor.
The comparison covers both descendant searches and constrained child traversal across different document structures.
It measures selector execution against the existing document, with parsing and document construction excluded.

## Utility-class queries

![Utility-class queries](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/repo/bench/atomic/atomic-1.svg?v=0c203b3369cb)

These queries follow class-based paths through nested navigation and card content.
The cases locate sidebar links, links within card rows, badges within content cards, and anchors reached through a chain of direct children.
They exercise selectors whose matches depend on several ancestor or parent conditions.
The fixture contains static HTML, so the timings exclude framework rendering and application code.

## Basic selectors

![Basic selectors](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/repo/bench/identifiers-1.svg?v=d96b900cebf9)

These cases query an ID, a class, a tag and a combined tag/class selector in the component fixture.
The result sets range from one targeted input to collections of cards or buttons.
They provide a baseline for simple selection before the relationship, attribute and pseudo-class cases below.
Compare the engines within each query, since different queries return different numbers of elements.

## Attribute selectors

![Attribute selectors](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/repo/bench/attributes-1.svg?v=0335ba66c6a1)

These cases test attribute presence, exact values, value prefixes and whitespace-separated tokens.
The test-ID queries distinguish finding a specific control from matching a broader set of similarly named controls.
The class-attribute case uses `~=` to match a complete token rather than a substring.
Together, they compare attribute filtering across several matching rules on the same component fixture.

## Relationships

![Relationships](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/repo/bench/relationships-1.svg?v=ee7149c3780d)

These queries find elements through descendant, direct-child, adjacent-sibling and general-sibling relationships.
The descendant and child cases select buttons beneath `div` elements, with different restrictions on nesting depth.
The sibling cases find inputs immediately after labels and spans after buttons under the same parent.
The comparison measures these traversal patterns while requiring both engines to return the same ordered results.

## Position selectors

![Position selectors](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/repo/bench/positional-1.svg?v=457483c0c503)

These queries select `div` elements by their positions among element siblings.
The cases cover the first child, last child, even-numbered children and the third child counted from the end.
Position depends on the element's sibling group, including siblings with other tag names.
The comparison measures positional filtering in the component fixture, with expected matches checked against native Chromium.

## Logical selectors

![Logical selectors](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/repo/bench/logical-1.svg?v=4ae142b7a3a4)

These queries combine exclusion, selector alternatives and relational conditions through `:not()`, `:is()`, `:where()` and `:has()`.
The cases exclude buttons with a particular class, select buttons or inputs, and find buttons beneath matching cards.
The relational case selects a parent based on whether it contains a matching direct child.

## Form state selectors

![Form state selectors](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/repo/bench/forms-1.svg?v=63f033d309e1)

These queries select enabled, optional and read-write inputs, along with disabled buttons.
They exercise form-state pseudo-classes using the native controls in the component fixture.
Expected matches come from Chromium, so each engine must respect the applicable control types and state attributes.
The comparison measures queries against those existing states, with no user interaction or state mutation inside the timed calls.

## First matches

![Direct library cold and warm first-match times](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/repo/bench/first-matches.svg?v=152a8bddefa7)

This chart compares direct `first()` and `querySelector()` calls with cold and warm engines.
Each library receives its own native document containing identical HTML, and initialization happens before timing starts.
The lines connect the first-query and repeated-query times on the same logarithmic scale.
The chart highlights the four queries with the largest warm-query speedups for `nwsapi`.
The [raw report](../../../assets/repo/bench/first-query-states.json) retains all 12 queries.

## Memory footprint

![Standalone engine retained memory](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/repo/bench/memory-footprint.svg?v=1cb506fafe52)

This comparison measures **additional retained JavaScript heap per engine**, not total browser or DOM memory.
It preallocates 40 native iframe documents and loads both library modules before the baseline reading.
It then measures engine initialization and 100 distinct, correctness-checked queries per engine.
Chromium performs four garbage collections, separated by event-loop turns, before each reading.
Engines and documents remain reachable through the final reading.
Each engine and round gets a fresh browser page, and engine order alternates across five rounds.

The chart reports medians. The [raw memory report](../../../assets/repo/bench/memory-footprint.json) also includes minimums, maximums and every sample.
DOM allocation, shared library code, native browser allocations and `jsdom` overhead are excluded.
This is a retained-memory comparison. It does not measure peak allocation or total process memory.
Claims of lower memory apply to this workload and the listed library versions.

## File size

![Readable and compressed browser file sizes](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/repo/bench/file-size.svg?v=7030c95bbbaf)

This is a file size report, not a timing benchmark.
`nwsapi` uses its readable `dist/nwsapi.js` core browser file.
The comparison engine is bundled with all runtime dependencies and no tree shaking. Neither build is minified.
The report includes uncompressed bytes, gzip level 9 and Brotli quality 11. The [historical build comparison](../../../assets/repo/bench/build-compression.json) records the earlier split into modern and optional legacy builds. It is not a current package-size report.
The [raw size report](../../../assets/repo/bench/file-size.json) records exact artifact hashes and every bundled comparison module.

The comparison excludes `jsdom` itself, the `nwsapi` CLI, the `jsdom` adapter and its optional `css-tree` peer.
It measures these browser artifacts, not npm tarballs or total installation size.
