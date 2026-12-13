import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { onTestFinished, test } from 'vitest'
import factory from '../../../../../dist/nwsapi.js'

function createDom(html: string) {
  const dom = new JSDOM(html)
  onTestFinished(() => dom.window.close())
  const nw = factory(dom.window)
  return { dom, doc: dom.window.document, nw }
}

function buildCardsHtml(count: number): string {
  let cards = ''
  for (let i = 0; i < count; i++) {
    cards +=
      `<article id="c${i}" class="card${i % 3 === 0 ? ' hot' : ''}" data-k="${i % 4}" data-tag="${i % 2 === 0 ? 'Alpha' : 'alpha'}">` +
      `<header><h3>T${i}</h3><span class="badge">b</span></header>` +
      `<p class="copy">text</p>` +
      `<footer><button class="btn primary">Go</button></footer>` +
      `</article>`
  }
  return `<!doctype html><main id="app"><section id="grid" class="grid">${cards}</section></main>`
}

test('Wave 13.1 & 15.1: tail-remove, coalesced append, form flags, and fast count cache stay in parity', () => {
  const { doc, nw } = createDom(buildCardsHtml(30))
  nw.configure({ DOM_HOOKS: true })
  const grid = doc.getElementById('grid')!
  const selectors = [
    'article.card',
    'article.card.hot',
    'article[data-k="1"]',
    'article:nth-child(odd)',
    'article:nth-last-child(odd)',
    'article:has(> header > span.badge)',
    'section:has(.badge) > article.hot',
    'button:enabled',
  ]
  const verify = (label: string) => {
    for (const sel of selectors) {
      const expected = Array.from(doc.querySelectorAll(sel))
      assert.deepEqual(nw.select(sel, doc), expected, `${label} select ${sel}`)
      assert.equal(nw.count(sel, doc), expected.length, `${label} count ${sel}`)
      assert.equal(
        nw.count(sel, doc),
        expected.length,
        `${label} count2 ${sel}`,
      )
    }
  }
  verify('init')

  // Tail remove only (dirtyTailCut O(1) path)
  grid.lastElementChild!.remove()
  grid.lastElementChild!.remove()
  verify('after-tail-remove')

  // Coalesced tail remove + tail append in same tick
  grid.lastElementChild!.remove()
  const added = doc.createElement('article')
  added.className = 'card hot'
  added.setAttribute('data-k', '1')
  added.innerHTML =
    '<header><h3>New</h3><span class="badge">b</span></header><footer><button class="btn primary">Go</button></footer>'
  grid.appendChild(added)
  verify('after-coalesced-tail')

  // Pure tail append (non-form leaf + subtree)
  const leaf = doc.createElement('div')
  leaf.className = 'note'
  grid.appendChild(leaf)
  verify('after-non-form-leaf')

  // Subject-only class toggle + ancestor-matching class toggle
  const first = grid.firstElementChild!
  first.classList.toggle('hot')
  first.setAttribute('data-k', '1')
  verify('after-attr-class-toggle')
})

test('Wave 15.1: Euler single-slot remove and immediate slot reuse preserve exact order', () => {
  const { doc, nw } = createDom(buildCardsHtml(24))
  nw.configure({ DOM_HOOKS: true })
  const grid = doc.getElementById('grid')!
  const selectors = [
    'article.card',
    'article.card.hot',
    'section.grid > article.card',
    'article[data-k="2"]',
  ]
  const verify = (step: number) => {
    for (const sel of selectors) {
      const expected = Array.from(doc.querySelectorAll(sel))
      assert.deepEqual(nw.select(sel, doc), expected, `step=${step} sel=${sel}`)
    }
  }
  verify(0)

  // Mid-tree single-leaf inserts & removes trigger Euler mode and reuse freed slots
  for (let i = 1; i <= 20; i++) {
    const ref = grid.children[Math.min(5, grid.children.length - 1)]!
    const el = doc.createElement('article')
    el.id = `mid-${i}`
    el.className = i % 2 === 0 ? 'card hot' : 'card'
    el.setAttribute('data-k', '2')
    grid.insertBefore(el, ref)
    verify(i * 2 - 1)
    // Remove the just-inserted single leaf to exercise eager Euler remove + slot free
    el.remove()
    verify(i * 2)
  }
})

test('Wave 15.2: distill readonly, SelectorSet classGens, explain liveCount, and hook-ring watch', async () => {
  const { doc, nw } = createDom(buildCardsHtml(20))
  nw.configure({ DOM_HOOKS: true })

  // distill({ readonly: true }) returns cached object until DOM mutates
  const d1 = nw.distill(doc, { readonly: true })
  const d2 = nw.distill(doc, { readonly: true })
  assert.strictEqual(d1, d2)
  assert.ok(d1.elements.length > 0)

  // SelectorSet unrelated-class mutation keeps cache valid and accurate
  const set = nw.compileSet(['article.hot', 'button.primary'])
  const m1 = set.matchAll(doc)
  assert.equal(
    m1.matches[0]!.length,
    doc.querySelectorAll('article.hot').length,
  )
  doc.getElementById('c1')!.classList.add('unrelated-flag')
  const m2 = set.matchAll(doc)
  assert.equal(
    m2.matches[0]!.length,
    doc.querySelectorAll('article.hot').length,
  )
  doc.getElementById('c1')!.classList.add('hot')
  const m3 = set.matchAll(doc)
  assert.equal(
    m3.matches[0]!.length,
    doc.querySelectorAll('article.hot').length,
  )

  // distill readonly invalidates after DOM mutation
  const d3 = nw.distill(doc, { readonly: true })
  assert.notStrictEqual(d3, d1)

  // Hook-ring-driven watch delivers added/removed via microtask
  const events: Array<{ added: number; removed: number }> = []
  const handle = nw.watch(
    'article.hot',
    ev => {
      events.push({ added: ev.added.length, removed: ev.removed.length })
    },
    doc,
  )
  const grid = doc.getElementById('grid')!
  const inserted = doc.createElement('article')
  inserted.className = 'card hot'
  grid.insertBefore(inserted, grid.children[3]!)
  await Promise.resolve()
  await Promise.resolve()
  assert.ok(events.length >= 1, 'watch should flush via hook-ring microtask')
  assert.equal(events[events.length - 1]!.added, 1)

  inserted.remove()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(events[events.length - 1]!.removed, 1)
  handle.disconnect()

  // explain reports accurate matchCount matching live DOM
  const info = nw.explain('article.hot', doc)
  assert.equal(info.matchCount, doc.querySelectorAll('article.hot').length)
})

test('Wave 15.3: matchSoa and expanded SoA selector grammar parity', () => {
  const { doc, nw } = createDom(
    '<!doctype html><main id="app"><section id="grid">' +
      '<div id="dup" class="box a" data-tag="Alpha" data-role="nav"><span class="x">1</span><em class="y">2</em></div>' +
      '<div id="dup" class="box b" data-tag="alpha" data-role="main"><p class="only">3</p></div>' +
      '<article class="box c" data-tag="Beta"><a href="/1">link</a></article>' +
      '<div class="box d" data-tag="ALPHA"><b>4</b><i>5</i></div>' +
      '</section></main>',
  )
  const selectors = [
    ':root',
    'html:root',
    'div:not(.a, [data-role="main"])',
    'div:not(article, .b, [data-role])',
    '[data-tag="alpha" i]',
    '[data-tag="alpha" s]',
    '[data-tag="Alpha" s]',
    'section > div:nth-of-type(2n+1)',
    'section > div:nth-last-of-type(1)',
    'section > div:first-of-type',
    'section > div:last-of-type',
    'p:only-of-type',
    'div:has(> span.x, > p.only)',
    ':is(div, :where(article, span.x))',
    '#dup',
  ]

  // Warm SoA snapshot
  assert.ok(nw.select('div', doc).length > 0)

  const allEls = Array.from(doc.querySelectorAll('*'))
  for (const sel of selectors) {
    const expected = Array.from(doc.querySelectorAll(sel))
    const actual = nw.select(sel, doc)
    assert.deepEqual(actual, expected, `select ${sel}`)
    for (const el of allEls) {
      assert.equal(
        nw.match(sel, el),
        el.matches(sel),
        `match(${sel}) on <${el.tagName} class="${el.className}">`,
      )
    }
  }

  // Detached element must still work accurately via fallback
  const detached = doc.createElement('div')
  detached.className = 'box a'
  detached.setAttribute('data-tag', 'Alpha')
  assert.equal(nw.match('div.box.a[data-tag="alpha" i]', detached), true)
  assert.equal(nw.match(':root', detached), false)
})

test('Wave 15.1/15.3: splice evicts plans with unknown negated class/tag or ancestor tag', () => {
  const mkItems = (n: number): string =>
    Array.from(
      { length: n },
      (_, i) => `<div class="card" id="c${i}"><span id="s${i}">x</span></div>`,
    ).join('')

  // Tail splice case
  {
    const { doc, nw } = createDom(
      `<!doctype html><div id="root">${mkItems(40)}</div>`,
    )
    const root = doc.getElementById('root')!
    for (let i = 0; i < 6; i++) {
      nw.select('body', doc)
    }
    assert.equal(nw.select('span:not(.ghost)', doc).length, 40)
    assert.equal(nw.select('.card:not(aside)', doc).length, 40)
    assert.equal(nw.select('article div', doc).length, 0)

    // Non-matching elements intern `.ghost`, `aside`, `article` first
    const dGhost = doc.createElement('div')
    dGhost.className = 'ghost'
    root.appendChild(dGhost)
    const asidePlain = doc.createElement('aside')
    root.appendChild(asidePlain)
    const art = doc.createElement('article')
    root.appendChild(art)

    // Matching subjects follow (newTagInterned/newClassInterned are now false!)
    const badSpan = doc.createElement('span')
    badSpan.className = 'ghost'
    badSpan.id = 'bad-span'
    root.appendChild(badSpan)

    const badAside = doc.createElement('aside')
    badAside.className = 'card'
    badAside.id = 'bad-aside'
    root.appendChild(badAside)

    const goodDiv = doc.createElement('div')
    goodDiv.id = 'good-div'
    art.appendChild(goodDiv)

    assert.deepEqual(
      nw.select('span:not(.ghost)', doc),
      Array.from(doc.querySelectorAll('span:not(.ghost)')),
    )
    assert.deepEqual(
      nw.select('.card:not(aside)', doc),
      Array.from(doc.querySelectorAll('.card:not(aside)')),
    )
    assert.deepEqual(
      nw.select('article div', doc),
      Array.from(doc.querySelectorAll('article div')),
    )
  }

  // Euler mid-tree splice case
  {
    const { doc, nw } = createDom(
      `<!doctype html><div id="root">${mkItems(40)}</div>`,
    )
    const root = doc.getElementById('root')!
    for (let i = 0; i < 6; i++) {
      nw.select('body', doc)
    }
    // Enter Euler mode first
    doc.getElementById('c5')!.remove()
    assert.equal(nw.select('span:not(.ghost)', doc).length, 39)
    assert.equal(nw.select('.card:not(aside)', doc).length, 39)
    assert.equal(nw.select('article div', doc).length, 0)

    const dGhost = doc.createElement('div')
    dGhost.className = 'ghost'
    root.insertBefore(dGhost, doc.getElementById('c10')!)
    const asidePlain = doc.createElement('aside')
    root.insertBefore(asidePlain, doc.getElementById('c15')!)
    const art = doc.createElement('article')
    root.insertBefore(art, doc.getElementById('c20')!)

    const badSpan = doc.createElement('span')
    badSpan.className = 'ghost'
    root.insertBefore(badSpan, doc.getElementById('c25')!)
    const badAside = doc.createElement('aside')
    badAside.className = 'card'
    root.insertBefore(badAside, doc.getElementById('c30')!)
    const goodDiv = doc.createElement('div')
    art.appendChild(goodDiv)

    assert.deepEqual(
      nw.select('span:not(.ghost)', doc),
      Array.from(doc.querySelectorAll('span:not(.ghost)')),
    )
    assert.deepEqual(
      nw.select('.card:not(aside)', doc),
      Array.from(doc.querySelectorAll('.card:not(aside)')),
    )
    assert.deepEqual(
      nw.select('article div', doc),
      Array.from(doc.querySelectorAll('article div')),
    )
  }
})
