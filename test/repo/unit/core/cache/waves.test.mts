import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { test } from 'vitest'
import factory from '../../../../../dist/nwsapi.js'

function makeHtml(cards: number): string {
  const parts: string[] = [
    '<!doctype html><html><body><section id="grid" class="grid">',
  ]
  for (let i = 0; i < cards; i++) {
    const feat = i % 3 === 0 ? ' featured' : ''
    const status = i % 2 === 0 ? 'open' : 'closed'
    parts.push(
      `<article id="a${i}" class="card${feat}" data-status="${status}">` +
        `<div class="inner"><button id="b${i}" class="btn-primary">Go ${i}</button></div>` +
        `</article>`,
    )
  }
  parts.push(
    '</section><footer id="foot"><span id="f0">end</span></footer></body></html>',
  )
  return parts.join('')
}

test('Waves 4-6: selective eviction, bitset mode, mixed combinators, splice log, batch, distill, watch, and DOM_HOOKS', () => {
  const dom = new JSDOM(makeHtml(80))
  const doc = dom.window.document
  const nw = factory(dom.window)

  // Warm SoA snapshot
  assert.equal(nw.select('article.card', doc).length, 80)
  assert.equal(nw.select('article.card', doc).length, 80)

  // Dense bitset-of-32 multi-predicate select + zero-alloc count
  assert.equal(nw.count('article.card.featured', doc), 27)
  assert.equal(nw.select('article.card.featured', doc).length, 27)
  assert.equal(nw.count('article.card.featured[data-status="open"]', doc), 14)
  assert.equal(nw.count('article.card:not(.featured)', doc), 53)
  assert.equal(nw.first('article.card.featured', doc)?.id, 'a0')

  // Mixed combinator fast chain (combs = [1, 0])
  assert.equal(
    nw.select('section.grid > article.featured button.btn-primary', doc).length,
    27,
  )
  assert.equal(
    nw.first('section.grid > article.featured button.btn-primary', doc)?.id,
    'b0',
  )

  // Empty non-rightmost step pruning for sibling combinators
  assert.equal(nw.select('article.never-matches ~ article.card', doc).length, 0)
  // Newly interned class must invalidate previously-empty .never-matches plan
  doc.getElementById('a0')!.classList.add('never-matches')
  assert.equal(
    nw.select('article.never-matches ~ article.card', doc).length,
    79,
  )
  doc.getElementById('a0')!.classList.remove('never-matches')
  assert.equal(nw.select('article.never-matches ~ article.card', doc).length, 0)

  // Element-rooted first() cache + invalidation
  const grid = doc.getElementById('grid')!
  assert.equal(nw.first('article.featured', grid)?.id, 'a0')
  assert.equal(nw.first('article.featured', grid)?.id, 'a0')
  doc.getElementById('a0')!.classList.remove('featured')
  assert.equal(nw.first('article.featured', grid)?.id, 'a3')
  doc.getElementById('a0')!.classList.add('featured')
  assert.equal(nw.first('article.featured', grid)?.id, 'a0')

  // Mid-tree splice-offset log (> 8 consecutive mid-tree inserts/removes)
  for (let i = 0; i < 12; i++) {
    const added = doc.createElement('article')
    added.id = `mid-${i}`
    added.className = 'card featured'
    grid.insertBefore(added, doc.getElementById('a10')!)
    assert.equal(nw.count('article.card.featured', doc), 28)
    assert.equal(nw.first(`#mid-${i}`, doc), added)
    added.remove()
    assert.equal(nw.count('article.card.featured', doc), 27)
  }

  // Tail append/remove preserving buckets
  const foot = doc.getElementById('foot')!
  const tailEl = doc.createElement('span')
  tailEl.id = 'tail-new'
  tailEl.className = 'card'
  foot.appendChild(tailEl)
  assert.equal(nw.count('.card', doc), 81)
  tailEl.remove()
  assert.equal(nw.count('.card', doc), 80)

  // Frozen batch() zero-DOM fast path
  const batchCounts = nw.batch(doc, q => {
    const c1 = q.count('article.card')
    const c2 = q.count('article.card')
    const f1 = q.first('article.featured')?.id
    const r1 = q.selectReadonly('article.card.featured').length
    const cElem = q.count('article.featured', grid)
    return { c1, c2, f1, r1, cElem }
  })
  assert.deepEqual(batchCounts, {
    c1: 80,
    c2: 80,
    f1: 'a0',
    r1: 27,
    cElem: 27,
  })

  // distill() + minimalSelector() SoA verifier
  const distilled = nw.distill(doc, { interactiveOnly: true, maxElements: 20 })
  assert.equal(distilled.distilledCount, 20)
  for (const item of distilled.elements) {
    const hits = nw.select(item.selector, doc)
    assert.equal(hits.length, 1, `selector ${item.selector} should be unique`)
  }

  // watch() skips unrelated class toggles in O(1) and diffs accurately
  const seen: number[] = []
  const handle = nw.watch(
    'article.featured',
    change => {
      seen.push(change.matches.length)
    },
    doc,
  )
  doc.getElementById('a1')!.classList.add('unrelated-cls')
  handle.flush()
  assert.equal(handle.stats().skipped >= 1, true)
  assert.deepEqual(seen, [])
  doc.getElementById('a1')!.classList.add('featured')
  handle.flush()
  assert.deepEqual(seen, [28])
  doc.getElementById('a1')!.classList.remove('featured')
  handle.flush()
  assert.deepEqual(seen, [28, 27])
  handle.disconnect()

  // Opt-in DOM_HOOKS: skip takeRecords() when clean, sync immediately on mutation
  nw.configure({ DOM_HOOKS: true })
  assert.equal(nw.count('article.featured', doc), 27)
  assert.equal(nw.count('article.featured', doc), 27)
  doc.getElementById('a1')!.classList.add('featured')
  assert.equal(nw.count('article.featured', doc), 28)
  assert.equal(nw.first('article.featured', doc)?.id, 'a0')
  doc.getElementById('a1')!.classList.remove('featured')
  assert.equal(nw.count('article.featured', doc), 27)
  nw.configure({ DOM_HOOKS: false })
  doc.getElementById('a1')!.classList.add('featured')
  assert.equal(nw.count('article.featured', doc), 28)
  doc.getElementById('a1')!.classList.remove('featured')
  assert.equal(nw.count('article.featured', doc), 27)
})

test('Waves 4-6 regressions: empty id attr eviction, watch reorder/escaped class, and DOM_HOOKS setters', () => {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="wrap"><span class="item">A</span><span class="item">B</span><button id="btn">Go</button></div></body></html>',
  )
  const doc = dom.window.document
  const nw = factory(dom.window)
  const wrap = doc.getElementById('wrap')!
  const spans = wrap.getElementsByTagName('span')
  const firstSpan = spans[0]!
  const btn = doc.getElementById('btn') as HTMLButtonElement

  // Warm SoA
  assert.equal(nw.select('span', doc).length, 2)
  assert.equal(nw.select('span', doc).length, 2)

  // Empty id="" attribute presence/removal must evict [id] / [id=""] / :not([id])
  assert.equal(nw.select('span[id]', doc).length, 0)
  assert.equal(nw.select('span[id=""]', doc).length, 0)
  assert.equal(nw.select('span:not([id])', doc).length, 2)
  firstSpan.setAttribute('id', '')
  assert.equal(nw.select('span[id]', doc).length, 1)
  assert.equal(nw.select('span[id=""]', doc).length, 1)
  assert.equal(nw.select('span:not([id])', doc).length, 1)
  firstSpan.removeAttribute('id')
  assert.equal(nw.select('span[id]', doc).length, 0)
  assert.equal(nw.select('span[id=""]', doc).length, 0)
  assert.equal(nw.select('span:not([id])', doc).length, 2)

  // watch() reordering an existing matched node must NOT emit spurious added/removed
  let reorderEvents = 0
  const reorderWatch = nw.watch(
    'span.item',
    () => {
      reorderEvents++
    },
    doc,
  )
  wrap.appendChild(firstSpan)
  reorderWatch.flush()
  assert.equal(reorderEvents, 0)
  reorderWatch.disconnect()

  // watch() on escaped class name (.md\:flex) must NOT drop mutations
  const escapedHits: number[] = []
  const escapedWatch = nw.watch(
    '.md\\:flex',
    change => {
      escapedHits.push(change.matches.length)
    },
    doc,
  )
  firstSpan.classList.add('md:flex')
  escapedWatch.flush()
  assert.deepEqual(escapedHits, [1])
  escapedWatch.disconnect()

  // DOM_HOOKS catches dataset, reflected setters (hidden/disabled), and replaceChildren
  nw.configure({ DOM_HOOKS: true })
  assert.equal(nw.select('[data-flag="yes"]', doc).length, 0)
  firstSpan.dataset['flag'] = 'yes'
  assert.equal(nw.select('[data-flag="yes"]', doc).length, 1)

  assert.equal(nw.select('button:disabled', doc).length, 0)
  btn.disabled = true
  assert.equal(nw.select('button:disabled', doc).length, 1)

  assert.equal(nw.select('[hidden]', doc).length, 0)
  ;(firstSpan as HTMLElement).hidden = true
  assert.equal(nw.select('[hidden]', doc).length, 1)

  const extra = doc.createElement('em')
  wrap.replaceChildren(extra)
  assert.equal(nw.select('#wrap em', doc).length, 1)
  assert.equal(nw.select('#wrap span', doc).length, 0)
  nw.configure({ DOM_HOOKS: false })
})
