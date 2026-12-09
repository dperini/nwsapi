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
