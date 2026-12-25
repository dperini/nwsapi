import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { JSDOM, type DOMWindow } from 'jsdom'
import factory from '../../../../../dist/nwsapi.js'
import { buildSoaSnapshot } from '../../../../../src/core/cache/soa/build.mts'
import { setDomHooksEnabled } from '../../../../../src/core/cache/soa/dom-hooks.mts'
import { collectLivePreorder } from '../../../../../src/core/cache/soa/euler/euler.mts'
import { getSoaSnapshot } from '../../../../../src/core/cache/soa/snapshot.mts'
import { selectSoa } from '../../../../../src/core/select/soa/select.mts'
import type { EngineState } from '../../../../../src/core/state/types.mts'

const windows: DOMWindow[] = []

afterEach(() => {
  for (const window of windows.splice(0)) {
    window.close()
  }
})

function setup(html: string) {
  const { window } = new JSDOM(html)
  windows.push(window)
  const nw = factory(window)
  return { window, doc: window.document, nw }
}

test('DOM_HOOKS invalidates live snapshot when detached nodes steal live elements via append/prepend/replaceChildren', () => {
  const { doc, nw } = setup(
    '<!doctype html><body><div id="a" class="x"></div><div id="b" class="x"></div><div id="c" class="x"></div><div id="d" class="x"></div></body>',
  )
  nw.configure({ DOM_HOOKS: true })
  nw.select('.x', doc)
  nw.select('.x', doc)

  const detached = doc.createElement('section')
  detached.append(doc.getElementById('a')!, doc.getElementById('b')!)
  assert.deepEqual(
    Array.from(nw.select('.x', doc)).map(e => e.id),
    ['c', 'd'],
  )

  detached.prepend(doc.getElementById('c')!)
  assert.deepEqual(
    Array.from(nw.select('.x', doc)).map(e => e.id),
    ['d'],
  )

  detached.replaceChildren(doc.getElementById('d')!)
  assert.deepEqual(
    Array.from(nw.select('.x', doc)).map(e => e.id),
    [],
  )
})

test('matchSoa inline-cache hit respects usesScope guard for :scope selectors', () => {
  const { doc, nw } = setup('<!doctype html><body><div id="d"></div></body>')
  nw.select(':scope', doc)
  nw.select(':scope', doc)
  assert.equal(nw.match(':scope', doc.getElementById('d')!), true)

  nw.select(':scope > body', doc)
  nw.select(':scope > body', doc)
  assert.equal(nw.match(':scope > body', doc.body), false)
})

test('SelectorSet matchAll and matchAllFlat invalidate granular cache on configure changes', () => {
  const { doc, nw } = setup(
    '<!doctype html><body><div id="dup"></div><div id="dup"></div></body>',
  )
  const set = nw.compileSet(['#dup'])
  assert.equal(set.matchAll(doc).matches[0]!.length, 2)
  assert.equal(set.matchAllFlat(doc).elements.length, 2)

  nw.configure({ IDS_DUPES: false })
  assert.equal(set.matchAll(doc).matches[0]!.length, 1)
  assert.equal(set.matchAllFlat(doc).elements.length, 1)
})

test('collectLivePreorder visits all ShadowRoot top-level siblings when firstRootChild > 0', () => {
  const { doc } = setup('<!doctype html><body><div id="host"></div></body>')
  const host = doc.getElementById('host')!
  const sr = host.attachShadow({ mode: 'open' })
  sr.innerHTML =
    '<div id="r0"><span id="r0c"></span></div><div id="r1"><span id="r1c"></span></div><div id="r2"></div>'
  const snap = buildSoaSnapshot(sr, Map, WeakMap)!
  // Simulate top-level slot 0 removed so firstRootChild points at r1 (slot 2)
  snap.firstRootChild = 2
  const order = Array.from(collectLivePreorder(snap, 0, false)).map(
    idx => snap.nodes[idx]!.id,
  )
  assert.deepEqual(order, ['r1', 'r1c', 'r2'])
})

test('Euler mode multi-slot dirtyEulerSlots stays accurate across interleaved removes and inserts', () => {
  const items = Array.from(
    { length: 48 },
    (_, i) =>
      `<span id="s${i}" class="${i % 2 === 0 ? 'item' : 'other'}"></span>`,
  ).join('')
  const { doc, nw } = setup(`<!doctype html><body>${items}</body>`)
  nw.configure({ DOM_HOOKS: true })
  nw.select('span.item', doc)
  nw.select('span.item', doc)
  doc.getElementById('s1')!.remove()
  nw.select('span.item', doc)
  doc.getElementById('s10')!.className = 'other'
  doc.getElementById('s11')!.className = 'item'
  doc.getElementById('s12')!.className = 'other'
  doc.getElementById('s11')!.remove()
  const added = doc.createElement('span')
  added.id = 'new1'
  added.className = 'item'
  doc.getElementById('s15')!.before(added)
  assert.deepEqual(
    Array.from(nw.select('span.item', doc)).map(e => e.id),
    Array.from(doc.querySelectorAll('span.item')).map(e => e.id),
  )
})

function makeDirectEngine(doc: Document, domHooks: boolean): EngineState {
  return {
    doc,
    HTML_DOCUMENT: true,
    QUIRKS_MODE: false,
    hasExtensions: false,
    HTML_TABLE: { type: 1 },
    primordials: { MapCtor: Map, WeakMapCtor: WeakMap },
    createWeakMap: () => new WeakMap(),
    Config: {
      CACHE_LIMIT: 4096,
      CACHE_BYTES: 4 * 1024 * 1024,
      DOM_HOOKS: domHooks,
      IDS_DUPES: true,
      FORGIVING: true,
      LEGACY: false,
      ROUTE_PLANNER: true,
      NODE_LIST: false,
      LOGERRORS: true,
      USR_EVENT: true,
      VERBOSITY: true,
    },
  } as unknown as EngineState
}

test('NODE_SLOT_SYM avoids WeakMap allocation when DOM_HOOKS is active and stops stamping when disabled', () => {
  const s1 = setup(
    '<!doctype html><div id="root"><span id="a" class="btn"></span></div>',
  )
  setDomHooksEnabled(s1.doc, true)
  try {
    const e1 = makeDirectEngine(s1.doc, true)
    assert.equal(selectSoa(e1, 'div', s1.doc), undefined)
    assert.deepEqual(
      selectSoa(e1, '.btn', s1.doc)?.map(e => e.id),
      ['a'],
    )
    const snap1 = getSoaSnapshot(e1, s1.doc)!
    assert.equal(snap1.useNodeSlot, true)
    assert.equal(snap1.nodeToDense, null)
    assert.deepEqual(
      selectSoa(e1, '.btn', s1.doc.getElementById('root')!)?.map(e => e.id),
      ['a'],
    )
    assert.equal(getSoaSnapshot(e1, s1.doc)!.nodeToDense, null)
    snap1.useNodeSlot = false
    assert.deepEqual(
      selectSoa(e1, 'span', s1.doc.getElementById('root')!)?.map(e => e.id),
      ['a'],
    )
    assert.ok(getSoaSnapshot(e1, s1.doc)!.nodeToDense instanceof WeakMap)
  } finally {
    setDomHooksEnabled(s1.doc, false)
  }

  const s2 = setup(
    '<!doctype html><div id="root"><span id="a" class="btn"></span></div>',
  )
  setDomHooksEnabled(s2.doc, true)
  try {
    const e2 = makeDirectEngine(s2.doc, true)
    selectSoa(e2, '.btn', s2.doc)
    const snap2 = getSoaSnapshot(e2, s2.doc)!
    assert.equal(snap2.useNodeSlot, true)
    assert.equal(snap2.nodeToDense, null)
    s2.doc.getElementById('a')!.className = 'btn active'
    const snap2After = getSoaSnapshot(e2, s2.doc)!
    assert.equal(snap2After, snap2)
    assert.equal(snap2After.nodeToDense, null)
    e2.Config['DOM_HOOKS'] = false
    setDomHooksEnabled(s2.doc, false)
    const added = s2.doc.createElement('span')
    added.id = 'b'
    added.className = 'btn'
    s2.doc.getElementById('root')!.append(added)
    const snap2Disabled = getSoaSnapshot(e2, s2.doc)
    assert.equal(snap2Disabled, undefined)
    assert.deepEqual(Object.getOwnPropertySymbols(added), [])
    assert.deepEqual(
      selectSoa(e2, '.btn', s2.doc)?.map(e => e.id),
      ['a', 'b'],
    )
    assert.deepEqual(Object.getOwnPropertySymbols(added), [])
  } finally {
    setDomHooksEnabled(s2.doc, false)
  }
})

test('DOM_HOOKS true -> false stops stamping on async MutationObserver callbacks with active watch() on Document and ShadowRoot', async () => {
  const flushMicrotasks = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }

  // Document + watch()
  const sDoc = setup('<!doctype html><body><div id="a" class="x"></div></body>')
  sDoc.nw.configure({ DOM_HOOKS: true })
  const docSub = sDoc.nw.watch('.x', () => {}, sDoc.doc)
  sDoc.nw.select('.x', sDoc.doc)
  sDoc.nw.select('.x', sDoc.doc)
  assert.ok(
    Object.getOwnPropertySymbols(sDoc.doc.getElementById('a')!).length > 0,
  )

  sDoc.nw.configure({ DOM_HOOKS: false })
  const docAdded = sDoc.doc.createElement('div')
  docAdded.id = 'b'
  docAdded.className = 'x'
  sDoc.doc.body.append(docAdded)
  await flushMicrotasks()
  assert.deepEqual(Object.getOwnPropertySymbols(docAdded), [])
  assert.deepEqual(
    Array.from(sDoc.nw.select('.x', sDoc.doc)).map(e => e.id),
    ['a', 'b'],
  )

  // Re-enabling DOM_HOOKS keeps queries accurate without corrupting lookups
  sDoc.nw.configure({ DOM_HOOKS: true })
  const docAdded2 = sDoc.doc.createElement('div')
  docAdded2.id = 'c'
  docAdded2.className = 'x'
  sDoc.doc.body.append(docAdded2)
  assert.deepEqual(
    Array.from(sDoc.nw.select('.x', sDoc.doc)).map(e => e.id),
    ['a', 'b', 'c'],
  )
  sDoc.nw.configure({ DOM_HOOKS: false })
  docSub.disconnect()

  // ShadowRoot + watch()
  const sShadow = setup('<!doctype html><body><div id="host"></div></body>')
  const sr = sShadow.doc.getElementById('host')!.attachShadow({ mode: 'open' })
  sr.innerHTML = '<div id="sa" class="x"></div>'
  sShadow.nw.configure({ DOM_HOOKS: true })
  const srSub = sShadow.nw.watch('.x', () => {}, sr)
  sShadow.nw.select('.x', sr)
  sShadow.nw.select('.x', sr)
  assert.ok(Object.getOwnPropertySymbols(sr.getElementById('sa')!).length > 0)

  sShadow.nw.configure({ DOM_HOOKS: false })
  const srAdded = sShadow.doc.createElement('div')
  srAdded.id = 'sb'
  srAdded.className = 'x'
  sr.append(srAdded)
  await flushMicrotasks()
  assert.deepEqual(Object.getOwnPropertySymbols(srAdded), [])
  assert.deepEqual(
    Array.from(sShadow.nw.select('.x', sr)).map(e => e.id),
    ['sa', 'sb'],
  )
  srSub.disconnect()
})

test('NODE_SLOT_SYM is not stamped on unhooked foreign documents or after a peer engine disables DOM_HOOKS', async () => {
  // Foreign unhooked document
  const s1 = setup('<!doctype html><body><div id="a" class="x"></div></body>')
  const s2 = setup('<!doctype html><body><div id="f" class="x"></div></body>')
  s1.nw.configure({ DOM_HOOKS: true })
  s1.nw.select('.x', s2.doc)
  s1.nw.select('.x', s2.doc)
  assert.deepEqual(
    Object.getOwnPropertySymbols(s2.doc.getElementById('f')!),
    [],
  )
  s1.nw.configure({ DOM_HOOKS: false })

  // Peer engine disables DOM_HOOKS on shared window while first engine watches
  const sPeer = setup(
    '<!doctype html><body><div id="p1" class="x"></div></body>',
  )
  const peerNw = factory(sPeer.window)
  sPeer.nw.configure({ DOM_HOOKS: true })
  const sub = sPeer.nw.watch('.x', () => {}, sPeer.doc)
  sPeer.nw.select('.x', sPeer.doc)
  sPeer.nw.select('.x', sPeer.doc)

  peerNw.configure({ DOM_HOOKS: true })
  peerNw.configure({ DOM_HOOKS: false })

  const added = sPeer.doc.createElement('div')
  added.id = 'p2'
  added.className = 'x'
  sPeer.doc.body.append(added)
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(Object.getOwnPropertySymbols(added), [])
  assert.deepEqual(
    Array.from(sPeer.nw.select('.x', sPeer.doc)).map(e => e.id),
    ['p1', 'p2'],
  )
  sub.disconnect()
})
