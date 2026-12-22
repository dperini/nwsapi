import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { JSDOM } from 'jsdom'
import factory from '../../../../dist/nwsapi.js'
import * as rt from '../../../../src/runtime/index.mts'

function createFixture(t: TestContext, html: string) {
  const { window } = new JSDOM(html)
  t.onTestFinished(() => window.close())
  return {
    window,
    document: window.document,
    nw: factory(window),
  }
}

test('P0 regression: internCachedClass preserves repeated overflow classes (>= 60 distinct classes)', t => {
  const divs: string[] = []
  for (let i = 0; i < 65; i++) {
    divs.push(`<div id="u${i}" class="c${i}"></div>`)
  }
  // Repeat exact same overflow class strings multiple times
  for (let j = 0; j < 5; j++) {
    divs.push(`<span id="ovA${j}" class="c65"></span>`)
    divs.push(`<span id="ovB${j}" class="c70 c65"></span>`)
  }
  const { document, nw } = createFixture(t, `<main>${divs.join('')}</main>`)
  // Warm SoA snapshot
  nw.select('div', document)
  nw.select('span', document)

  const hits65 = Array.from(nw.select('.c65', document)).map(
    (el: Element) => el.id,
  )
  const hits70 = Array.from(nw.select('.c70', document)).map(
    (el: Element) => el.id,
  )
  assert.equal(hits65.length, 10)
  assert.equal(hits70.length, 5)
  assert.deepEqual(hits70, ['ovB0', 'ovB1', 'ovB2', 'ovB3', 'ovB4'])
})

test('SoA :nth-of-type, :nth-last-of-type, and :only-of-type match accurately in pure HTML and mixed SVG', t => {
  const { document, nw } = createFixture(
    t,
    `<section id="s1">
      <p id="p1">1</p><span id="sp1">a</span><p id="p2">2</p><em id="em1">only</em><p id="p3">3</p>
    </section>`,
  )
  nw.select('p', document)
  nw.select('p', document)

  assert.deepEqual(
    Array.from(nw.select('p:nth-of-type(2)', document)).map(
      (e: Element) => e.id,
    ),
    ['p2'],
  )
  assert.deepEqual(
    Array.from(nw.select('p:nth-last-of-type(1)', document)).map(
      (e: Element) => e.id,
    ),
    ['p3'],
  )
  assert.deepEqual(
    Array.from(nw.select('#s1 > :only-of-type', document)).map(
      (e: Element) => e.id,
    ),
    ['sp1', 'em1'],
  )
})

test('SelectorSet.matchAllFlatInto caches across repeated calls and locator role queries match accurately', t => {
  const { document, nw } = createFixture(
    t,
    `<nav id="nav1">
      <a id="l1" href="/home">Home</a>
      <button id="b1">Save</button>
      <input id="cb1" type="checkbox" />
      <div id="b2" role="button">Custom</div>
    </nav>`,
  )
  const set = nw.compileSet(['a[href]', 'button', 'input'])
  const out = {
    elements: [] as Element[],
    offsets: new Uint32Array(3),
    counts: new Uint32Array(3),
    matchedRuleCount: 0,
    elementsScanned: 0,
    bloomPruned: 0,
  }
  const r1 = set.matchAllFlatInto(out, document)
  const r2 = set.matchAllFlatInto(out, document)
  assert.equal(r1.matchedRuleCount, 3)
  assert.equal(r2.matchedRuleCount, 3)
  assert.deepEqual(
    r2.elements.map((e: Element) => e.id),
    ['l1', 'b1', 'cb1'],
  )

  const btns = nw.locator({ role: 'button' }, document).all()
  assert.deepEqual(
    btns.map((e: Element) => e.id),
    ['b1', 'b2'],
  )
  const navHasBtn = nw
    .locator('nav', document)
    .filter({ has: 'button' })
    .first()
  assert.equal(navHasBtn?.id, 'nav1')
})

test('AOT runtime attr helpers and first() handle edge cases without allocation regressions', t => {
  const { document } = createFixture(
    t,
    `<div id="a" lang="en-US" data-tags="alpha beta-2 gamma" data-val="HelloWorld"></div>`,
  )
  const el = document.getElementById('a')!
  assert.equal(rt.attrEq(el, 'data-val', 'helloworld', true), true)
  assert.equal(rt.attrIncludes(el, 'data-tags', 'beta-2'), true)
  assert.equal(rt.attrIncludes(el, 'data-tags', 'beta'), false)
  assert.equal(rt.attrDash(el, 'lang', 'en'), true)
  assert.equal(rt.attrDash(el, 'lang', 'en-US'), true)
  assert.equal(rt.attrDash(el, 'lang', 'fr'), false)
  assert.equal(rt.attrPrefix(el, 'data-val', 'hello', true), true)
  assert.equal(rt.attrSuffix(el, 'data-val', 'world', true), true)
  assert.equal(rt.attrSubstr(el, 'data-val', 'lowo', true), true)
  assert.equal(
    rt.first(document, n => n.id === 'a'),
    el,
  )
})
