import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { JSDOM } from 'jsdom'
import factory from '../../../dist/nwsapi.js'

function createFixture(t: TestContext, html: string) {
  const { window } = new JSDOM(html)
  t.onTestFinished(() => window.close())
  return {
    window,
    document: window.document,
    nw: factory(window),
  }
}

test('incremental SoA patches childList inserts and removals accurately', t => {
  const { document, nw } = createFixture(
    t,
    `<main id="app">
      <ul class="list">
        <li id="i1" class="item">One</li>
        <li id="i2" class="item">Two</li>
      </ul>
      <section class="sidebar"><p id="side-p">Side</p></section>
    </main>`,
  )

  // Warm the SoA snapshot (2 queries)
  assert.equal(nw.select('ul.list > li.item', document).length, 2)
  assert.equal(nw.select('ul.list > li.item', document).length, 2)

  // Append a new element with nested child
  const ul = document.querySelector('ul.list')!
  const li3 = document.createElement('li')
  li3.id = 'i3'
  li3.className = 'item featured'
  const badge = document.createElement('span')
  badge.id = 'b3'
  badge.className = 'badge'
  li3.appendChild(badge)
  ul.appendChild(li3)

  assert.deepEqual(
    Array.from(nw.select('ul.list > li.item', document)).map(e => e.id),
    ['i1', 'i2', 'i3'],
  )
  assert.deepEqual(
    Array.from(nw.select('main#app li.featured > span.badge', document)).map(
      e => e.id,
    ),
    ['b3'],
  )
  assert.deepEqual(
    Array.from(nw.select('li.item:nth-child(3)', document)).map(e => e.id),
    ['i3'],
  )
  assert.deepEqual(
    Array.from(nw.select('#i1 ~ li.item', document)).map(e => e.id),
    ['i2', 'i3'],
  )

  // Insert before middle element
  const liMid = document.createElement('li')
  liMid.id = 'i1b'
  liMid.className = 'item'
  ul.insertBefore(liMid, document.getElementById('i2')!)

  assert.deepEqual(
    Array.from(nw.select('ul.list > li.item', document)).map(e => e.id),
    ['i1', 'i1b', 'i2', 'i3'],
  )
  assert.deepEqual(
    Array.from(nw.select('li.item:nth-child(2)', document)).map(e => e.id),
    ['i1b'],
  )

  // Remove subtree (i3 + badge)
  ul.removeChild(li3)
  assert.deepEqual(
    Array.from(nw.select('ul.list > li.item', document)).map(e => e.id),
    ['i1', 'i1b', 'i2'],
  )
  assert.equal(nw.select('span.badge', document).length, 0)
  // Sibling section remains intact
  assert.deepEqual(
    Array.from(nw.select('section.sidebar > p', document)).map(e => e.id),
    ['side-p'],
  )
})

test('incremental SoA patches overflow classes (>32 distinct classes) in place', t => {
  const divs: string[] = []
  for (let i = 0; i < 40; i++) {
    divs.push(`<div id="d${i}" class="c${i}">Item ${i}</div>`)
  }
  const { document, nw } = createFixture(t, `<main>${divs.join('')}</main>`)

  // Warm snapshot
  assert.equal(nw.select('.c35', document).length, 1)
  assert.equal(nw.select('.c35', document).length, 1)

  // Mutate an overflow class (>= 30)
  const d0 = document.getElementById('d0')!
  d0.classList.add('c35')
  assert.deepEqual(
    Array.from(nw.select('.c35', document)).map(e => e.id),
    ['d0', 'd35'],
  )

  d0.classList.remove('c35')
  assert.deepEqual(
    Array.from(nw.select('.c35', document)).map(e => e.id),
    ['d35'],
  )

  // Add brand-new overflow class c99
  d0.classList.add('c99')
  assert.deepEqual(
    Array.from(nw.select('.c99', document)).map(e => e.id),
    ['d0'],
  )
})

test('watch() emits added/removed diffs and skips unrelated attribute edits', t => {
  const { document, nw } = createFixture(
    t,
    `<div id="root"><button id="b1" class="btn">One</button><button id="b2" class="btn">Two</button></div>`,
  )
  const events: Array<{ added: string[]; removed: string[]; total: number }> =
    []
  const handle = nw.watch(
    'button.btn.active',
    change => {
      events.push({
        added: change.added.map(e => e.id),
        removed: change.removed.map(e => e.id),
        total: change.matches.length,
      })
    },
    document,
  )

  assert.equal(handle.matches().length, 0)

  // Unrelated attribute change should be skipped in O(1)
  const b1 = document.getElementById('b1')!
  b1.setAttribute('data-tick', '1')
  handle.flush()
  assert.equal(events.length, 0)
  assert.equal(handle.stats().skipped, 1)
  assert.equal(handle.stats().evaluations, 1)

  // Relevant class change fires watcher with added=[b1]
  b1.classList.add('active')
  handle.flush()
  assert.equal(events.length, 1)
  assert.deepEqual(events[0], { added: ['b1'], removed: [], total: 1 })

  // Removing class fires watcher with removed=[b1]
  b1.classList.remove('active')
  handle.flush()
  assert.equal(events.length, 2)
  assert.deepEqual(events[1], { added: [], removed: ['b1'], total: 0 })

  // Disconnect stops further notifications
  handle.disconnect()
  b1.classList.add('active')
  handle.flush()
  assert.equal(events.length, 2)
})

test('batch(), count(), forEach(), selectReadonly() execute zero-copy and reflect post-batch edits', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><main id="app">
      <ul id="list">
        <li id="a1" class="item a">1</li>
        <li id="a2" class="item b">2</li>
        <li id="a3" class="item b">3</li>
      </ul>
    </main>`,
  )

  assert.equal(nw.count('li.item', document), 3)
  assert.equal(nw.count('li.b', document), 2)

  const visited: string[] = []
  nw.forEach(
    'li.item',
    (el, idx) => {
      visited.push(`${idx}:${el.id}`)
    },
    document,
  )
  assert.deepEqual(visited, ['0:a1', '1:a2', '2:a3'])

  const ro1 = nw.selectReadonly('li.b', document)
  const ro2 = nw.selectReadonly('li.b', document)
  assert.equal(ro1, ro2)
  assert.deepEqual(
    ro1.map(e => e.id),
    ['a2', 'a3'],
  )

  const summary = nw.batch(document, q => {
    const total = q.count('li.item')
    const firstB = q.first('li.b')?.id
    const sibs = q.select('li.a ~ li.b').map(e => e.id)
    const ids: string[] = []
    q.forEach('li.b', el => ids.push(el.id))
    return { total, firstB, sibs, ids }
  })
  assert.deepEqual(summary, {
    total: 3,
    firstB: 'a2',
    sibs: ['a2', 'a3'],
    ids: ['a2', 'a3'],
  })

  // Post-batch mutation is immediately observed on the next query / batch
  const li4 = document.createElement('li')
  li4.id = 'a4'
  li4.className = 'item b'
  document.getElementById('list')!.appendChild(li4)
  assert.equal(nw.count('li.b', document), 3)
  assert.deepEqual(
    nw.batch(q => q.select('li.a ~ li.b').map(e => e.id)),
    ['a2', 'a3', 'a4'],
  )
})

test('60-bit class bitmasks (>65 classes) and nested O(K) general-sibling (~) stay exact', t => {
  const parts: string[] = []
  for (let i = 0; i < 72; i++) {
    const extra = i === 0 ? ' seed' : i % 2 === 0 ? ' target' : ''
    parts.push(`<li id="n${i}" class="k${i}${extra}"><span>inner</span></li>`)
  }
  const { document, nw } = createFixture(
    t,
    `<!doctype html><ul id="wide">${parts.join('')}</ul>`,
  )
  // Warm snapshot
  assert.equal(nw.count('li', document), 72)
  assert.equal(nw.count('li', document), 72)

  // Fast high-word class (bits 30..59) and overflow class (>=60)
  assert.deepEqual(
    Array.from(nw.select('.k45', document)).map(e => e.id),
    ['n45'],
  )
  assert.deepEqual(
    Array.from(nw.select('.k68', document)).map(e => e.id),
    ['n68'],
  )
  const n0 = document.getElementById('n0')!
  n0.classList.add('k45', 'k68')
  assert.deepEqual(
    Array.from(nw.select('.k45.k68', document)).map(e => e.id),
    ['n0'],
  )
  n0.classList.remove('k68')
  assert.equal(nw.count('.k45.k68', document), 0)

  // General sibling ~ over 72 siblings
  assert.equal(nw.count('li.seed ~ li.target', document), 35)
})

test('IDS_DUPES=false preserves getElementById semantics for rightmost #id while keeping ancestor #id on SoA', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html>
      <section><div id="dup"><span class="card">1</span></div></section>
      <main><div id="dup"><span class="card">2</span></div></main>`,
  )
  nw.configure({ IDS_DUPES: false })
  // Warm SoA snapshot
  assert.equal(nw.count('span', document), 2)
  assert.equal(nw.count('span', document), 2)

  // Rightmost #dup must only consider the first #dup (which is under section, not main)
  assert.equal(nw.select('main #dup', document).length, 0)
  assert.equal(nw.select('#dup, section', document).length, 2)
  // Ancestor #dup chain matches descendants under any #dup
  assert.equal(nw.select('#dup .card', document).length, 2)
})

test('watch() scoped to an element reacts to ancestor fieldset[disabled] mutations', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><fieldset id="fs"><div id="scope"><input id="i1"></div></fieldset>`,
  )
  let fired = 0
  const handle = nw.watch(
    ':disabled',
    () => {
      fired++
    },
    document.getElementById('scope')!,
  )
  assert.equal(handle.matches().length, 0)
  document.getElementById('fs')!.setAttribute('disabled', '')
  handle.flush()
  assert.equal(fired, 1)
  assert.deepEqual(
    handle.matches().map(e => e.id),
    ['i1'],
  )
  handle.disconnect()
})

test('selectReadonly, count, and batch reflect dynamic pseudo-class and IDS_DUPES updates', t => {
  const { document, nw } = createFixture(
    t,
    `<!doctype html><input id="cb" type="checkbox"><div id="dup">1</div><div id="dup">2</div>`,
  )
  const cb = document.getElementById('cb') as HTMLInputElement
  assert.equal(nw.count('input:checked', document), 0)
  assert.equal(nw.selectReadonly('input:checked', document).length, 0)
  cb.checked = true
  assert.equal(nw.count('input:checked', document), 1)
  assert.equal(nw.selectReadonly('input:checked', document).length, 1)
  assert.equal(
    nw.batch(document, q => q.count('input:checked')),
    1,
  )

  nw.configure({ IDS_DUPES: false })
  assert.equal(nw.count('#dup', document), 1)
  nw.configure({ IDS_DUPES: true })
  assert.equal(nw.count('#dup', document), 2)
  assert.equal(nw.selectReadonly('#dup', document).length, 2)
})
