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

test('Wave 8 regression: multi-arm selector with pruned empty arm evicts instead of delta-patching stale arm set', () => {
  const dom = new JSDOM(makeHtml(40))
  const doc = dom.window.document
  const nw = factory(dom.window)
  const a1 = doc.getElementById('a1')!

  // Warm snapshot
  nw.select('article', doc)
  nw.select('article', doc)

  // Arm 1 (`[data-rare="hit"] .btn-primary`) is pruned at build time because 0 nodes match `[data-rare="hit"]`
  assert.equal(
    nw.select(
      '[data-rare="hit"] .btn-primary, [data-status="open"] .btn-primary',
      doc,
    ).length,
    20,
  )

  // Mutating `a1` (data-status="closed") activates the previously pruned arm
  a1.setAttribute('data-rare', 'hit')
  assert.equal(
    nw.select(
      '[data-rare="hit"] .btn-primary, [data-status="open"] .btn-primary',
      doc,
    ).length,
    21,
  )
})

test('Wave 7 regression: tail insert capacity growth resizes attr byExactBitset words', () => {
  const dom = new JSDOM(makeHtml(18))
  const doc = dom.window.document
  const nw = factory(dom.window)
  const grid = doc.getElementById('grid')!

  // Warm snapshot and materialize exact-attr bitset mode (>= 64 nodes)
  assert.equal(nw.select('article.card[data-status="open"]', doc).length, 9)
  assert.equal(nw.select('article.card[data-status="open"]', doc).length, 9)
  assert.equal(nw.count('article.card[data-status="open"]', doc), 9)

  // Append enough elements to exceed initial snap.capacity bitset word count
  const added: Element[] = []
  for (let i = 0; i < 40; i++) {
    const el = doc.createElement('article')
    el.className = 'card'
    el.setAttribute('data-status', i % 2 === 0 ? 'open' : 'closed')
    grid.appendChild(el)
    added.push(el)
  }
  assert.equal(nw.count('article.card[data-status="open"]', doc), 29)

  // Flip high-index appended element from closed -> open
  added[39]!.setAttribute('data-status', 'open')
  assert.equal(nw.count('article.card[data-status="open"]', doc), 30)
})

test('Wave 9 regression: MO-free DOM_HOOKS catches fieldset.disabled, details.open, slot, option.selected, input.checked, and CharacterData.data', () => {
  const dom = new JSDOM(
    '<!doctype html><html><body>' +
      '<fieldset id="fs"><input id="inp" type="checkbox"></fieldset>' +
      '<details id="det"><summary>s</summary></details>' +
      '<div id="slotted"></div>' +
      '<div id="txt">hello</div>' +
      '<select id="sel"><option id="o1">1</option><option id="o2">2</option></select>' +
      '</body></html>',
  )
  const doc = dom.window.document
  const nw = factory(dom.window)
  nw.configure({ DOM_HOOKS: true })

  const fs = doc.getElementById('fs') as HTMLFieldSetElement
  const inp = doc.getElementById('inp') as HTMLInputElement
  const det = doc.getElementById('det') as HTMLDetailsElement
  const slotted = doc.getElementById('slotted')!
  const txtDiv = doc.getElementById('txt')!
  const o2 = doc.getElementById('o2') as HTMLOptionElement

  // Warm snapshot
  assert.equal(nw.count('fieldset[disabled]', doc), 0)
  assert.equal(nw.count('input:disabled', doc), 0)
  assert.equal(nw.count('input:checked', doc), 0)
  assert.equal(nw.count('details[open]', doc), 0)
  assert.equal(nw.count('[slot="header"]', doc), 0)
  assert.equal(nw.count('#txt:empty', doc), 0)
  assert.equal(nw.count('option:checked', doc), 1)

  fs.disabled = true
  assert.equal(nw.count('fieldset[disabled]', doc), 1)
  assert.equal(nw.count('input:disabled', doc), 1)

  inp.checked = true
  assert.equal(nw.count('input:checked', doc), 1)

  det.open = true
  assert.equal(nw.count('details[open]', doc), 1)

  slotted.slot = 'header'
  assert.equal(nw.count('[slot="header"]', doc), 1)

  ;(txtDiv.firstChild as Text).data = 'updated'
  assert.equal(txtDiv.textContent, 'updated')
  txtDiv.removeChild(txtDiv.firstChild!)
  assert.equal(nw.count('#txt:empty', doc), 1)

  o2.selected = true
  assert.equal(nw.first('option:checked', doc), o2)

  nw.configure({ DOM_HOOKS: false })
})
