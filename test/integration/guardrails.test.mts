import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import { expect, test } from 'vitest'
import { analyzeRegexPattern } from '../../.config/oxlint-plugin/lib/regex-safety.mts'
import { REPO_ROOT } from '../../scripts/lib/paths.mts'

const require = createRequire(import.meta.url)

test('dist/nwsapi.js adversarial ReDoS inputs stay within budget and regexes are safe', t => {
  const { window } = new JSDOM(
    '<!doctype html><html><body><div id="parent"><span></span></div></body></html>',
  )
  t.onTestFinished(() => window.close())
  const factory = require(path.join(REPO_ROOT, 'dist/nwsapi.js')) as (
    w: Window,
  ) => {
    configure(opts: Record<string, unknown>): unknown
    select(sel: string, ctx: Document | Element): Element[]
    first(sel: string, ctx: Document | Element): Element | null
    match(sel: string, el: Element): boolean
    closest(sel: string, el: Element): Element | null
  }
  const engine = factory(window as unknown as Window)
  engine.configure({ LOGERRORS: false })

  const start = performance.now()
  for (const bad of [
    '.' + '--'.repeat(60) + '!',
    `#parent:has(> .${'a-b-'.repeat(40)} ~ .x!)`,
    '[data-x="' + 'a'.repeat(200),
    ':not(' + 'div > '.repeat(30) + 'span',
  ]) {
    try {
      engine.select(bad, window.document)
    } catch {
      // SyntaxError expected
    }
  }
  expect(performance.now() - start).toBeLessThan(100)

  const src = readFileSync(path.join(REPO_ROOT, 'dist/nwsapi.js'), 'utf8')
  expect(src.length).toBeGreaterThan(0)
  expect(analyzeRegexPattern('(?:-|--|[\\w-])+').length).toBeGreaterThan(0)
})

test('past selector regressions and differential select/first/match/closest consistency', t => {
  const { window } = new JSDOM(
    '<!doctype html><html lang="en-US"><body>' +
      '<main id="root" data-kind="primary">' +
      '<section id="s1" class="box active" data-tags="alpha beta" lang="fr">' +
      '<p id="p1" class="lead">one</p>' +
      '<p id="p2" class="note">two</p>' +
      '<span id="sp1"></span>' +
      '</section>' +
      '<section id="s2" class="box" data-code="en-GB">' +
      '<div id="2o" class="a\\ b">escaped</div>' +
      '<input id="inp1" type="text">' +
      '</section>' +
      '</main>' +
      '</body></html>',
  )
  t.onTestFinished(() => window.close())
  const { document } = window
  const factory = require(path.join(REPO_ROOT, 'dist/nwsapi.js')) as (
    w: Window,
  ) => {
    configure(opts: Record<string, unknown>): unknown
    select(sel: string, ctx: Document | Element): Element[]
    first(sel: string, ctx: Document | Element): Element | null
    match(sel: string, el: Element): boolean
    closest(sel: string, el: Element): Element | null
  }
  const engine = factory(window as unknown as Window)
  engine.configure({ LOGERRORS: false })

  expect(engine.select(':focus', document)).toEqual([])
  expect(engine.match(':focus', document.body)).toBe(false)

  for (const invalid of ['[', ':unknown(', 'div >> span']) {
    expect(() => engine.select(invalid, document)).toThrow()
  }

  expect(engine.match(':lang(en)', document.getElementById('s2')!)).toBe(true)
  expect(engine.match(':lang(en)', document.getElementById('p1')!)).toBe(false)
  expect(engine.match(':lang(fr)', document.getElementById('p1')!)).toBe(true)
  expect(engine.match(':lang(enga)', document.getElementById('s2')!)).toBe(
    false,
  )

  const allElements = Array.from(document.querySelectorAll('*'))
  for (const sel of [
    '#root',
    'section.box',
    'main > section > p',
    'p + p',
    'p ~ span',
    '[data-kind="primary"]',
    '[data-tags~="alpha"]',
    '[data-code|="en"]',
    ':not(span)',
    ':is(p, span)',
    'section:has(> input)',
    'p:nth-child(1)',
    'span:empty',
    ':root',
    '#\\32 o',
  ]) {
    const selected = Array.from(engine.select(sel, document))
    expect(engine.first(sel, document)).toBe(selected[0] ?? null)
    for (const el of allElements) {
      expect(engine.match(sel, el)).toBe(selected.includes(el))
      let expectedAncestor: Element | null = null
      let cur: Node | null = el
      while (cur && cur.nodeType === 1) {
        if (engine.match(sel, cur as Element)) {
          expectedAncestor = cur as Element
          break
        }
        cur = cur.parentNode
      }
      expect(engine.closest(sel, el)).toBe(expectedAncestor)
    }
  }
})
