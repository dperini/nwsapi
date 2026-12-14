import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { JSDOM } from 'jsdom'
import factory from '../../../dist/nwsapi.js'

function createFixture(t: TestContext) {
  const { window } = new JSDOM(`
    <main id="app" class="shell">
      <nav class="nav"><a id="home" class="link active" href="/">Home</a></nav>
      <section class="cards">
        <article id="c1" class="card featured" data-kind="hero">
          <h2 class="title">Hero</h2>
          <button id="cta" class="btn primary">Go</button>
        </article>
        <article id="c2" class="card">
          <h2 class="title">Normal</h2>
          <button id="sec" class="btn">More</button>
        </article>
      </section>
    </main>
  `)
  t.onTestFinished(() => window.close())
  return {
    document: window.document,
    nw: factory(window),
  }
}

test('SelectorSet.matchAll matches every rule identically to individual select() calls', t => {
  const { document, nw } = createFixture(t)
  const selectors = [
    '#cta',
    '.card',
    'button.btn.primary',
    'section.cards > article.featured h2.title',
    'nav.nav a.active[href="/"]',
    'article:has(> button.primary)',
    ':where(.card, .nav) > *',
    'footer .missing',
    '[data-kind="hero"]',
  ]
  const set = nw.compileSet(selectors)
  assert.equal(set.size, selectors.length)

  const res = set.matchAll(document)
  assert.equal(res.matches.length, selectors.length)
  assert.ok(res.elementsScanned > 0)
  assert.ok(res.bloomPruned > 0)

  for (let i = 0; i < selectors.length; i++) {
    const expected = Array.from(nw.select(selectors[i]!, document))
    assert.deepEqual(
      res.matches[i],
      expected,
      `Mismatch for rule ${i}: ${selectors[i]}`,
    )
  }
})

test('SelectorSet.matchElement and cascade() order rules by CSS4 specificity then source order', t => {
  const { document, nw } = createFixture(t)
  const rules = [
    '#cta', // [1,0,0]
    ':where(button.btn.primary)', // [0,0,0]
    'button', // [0,0,1]
    '.btn', // [0,1,0]
    'button.btn', // [0,1,1]
    'section .btn.primary', // [0,2,1]
    '.primary', // [0,1,0] (later source order than .btn)
  ]
  const set = nw.compileSet(rules)
  const cta = document.getElementById('cta')!

  assert.deepEqual(set.matchElement(cta), [0, 1, 2, 3, 4, 5, 6])

  const cascade = set.cascade(cta)
  assert.deepEqual(
    cascade.map(c => c.index),
    [1, 2, 3, 6, 4, 5, 0],
  )
  assert.deepEqual(cascade[0]!.specificity, [0, 0, 0])
  assert.deepEqual(cascade[cascade.length - 1]!.specificity, [1, 0, 0])
})

test('SelectorSet granular invalidation skips unrelated attribute edits and updates on watched edits', t => {
  const { document, nw } = createFixture(t)
  const set = nw.compileSet([
    '.card',
    'button.btn.primary',
    '[data-kind="hero"]',
  ])
  const first = set.matchAll(document)
  assert.equal(first.matches[2]!.length, 1)

  // Unrelated attribute mutation must not alter results
  const cta = document.getElementById('cta')!
  cta.setAttribute('data-bust', '1')
  const second = set.matchAll(document)
  assert.deepEqual(
    second.matches.map(g => g.map(e => e.id)),
    first.matches.map(g => g.map(e => e.id)),
  )

  // Watched attribute mutation immediately invalidates and reflects new match
  document.getElementById('c2')!.setAttribute('data-kind', 'hero')
  const third = set.matchAll(document)
  assert.deepEqual(
    third.matches[2]!.map(e => e.id),
    ['c1', 'c2'],
  )
})

test('SelectorSet reflects text-node :empty edits and live JS :checked property mutations', t => {
  const { window } = new JSDOM(`<!doctype html>
    <div id="empty-box"></div>
    <input id="cb" type="checkbox">
  `)
  t.onTestFinished(() => window.close())
  const doc = window.document
  const nw = factory(window)

  const emptySet = nw.compileSet(['div:empty'])
  assert.equal(emptySet.matchAll(doc).matches[0]!.length, 1)
  doc.getElementById('empty-box')!.textContent = 'now filled'
  assert.equal(emptySet.matchAll(doc).matches[0]!.length, 0)

  const checkedSet = nw.compileSet(['input:checked'])
  assert.equal(checkedSet.matchAll(doc).matches[0]!.length, 0)
  ;(doc.getElementById('cb') as HTMLInputElement).checked = true
  assert.equal(checkedSet.matchAll(doc).matches[0]!.length, 1)
})

test('SelectorSet.matchAllFlat returns flat typed-offset/count view matching matchAll', () => {
  const { window } = new JSDOM(
    '<main><p class="a">1</p><p class="a b">2</p><span class="b">3</span></main>',
  )
  const doc = window.document
  const nw = factory({ document: doc })
  const set = nw.compileSet(['p.a', '.b', 'div.missing'])
  const all = set.matchAll(doc)
  const flat = set.matchAllFlat(doc)

  assert.equal(flat.matchedRuleCount, all.matchedRuleCount)
  assert.equal(flat.offsets.length, 3)
  assert.equal(flat.counts.length, 3)
  assert.deepEqual(Array.from(flat.counts), [2, 2, 0])
  assert.deepEqual(
    flat.elements
      .slice(
        flat.offsets[0] ?? 0,
        (flat.offsets[0] ?? 0) + (flat.counts[0] ?? 0),
      )
      .map(el => el.textContent),
    ['1', '2'],
  )
  assert.deepEqual(
    flat.elements
      .slice(
        flat.offsets[1] ?? 0,
        (flat.offsets[1] ?? 0) + (flat.counts[1] ?? 0),
      )
      .map(el => el.textContent),
    ['2', '3'],
  )
})
