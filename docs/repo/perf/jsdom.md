# Public `jsdom` query performance

## In brief

`nwsapi` beats `@asamuzakjp/dom-selector` by **171.7×** (geometric mean) through `jsdom`'s public `document.querySelectorAll()` across all 80 warm queries, with all 80 faster and 58 of 80 over **100× faster**. Calling `DOMSelector` directly (without `jsdom`'s `NodeList` wrapper) runs **1,415× faster**, with all 80 faster and 75 of 80 over **100× faster**.

This report compares complete public queries in two `jsdom` installations.
The reported ratio combines representative component, documentation, and
utility-class queries. It does not measure browser performance or application startup. See the
[performance work guide](guide.md) for help reading the ratio.

This comparison measures `document.querySelectorAll()` in two real installations of the same `jsdom` version. This run uses `jsdom` 30.1.3. The comparison installation pins `@asamuzakjp/dom-selector` 10.0.4 with an override. The other installation overrides that dependency with the archived V3 prerelease package used for this report and installs its `css-tree` peer. The benchmark verifies the resolved package names before measuring. This matches the comparison-library version used by the standalone browser benchmark. It does not replace the module cache or call selector engines directly.

<!-- jsdom-summary:start -->

The `nwsapi` override is **171.70× faster** across 80 selectors, using the geometric mean of their speed ratios. Each selector has equal weight. These timings measure repeated queries and exclude application startup.

<!-- jsdom-summary:end -->

<details>
<summary>How the comparison works</summary>

Run `pnpm run bench:jsdom` to build and pack this checkout, install both consumers under `os.tmpdir()`, and measure the same representative workloads used by the [browser comparison](benchmarks.md#all-results-comparison). Installation needs registry access. Temporary consumers are removed when the run finishes.

Each installation receives identical component, documentation, and utility-class documents. Ordered result positions must agree before and after timing. Both installations use the same exact `jsdom` and `css-tree` versions. The report identifies the resolved selector packages, entry hashes, packed artifact hash, lockfile hashes, and fixture hashes.

`mitata` measures nine rounds, rotating engine order, with a 50ms minimum measurement period and batches of 16 calls. Each query receives 100 warmup calls. Reported times are the median of the nine round medians. The raw report retains each round's samples and call counts. Package installation, document construction, engine initialization, warmup, and correctness checks are outside the measured calls. Garbage collection during queries remains part of their cost.

The [recorded data](../../../assets/repo/bench/jsdom-override.json) contains the measured cases. Run `node scripts/repo/gen/jsdom-benchmark.mts` to regenerate the chart and summary from that report without repeating installation or measurement. These results do not measure document loading, stylesheet calculation, retained memory, or every downstream application's workload.

</details>

![Public jsdom selector query comparison](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/repo/bench/jsdom-override.svg?v=3a9e89f116b3)

These four examples cover class lookup, attribute presence, form state, and a relational component query. They use the public `jsdom` DOM API, including adapter overhead and the host-supplied readers. The full report also includes the cases where the libraries are closer. Shorter bars mean less query time.

## Why `nwsapi` is faster than `@asamuzakjp/dom-selector`

`jsdom` DOM properties are slow to read one element at a time. Each call to `parentElement`, `className`, or `getAttribute()` crosses wrapper layers. `@asamuzakjp/dom-selector` pays that wrapper cost over and over as it walks the tree.

`nwsapi` avoids that repeated DOM work in five ways:

1. **Flat typed arrays (Structure of Arrays):** After two queries on the same document, `nwsapi` copies tree links, tags, IDs, and class bitmasks into parallel `Int32Array` buffers. Checking a parent or class becomes one fast array read instead of a DOM call.
2. **Short posting lists:** Instead of scanning every node in the page, `nwsapi` jumps straight to the smallest list of matching tags, classes, IDs, or attributes. For example, `table th` checks only 4 `<th>` elements instead of 6,344 nodes.
3. **Bitmask class checks and lazy indexes:** The first 30 classes fit in a single 30-bit integer, so class and `:not(.class)` checks run as one bitwise `&`. Extra classes, attribute values, and form states (`:enabled`, `:disabled`, `:read-write`) build lazily only when a query asks for them.
4. **Tight loops and dense-index reuse:** Common 1-step to 4-step chains (`>`, `+`, `~`, descendant) and `:is()`/`:where()`/`:has(> ...)` run in flat loops with no recursion. Repeated document queries reuse compact `Int32Array` match indices (capped at `512KB`) and still return a fresh `Element[]` each time.
5. **Instant invalidation and zero document leaks:** A synchronous `MutationObserver` check (`takeRecords()`) runs before every reuse. Any DOM tree change drops the snapshot right away, any attribute change clears affected indexes, and closing a `jsdom` window lets garbage collection free the document.

### Recorded 80-case `jsdom` highlights

Measured by `pnpm run bench:jsdom` through public `document.querySelectorAll()` against `@asamuzakjp/dom-selector` 10.0.4 across all 80 cases in `scripts/repo/bench/cases.mts` (**171.7×** geometric mean, all 80 faster, **58/80** over **100×**, **3.15×** minimum, **4,458×** maximum):

| Selector                      | `nwsapi` | `@asamuzakjp/dom-selector` |    Speedup |
| ----------------------------- | -------: | -------------------------: | ---------: |
| `.example :is(pre, code)`     | `0.86µs` |                  `3,854µs` | **4,458×** |
| `[data-testid^="btn-"]`       | `0.86µs` |                  `3,696µs` | **4,275×** |
| `[class~="primary"]`          | `1.11µs` |                  `3,990µs` | **3,588×** |
| `[data-testid="btn-150"]`     | `0.71µs` |                  `1,372µs` | **1,930×** |
| `.card > :is(button, input)`  | `1.01µs` |                  `1,649µs` | **1,632×** |
| `:is(button, input)`          | `1.03µs` |                  `1,571µs` | **1,528×** |
| `button[data-testid$="1"]`    | `0.75µs` |                    `711µs` |   **952×** |
| `.card:has(> input) > button` | `1.04µs` |                    `949µs` |   **911×** |

Calling `DOMSelector.querySelectorAll()` directly skips `jsdom`'s `~0.7µs` `NodeList` wrapper and reaches **1,415×** geometric mean (all 80 faster, **75/80** over **100×**).

## Override and peer dependency

For a published adapter version, replace `<version>` in this npm `package.json` example:

```json
{
  "dependencies": {
    "jsdom": "30.0.1",
    "css-tree": "3.2.1"
  },
  "overrides": {
    "@asamuzakjp/dom-selector": "npm:nwsapi@<version>"
  }
}
```

Run `npm install`, then use `jsdom` normally:

```js
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<main><button class="primary">Save</button></main>')
const buttons = dom.window.document.querySelectorAll('main > button.primary')
dom.window.close()
```

The benchmark uses a `file:` override pointing to the freshly packed checkout because the measured build may not yet be published. It exercises the package's published file layout and peer resolution. For pnpm, put the same override under `overrides` in `pnpm-workspace.yaml`, as shown in the [installation instructions](../../../README.md#in-jsdom).

The comparison consumer keeps the same dependencies and uses `"@asamuzakjp/dom-selector": "9.2.4"` as its override. Neither library is patched. The timed cases do not include `#null` or `.null`, which are affected by [PR #344](https://github.com/asamuzaK/domSelector/pull/344). Missing-attribute behavior remains covered by the correctness suite.

## Duplicate IDs and host helpers

`jsdom` supports multiple elements with the same ID. `getElementById()` returns one element, while `querySelectorAll()` must return every matching element in tree order. Supplying `idlUtils` and `domSymbolTree` enables host readers but does not guarantee unique IDs. The adapter therefore keeps `IDS_DUPES` enabled. The helper integration tests cover duplicate IDs in HTML and XML, including reordering, ID changes, removal, and detached fragments.
