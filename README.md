# [NWSAPI](http://dperini.github.io/nwsapi/)

<picture><img src="https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-blood/assets/coverage.generated.svg?v=d3f1fd881dda" height="20" alt="Coverage" /></picture> <a href="https://socket.dev/npm/package/nwsapi"><picture><img src="https://socket.dev/api/badge/npm/package/nwsapi" height="20" alt="Socket Badge" /></picture></a>

Fast CSS selectors API engine with zero dependencies that works in Node.js and browsers.

`nwsapi` builds on [`nwmatcher`](https://github.com/dperini/nwmatcher) with [Selectors Level 4](https://drafts.csswg.org/selectors-4/) features such as `:is()`, `:where()`, and `:has()`, plus state selectors such as `:open` and `:modal`.
See the [measured selector compatibility](docs/selector/compatibility.md) and [API reference](docs/selector/api.md).

## Performance

[![nwsapi vs @asamuzakjp/dom-selector: query time, retained heap, and Brotli size on native Chromium DOMs](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/bench/perf-hero.svg?v=33dd96ce56b7)](docs/perf/benchmarks.md)

<details>
<summary>How the benchmarks work</summary>

- **Speed:** warm queries returning all matches. Setup and loading excluded.
- **Memory:** retained heap after 100 distinct queries and garbage collection.
- **Size:** Brotli-compressed browser libraries. No `jsdom`.

- [Cases, methodology, and recorded samples](docs/perf/benchmarks.md).

</details>

[Performance](docs/perf/benchmarks.md) · [Chart SVG](https://raw.githubusercontent.com/dperini/nwsapi/refs/heads/prerelease/3-ts/assets/bench/perf-hero.svg?v=33dd96ce56b7) · [Memory](docs/perf/benchmarks.md#memory-footprint) · [File size](docs/perf/benchmarks.md#file-size) · [Compliance](docs/selector/compatibility.md#comparison-results) · [Inside the compiler](docs/perf/design.md)

## Install

```sh
pnpm add nwsapi
```

## In `jsdom`

`nwsapi` runs **172× faster** by geometric mean than `@asamuzakjp/dom-selector` through `jsdom`'s `document.querySelectorAll()` (all 80 queries faster, 58 of 80 over **100× faster**; and **1,415× faster** through `DOMSelector` directly, 75 of 80 over **100× faster**). It avoids slow DOM wrapper reads by scanning flat typed arrays and drops cached state as soon as the DOM changes.

Use `nwsapi` directly:

```js
const { JSDOM } = require('jsdom')
const { window } = new JSDOM('<p class="item">Hello</p>')
const nw = require('nwsapi')(window)
const items = nw.select('.item', window.document)
window.close()
```

[Why `nwsapi` is faster](docs/perf/jsdom.md#why-nwsapi-is-faster-than-asamuzakjpdom-selector) · [Replace the `jsdom` selector engine](docs/perf/jsdom.md#override-and-peer-dependency) · [Query benchmarks](docs/perf/jsdom.md)

## In browser

Load `src/nwsapi.js` from the package:

```html
<script src="nwsapi.js"></script>
<script>
  const items = NW.Dom.select('.item', document)
  const firstItem = NW.Dom.first('.item', document)
</script>
```

To try experimental WebMCP in Chrome, enable `chrome://flags/#enable-webmcp-testing` and relaunch. Playwright enables it by default. This exposes browser tools; it does not connect an agent to a tab.

## API

See the [full API reference](docs/selector/api.md) for all methods, options, and adapter APIs.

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

[Make your first change](docs/development/first-change.md) · [Toolchain and setup help](docs/development/toolchain.md)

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

[Missing tools? Start here](docs/development/toolchain.md).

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

[Agent task contract](docs/development/toolchain.md#agent-harnesses).

</blockquote>

</details>

<!-- </onboarding> -->

[Testing](docs/testing/upstream.md) · [Build and packaging](docs/build/design.md) · [Contributor tools](docs/development/contributor-tools.md)

## Sponsor

[GitHub Sponsors](https://github.com/sponsors/dperini) · [Open Collective](https://opencollective.com/nwsapi) · [Patreon](https://www.patreon.com/dperini)
