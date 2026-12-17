import { readFileSync } from 'node:fs'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import { expect, test } from 'vitest'
import * as runtime from '../../../../src/runtime/index.mts'
import {
  compileSelectorAot,
  createNwsapiAotPlugin,
  transformAotSource,
  type AotDiagnostic,
} from '../../../../src/aot/plugin.mts'
import type { ParseSelector } from '../../../../.config/dts/aot.d.ts'

type ExpectEqual<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false

// Compile-time TypeScript template-literal HTML*Element inference checks:
const _assertAnchor: ExpectEqual<
  ParseSelector<'div.card > ul > li.active > a[href^="https"]'>,
  HTMLAnchorElement
> = true
const _assertUnion: ExpectEqual<
  ParseSelector<'button#save, input[type="submit"]'>,
  HTMLButtonElement | HTMLInputElement
> = true
const _assertSvg: ExpectEqual<
  ParseSelector<'svg > path.icon'>,
  SVGPathElement
> = true
const _assertSvgCamel: ExpectEqual<
  ParseSelector<'svg > linearGradient#g1'>,
  SVGLinearGradientElement
> = true
const _assertFallback: ExpectEqual<ParseSelector<'.card'>, Element> = true
const _assertDeep: ExpectEqual<
  ParseSelector<'my-app >>> my-card >>> button.primary'>,
  HTMLButtonElement
> = true
void [
  _assertAnchor,
  _assertUnion,
  _assertSvg,
  _assertSvgCamel,
  _assertFallback,
  _assertDeep,
]

test('dist/runtime.mjs is < 8 KB raw and strictly CSP-safe (zero Function/eval)', () => {
  const file = path.resolve(import.meta.dirname, '../../../../dist/runtime.mjs')
  const source = readFileSync(file, 'utf8')
  const rawBytes = Buffer.byteLength(source, 'utf8')
  expect(rawBytes).toBeLessThan(8192)
  expect(source).not.toMatch(/\b(?:new\s+Function|Function\s*\(|eval\s*\()/)
})

test('compileSelectorAot emits strict-CSP matchers, validates CSS syntax, and reports perf diagnostics', () => {
  const compiled = compileSelectorAot(
    'div.card > ul > li.active > a[href^="https"]',
  )
  expect(compiled.seedKind).toBe(3)
  expect(compiled.seedVal).toBe('a')
  expect(compiled.imports).toContain('tag')
  expect(compiled.imports).toContain('attrPrefix')
  expect(compiled.imports).toContain('parentMatches')
  expect(compiled.code).not.toMatch(/\bFunction\b|\beval\b/)

  expect(() => compileSelectorAot('div >')).toThrow(SyntaxError)
  expect(() => compileSelectorAot('a[href="unclosed')).toThrow(SyntaxError)

  const linted = compileSelectorAot('div span p ul li *')
  expect(linted.diagnostics.some(d => d.code === 'AOT_UNIVERSAL_SUBJECT')).toBe(
    true,
  )
  expect(
    linted.diagnostics.some(d => d.code === 'AOT_DEEP_DESCENDANT_CHAIN'),
  ).toBe(true)
})

test('transformAotSource rewrites static calls into tree-shakeable nwsapi/runtime calls and executes against JSDOM', () => {
  const diagnostics: AotDiagnostic[] = []
  const input = [
    `import { first, select } from 'nwsapi'`,
    `export function query(doc, dynamicSel) {`,
    `  const link = first('div.card > ul > li.active > a[href^="https"]', doc)`,
    `  const oddItems = select('ul > li:nth-child(odd):not(.skip)', doc)`,
    `  const ok = nw.match('button.primary:enabled', link)`,
    `  const card = nw.closest('.card', link)`,
    `  const set = nw.compileSet(['a[href^="https"]', 'button.primary'])`,
    `  const dyn = nw.first(dynamicSel, doc)`,
    `  return { link, oddItems, ok, card, set, dyn }`,
    `}`,
  ].join('\n')

  const res = transformAotSource(input, 'src/app.js', {
    onDiagnostic: d => diagnostics.push(d),
  })
  expect(res).not.toBeNull()
  expect(res!.transformed).toBe(5)
  expect(res!.code).toContain(`from "nwsapi/runtime"`)
  expect(res!.code).toContain('nw.first(dynamicSel, doc)')

  const dom = new JSDOM(`<!doctype html><html><body>
    <div class="card">
      <ul>
        <li class="active"><a href="https://example.com" id="target">Docs</a></li>
        <li class="skip"><a href="http://example.org">Other</a></li>
        <li><button class="primary">Go</button></li>
      </ul>
    </div>
  </body></html>`)
  const doc = dom.window.document
  const target = doc.getElementById('target')!
  const card = doc.querySelector('.card')!
  const btn = doc.querySelector('button.primary')!

  const linkMatcher = (e: Element) =>
    runtime.tag(e, 'a', true) &&
    runtime.attrPrefix(e, 'href', 'https') &&
    runtime.parentMatches(
      e,
      p =>
        runtime.tag(p, 'li', true) &&
        runtime.hasClass(p, 'active') &&
        runtime.parentMatches(
          p,
          u =>
            runtime.tag(u, 'ul', true) &&
            runtime.parentMatches(
              u,
              c => runtime.tag(c, 'div', true) && runtime.hasClass(c, 'card'),
            ),
        ),
    )

  expect(runtime.first(doc, linkMatcher, 3, 'a')).toBe(target)
  expect(runtime.closest(target, e => runtime.hasClass(e, 'card'))).toBe(card)
  expect(
    runtime.match(
      btn,
      e => runtime.tag(e, 'button', true) && runtime.isEnabled(e),
    ),
  ).toBe(true)

  const set = runtime.compileSet([
    e => runtime.tag(e, 'a', true) && runtime.attrPrefix(e, 'href', 'https'),
    e => runtime.tag(e, 'button', true) && runtime.hasClass(e, 'primary'),
  ])
  expect(set.match(target)).toEqual([0])
  expect(set.match(btn)).toEqual([1])
  expect(set.matchAll(doc)).toEqual([[target], [btn]])
})

test('createNwsapiAotPlugin exposes Vite, Rollup, and esbuild adapters', () => {
  const plugin = createNwsapiAotPlugin()
  expect(plugin.name).toBe('nwsapi-aot')
  expect(plugin.enforce).toBe('pre')
  expect(plugin.vite().name).toBe('nwsapi-aot')
  expect(plugin.rollup().name).toBe('nwsapi-aot')

  const transformed = plugin.transform(`nw.first('a.cta', doc)`, 'page.js')
  expect(transformed?.code).toContain('nwsapi/runtime')

  const esbuildPlugin = plugin.esbuild()
  expect(esbuildPlugin.name).toBe('nwsapi-aot')
  let registeredFilter: RegExp | null = null
  esbuildPlugin.setup({
    onLoad(opts) {
      registeredFilter = opts.filter
    },
  })
  expect(registeredFilter).toBeInstanceOf(RegExp)
})

test('AOT plugin handles nested calls, user identifier collisions, unsupported CSS4 fallbacks, TS syntax, Unicode/hex escapes, and duplicate IDs', async () => {
  const runtimeUrl = new URL('../../../../dist/runtime.mjs', import.meta.url)
    .href

  // 1. Nested calls + user variable collision (`const tag`, `const hasClass`) + unsupported `:has()` fallback.
  const source = [
    `export function run(doc, nw) {`,
    `  const tag = 'user-tag';`,
    `  const hasClass = 42;`,
    `  const nested = nw.first('button.save', nw.first('form.box', doc));`,
    `  const dups = nw.select('#dup', doc);`,
    `  const secondDup = nw.first('span#dup', doc);`,
    `  const unicode = nw.first('.café, .\\\\31 23', doc);`,
    `  const hasFallback = nw.select('div:has(> span)', doc);`,
    `  return { tag, hasClass, nested, dups, secondDup, unicode, hasFallback };`,
    `}`,
  ].join('\n')

  const res = transformAotSource(source, 'src/widget.js', {
    runtimeImport: runtimeUrl,
  })
  expect(res).not.toBeNull()
  expect(res!.transformed).toBe(5)
  // Unsupported :has() must remain untouched as a runtime fallback instead of crashing.
  expect(res!.code).toContain(`nw.select('div:has(> span)', doc)`)
  // Runtime helpers must be aliased so user `const tag` / `const hasClass` never collide.
  expect(res!.code).toContain('tag as __nw_rt_tag')
  expect(res!.code).toContain('hasClass as __nw_rt_hasClass')

  // Actually execute the transformed ESM module against JSDOM!
  const modUrl = `data:text/javascript;base64,${Buffer.from(res!.code).toString('base64')}`
  const mod = (await import(modUrl)) as {
    run: (
      doc: Document,
      nw: { select: (s: string, d: Document) => string },
    ) => {
      tag: string
      hasClass: number
      nested: Element | null
      dups: Element[]
      secondDup: Element | null
      unicode: Element | null
      hasFallback: string
    }
  }
  const dom = new JSDOM(`<!doctype html><html><body>
    <form class="box"><button class="save">Save</button></form>
    <div id="dup">D1</div>
    <span id="dup">S2</span>
    <p class="café">Coffee</p>
  </body></html>`)
  const doc = dom.window.document
  const out = mod.run(doc, { select: s => `fallback:${s}` })
  expect(out.tag).toBe('user-tag')
  expect(out.hasClass).toBe(42)
  expect(out.nested?.textContent).toBe('Save')
  expect(out.dups.length).toBe(2)
  expect(out.secondDup?.tagName).toBe('SPAN')
  expect(out.unicode?.textContent).toBe('Coffee')
  expect(out.hasFallback).toBe('fallback:div:has(> span)')

  // 2. TypeScript source files (.ts) with type annotations transform cleanly.
  const tsRes = transformAotSource(
    `export function findBtn(doc: Document): Element | null { return nw.first('button.cta', doc) }`,
    'src/typed.ts',
  )
  expect(tsRes).not.toBeNull()
  expect(tsRes!.transformed).toBe(1)
  expect(tsRes!.code).toContain('__nw_rt_first(doc,__nw_aot_0,2,"cta")')

  // 3. Auto mode preserves mixed-case SVG/XML tag matching.
  const svgCompiled = compileSelectorAot('linearGradient', { mode: 'auto' })
  expect(svgCompiled.code).toContain('"linearGradient"')
  expect(svgCompiled.seedVal).toBe('linearGradient')

  // 4. Genuine CSS syntax errors still throw SyntaxError.
  expect(() =>
    transformAotSource(`nw.first('div >', doc)`, 'src/bad.js'),
  ).toThrow(SyntaxError)
})
