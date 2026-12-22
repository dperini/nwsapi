import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { JSDOM, type DOMWindow } from 'jsdom'
import factory from '../../../../../dist/nwsapi.js'
import {
  getClassBucket,
  getIdBucket,
  getNodeDense,
  getOverflowMembership,
  getSoaSnapshot,
  getTagBucket,
} from '../../../../../src/core/cache/soa/snapshot.mts'
import {
  firstSoa,
  selectSoa,
} from '../../../../../src/core/select/soa/select.mts'
import type { EngineState } from '../../../../../src/core/state/types.mts'
import { registerLegacy } from '../../../common/legacy.mts'

const windows: DOMWindow[] = []
const ids = (els: Element[] | null | undefined) => els?.map(e => e.id)
const eqIds = (
  engine: EngineState,
  sel: string,
  ctx: Document | Element,
  expected: string[],
) => assert.deepEqual(ids(selectSoa(engine, sel, ctx)), expected, sel)
const nwIds = (
  nw: ReturnType<typeof registerLegacy>,
  sel: string,
  ctx: Document | Element,
  expected: string[],
) =>
  assert.deepEqual(ids(Array.from(nw.select(sel, ctx))), expected, `nw:${sel}`)

afterEach(() => {
  for (const window of windows.splice(0)) {
    window.close()
  }
})

function setup(html: string) {
  const { window } = new JSDOM(html)
  windows.push(window)
  const nw = registerLegacy(factory(window))
  const doc = window.document
  return { window, doc, nw }
}

function makeDirectEngine(doc: Document): EngineState {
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

test('posting lists, DFS sibling/child links, and attribute bucket invalidation', () => {
  const { doc } = setup(`<!doctype html>
    <div id="wrap"><span id="s1" class="alpha beta"></span><span id="s2" class="alpha"></span><em id="e1" class="beta"></em></div>`)
  const engine = makeDirectEngine(doc)
  assert.equal(getSoaSnapshot(engine, doc), undefined)
  const snap = getSoaSnapshot(engine, doc)!

  const dWrap = getNodeDense(snap, doc.getElementById('wrap')!)!
  const s1 = doc.getElementById('s1')!
  const dS1 = getNodeDense(snap, s1)!
  const dS2 = getNodeDense(snap, doc.getElementById('s2')!)!
  const dE1 = getNodeDense(snap, doc.getElementById('e1')!)!

  assert.deepEqual(
    [
      snap.firstChildIdx[dWrap],
      snap.firstChildIdx[dS1],
      snap.prevSiblingIdx[dS1],
      snap.nextSiblingIdx[dS1],
    ],
    [dS1, -1, -1, dS2],
  )
  assert.deepEqual(
    [
      snap.prevSiblingIdx[dS2],
      snap.nextSiblingIdx[dS2],
      snap.prevSiblingIdx[dE1],
      snap.nextSiblingIdx[dE1],
    ],
    [dS1, dE1, dS2, -1],
  )

  const alphaBit = snap.classIds.get('alpha')!
  const betaBit = snap.classIds.get('beta')!
  assert.deepEqual(
    Array.from(getTagBucket(snap, snap.tagIds.get('span')!) ?? []),
    [dS1, dS2],
  )
  assert.deepEqual(Array.from(getClassBucket(snap, alphaBit) ?? []), [dS1, dS2])
  assert.deepEqual(Array.from(getClassBucket(snap, betaBit) ?? []), [dS1, dE1])
  assert.deepEqual(Array.from(getIdBucket(snap, snap.idIds.get('s1')!) ?? []), [
    dS1,
  ])

  s1.setAttribute('data-state', 'open')
  assert.equal(getSoaSnapshot(engine, doc), snap)
  assert.ok(
    snap.idBuckets !== null && snap.classBuckets[alphaBit] !== undefined,
  )

  s1.className = 'alpha'
  assert.equal(getSoaSnapshot(engine, doc), snap)
  assert.ok(snap.classBuckets[alphaBit] !== undefined)
  assert.deepEqual(Array.from(snap.classBuckets[betaBit] ?? []), [dE1])
  assert.deepEqual(Array.from(getClassBucket(snap, betaBit) ?? []), [dE1])
  assert.deepEqual(ids(selectSoa(engine, '.beta', doc)), ['e1'])

  s1.id = 's1-renamed'
  assert.equal(getSoaSnapshot(engine, doc), snap)
  assert.equal(snap.idBuckets, null)
  assert.deepEqual(selectSoa(engine, '#s1', doc), [])
  assert.deepEqual(ids(selectSoa(engine, '#s1-renamed', doc)), ['s1-renamed'])
})

test('lazy per-attribute index operators, empty-value edge cases, and invalidation', () => {
  const { doc, nw } = setup(
    '<!doctype html><div class="card"><input id="i1" type="text" data-k="alpha-beta" data-tok="one  two">' +
      '<input id="i2" type="checkbox" disabled data-k="alpha" data-tok="two-three">' +
      '<span id="s1" data-k="beta-gamma" data-empty=""></span><span id="s2" lang="en-US"></span><span id="s3" lang="en"></span></div>',
  )
  const engine = makeDirectEngine(doc)
  selectSoa(engine, 'div', doc)
  nw.select('div', doc)
  nw.select('div', doc)

  const cases: Array<[string, string[]]> = [
    ['[data-k]', ['i1', 'i2', 's1']],
    ['[data-k="alpha"]', ['i2']],
    ['[data-k^="alpha"]', ['i1', 'i2']],
    ['[data-k$="gamma"]', ['s1']],
    ['[data-k*="pha-b"]', ['i1']],
    ['[data-tok~="one"]', ['i1']],
    ['[data-tok~="two"]', ['i1']],
    ['[lang|="en"]', ['s2', 's3']],
    ['.card input:not([disabled])', ['i1']],
    ['input[type="CHECKBOX"]', ['i2']],
    ['[data-empty=""]', ['s1']],
    ['[data-empty|=""]', ['s1']],
    ['[data-k^=""]', []],
    ['[data-k$=""]', []],
    ['[data-k*=""]', []],
    ['[data-k~=""]', []],
    ['[data-tok~="one two"]', []],
  ]
  for (const [sel, expected] of cases) {
    eqIds(engine, sel, doc, expected)
    nwIds(nw, sel, doc, expected)
  }

  const snap = getSoaSnapshot(engine, doc)!
  assert.ok(snap.attrIndex?.has('data-k'))
  const s1El = doc.getElementById('s1')!
  s1El.setAttribute('data-k', 'alpha')
  assert.equal(getSoaSnapshot(engine, doc), snap)
  // In-place single-node AttrIndex patching keeps the index warm without rebuilding all N nodes.
  assert.equal(snap.attrIndex?.has('data-k'), true)
  const s1Dense = getNodeDense(snap, s1El)!
  assert.equal(
    ((snap.attrIndex?.get('data-k')?.presenceBits[s1Dense >>> 5] ?? 0) >>>
      (s1Dense & 31)) &
      1,
    1,
  )
  eqIds(engine, '[data-k="alpha"]', doc, ['i2', 's1'])
  nwIds(nw, '[data-k="alpha"]', doc, ['i2', 's1'])
})

test('lazy form-state flags, fieldset/legend semantics, and mutation invalidation', () => {
  const { doc, nw } = setup(
    '<!doctype html><form>' +
      '<fieldset id="fs1" disabled>' +
      '<legend id="leg1"><input id="in-leg1" required><fieldset id="fs2" disabled><input id="in-fs2"></fieldset></legend>' +
      '<legend id="leg2"><input id="in-leg2"></legend>' +
      '<input id="in-fs1" type="text">' +
      '</fieldset>' +
      '<input id="in-ro" type="text" readonly>' +
      '<input id="in-hid" type="hidden" required>' +
      '<textarea id="ta1" required></textarea>' +
      '<select id="sel1"><optgroup id="og1" disabled><option id="opt1"></option></optgroup><option id="opt2"></option></select>' +
      '<button id="btn1" required></button>' +
      '<div id="ce1" contenteditable="true"><span id="ce-child"></span><span id="ce-off" contenteditable="false"></span></div>' +
      '</form>',
  )
  const engine = makeDirectEngine(doc)
  selectSoa(engine, 'form', doc)
  nw.select('form', doc)
  nw.select('form', doc)

  const readOnlyIds = [
    'fs1',
    'leg1',
    'fs2',
    'in-fs2',
    'leg2',
    'in-leg2',
    'in-fs1',
    'in-ro',
    'in-hid',
    'sel1',
    'og1',
    'opt1',
    'opt2',
    'btn1',
    'ce-off',
  ]
  const expectedBySel: Array<[string, string[]]> = [
    [':disabled', ['fs1', 'fs2', 'in-fs2', 'in-leg2', 'in-fs1', 'og1', 'opt1']],
    [':enabled', ['in-leg1', 'in-ro', 'in-hid', 'ta1', 'sel1', 'opt2', 'btn1']],
    [':required', ['in-leg1', 'ta1']],
    [
      ':optional',
      ['in-fs2', 'in-leg2', 'in-fs1', 'in-ro', 'in-hid', 'sel1', 'btn1'],
    ],
    [':read-write', ['in-leg1', 'ta1', 'ce1', 'ce-child']],
    ['form :read-only', readOnlyIds],
    ['input:enabled:required', ['in-leg1']],
    ['textarea:required:read-write', ['ta1']],
  ]
  for (const [sel, expected] of expectedBySel) {
    eqIds(engine, sel, doc, expected)
    nwIds(nw, sel, doc, expected)
  }

  const snap = getSoaSnapshot(engine, doc)!
  assert.ok(snap.formFlags !== null)
  doc.getElementById('fs1')!.removeAttribute('disabled')
  doc.getElementById('in-ro')!.removeAttribute('readonly')
  assert.equal(getSoaSnapshot(engine, doc), snap)
  assert.equal(snap.formFlags, null)
  eqIds(engine, 'input:read-write', doc, [
    'in-leg1',
    'in-leg2',
    'in-fs1',
    'in-ro',
  ])

  eqIds(engine, 'input:read-write', doc, [
    'in-leg1',
    'in-leg2',
    'in-fs1',
    'in-ro',
  ])
  doc.designMode = 'on'
  assert.equal(selectSoa(engine, 'input:read-write', doc), undefined)
  assert.equal(selectSoa(engine, ':read-write', doc), undefined)
  assert.ok(nw.select('#btn1:read-write', doc).length === 1)
})

test('Pass C: PreparedSoa cache, overflow tables, attr existence, and 3/4-step fast chains', () => {
  const extraClasses = Array.from({ length: 32 }, (_, i) => `c${i}`).join(' ')
  const { doc } = setup(
    `<!doctype html><main id="m" class="${extraClasses}">` +
      '<div class="example"><pre><code id="code1"></code></pre><p><a id="a1" href="#x"></a></p></div>' +
      '<section class="card c30" id="card"><div class="list c31"><div class="row">' +
      '<a id="row-a1" href="#r1"></a><a id="row-a2"></a>' +
      '<button id="b1" aria-label="go"></button><label id="l1" for="in1"></label>' +
      '<input id="in1"><span id="s1" aria-label="x"></span><span aria-label="y"></span><a id="a2" href="#x2"></a>' +
      '</div></div></section>' +
      '<ul id="u1"><li><a id="ua1" href="#u"></a></li><li><span id="us1"></span></li></ul>' +
      '<ul id="u2"><li><span id="us2"></span></li><li><span id="us3"></span></li><li><span id="us4"></span></li><li><span id="us5"></span></li><li><span id="us6"></span></li></ul>' +
      '</main>',
  )
  const engine = makeDirectEngine(doc)
  selectSoa(engine, 'main', doc)
  const snap = getSoaSnapshot(engine, doc)!

  const c30Id = snap.classIds.get('c30')!
  const mask30 = getOverflowMembership(snap, c30Id)
  assert.ok(mask30 instanceof Uint32Array)
  assert.equal(getOverflowMembership(snap, 0), undefined)
  const cardDense = getNodeDense(snap, doc.getElementById('card')!)!
  assert.equal(((mask30[cardDense >>> 5] ?? 0) >>> (cardDense & 31)) & 1, 1)

  for (const [sel, expected] of [
    ['a[href]', ['a1', 'row-a1', 'a2', 'ua1']],
    ['button[aria-label]', ['b1']],
    ['label[for]', ['l1']],
    ['.card > .list > .row > a', ['row-a1', 'row-a2', 'a2']],
    ['.c30 > .c31 > .row > a', ['row-a1', 'row-a2', 'a2']],
    ['.c30 > .c31 > .row > a[href]', ['row-a1', 'a2']],
    ['.card > .list > .row > button + label', ['l1']],
    ['.card > .list > .row > button + label + input + span', ['s1']],
    ['ul li a', ['ua1']],
    ['.example pre code', ['code1']],
    ['.c30 .c31 .row a', ['row-a1', 'row-a2', 'a2']],
    ['#u2 > li:nth-child(4n+1) > span', ['us2', 'us6']],
    ['#u2 > li:nth-child(2n+1) > span', ['us2', 'us4', 'us6']],
  ] as Array<[string, string[]]>) {
    eqIds(engine, sel, doc, expected)
    assert.equal(snap.lastPlanSel, sel)
    eqIds(engine, sel, doc, expected)
    assert.equal(firstSoa(engine, sel, doc)?.id ?? null, expected[0] ?? null)
  }

  assert.deepEqual(
    selectSoa(engine, 'div:has(span)', doc),
    Array.from(doc.querySelectorAll('div:has(span)')),
  )
  assert.deepEqual(
    selectSoa(engine, 'div:has(span, p)', doc),
    Array.from(doc.querySelectorAll('div:has(span, p)')),
  )
  assert.equal(selectSoa(engine, 'div:has(> div:has(> span))', doc), undefined)
  assert.equal(snap.lastPlanSel, 'div:has(> div:has(> span))')
  assert.equal(snap.lastPlanVal, null)
  assert.equal(selectSoa(engine, 'div:has(> div:has(> span))', doc), undefined)

  eqIds(engine, '.example pre code', doc.getElementById('m')!, ['code1'])
  eqIds(engine, '.example pre code', doc.getElementById('card')!, [])

  eqIds(engine, 'input:enabled', doc, ['in1'])
  doc.getElementById('in1')!.setAttribute('disabled', '')
  assert.equal(getSoaSnapshot(engine, doc), snap)
  assert.equal(snap.formFlags, null)
  assert.equal(snap.resolvedPlans?.has('input:enabled') ?? false, false)
  assert.equal(
    snap.resolvedPlans?.has('#u2 > li:nth-child(2n+1) > span') ?? false,
    true,
  )
  assert.equal(snap.lastPlanSel, null)
  assert.equal(snap.lastPlanVal, null)
  eqIds(engine, 'input:enabled', doc, [])

  engine.Config.IDS_DUPES = false
  eqIds(engine, '#a1', doc, ['a1'])
  assert.equal(selectSoa(engine, 'a#a1', doc), undefined)
  eqIds(engine, 'a#a1', doc.getElementById('m')!, ['a1'])
  engine.Config.IDS_DUPES = true
})

test('Pass D: matchedDense caching returns fresh arrays and invalidates on attribute or childList mutations', () => {
  const { doc, nw } = setup(
    '<!doctype html><div id="root">' +
      '<button id="b1" class="btn" data-foo="on"></button>' +
      '<button id="b2" class="btn"></button>' +
      '<span id="s1" class="tag" data-foo="off"></span>' +
      '</div>',
  )
  const engine = makeDirectEngine(doc)
  selectSoa(engine, 'div', doc)
  const snap = getSoaSnapshot(engine, doc)!
  nw.select('div', doc)
  nw.select('div', doc)

  // Multi-match, single-match, exact, and zero-match repeated queries return fresh arrays.
  for (const [sel, expected] of [
    ['div > button.btn', ['b1', 'b2']],
    ['button', ['b1', 'b2']],
    ['[data-foo="on"]', ['b1']],
    ['.missing', []],
  ] as Array<[string, string[]]>) {
    const first = selectSoa(engine, sel, doc)!
    const second = selectSoa(engine, sel, doc)!
    assert.notEqual(first, second)
    assert.deepEqual(ids(first), expected)
    assert.deepEqual(ids(second), expected)
    first.push(doc.getElementById('root')!)
    first.splice(0, 1)
    assert.deepEqual(ids(selectSoa(engine, sel, doc)), expected)
    assert.equal(firstSoa(engine, sel, doc)?.id ?? null, expected[0] ?? null)
  }
  // Inline warm hit invalidates immediately on attribute mutation (same lastPlanSel).
  eqIds(engine, '.btn', doc, ['b1', 'b2'])
  doc.getElementById('b2')!.className = 'btn alt'
  assert.deepEqual(ids(selectSoa(engine, '.btn', doc)), ['b1', 'b2'])
  doc.getElementById('b2')!.className = 'other'
  eqIds(engine, '.btn', doc, ['b1'])
  doc.getElementById('b2')!.className = 'btn'

  // Element-rooted 1-step slice uses matchedDense accurately.
  eqIds(engine, '[data-foo="on"]', doc.getElementById('root')!, ['b1'])

  // Non-class/non-id attribute mutation (data-foo) selectively invalidates attribute plans
  // while preserving unrelated cached tag plans across class/attribute edits.
  doc.getElementById('s1')!.setAttribute('data-foo', 'on')
  assert.equal(getSoaSnapshot(engine, doc), snap)
  assert.equal(snap.resolvedPlans?.has('[data-foo="on"]') ?? false, false)
  assert.equal(snap.resolvedPlans?.has('button') ?? false, true)
  assert.equal(snap.lastPlanSel, null)
  assert.equal(snap.lastPlanVal, null)
  eqIds(engine, '[data-foo="on"]', doc, ['b1', 's1'])
  assert.equal(firstSoa(engine, '[data-foo="on"]', doc)?.id, 'b1')

  // Form attribute mutation (disabled) selectively invalidates form-dependent plans
  // while preserving unrelated cached plans.
  eqIds(engine, 'button:enabled', doc, ['b1', 'b2'])
  doc.getElementById('b1')!.setAttribute('disabled', '')
  assert.equal(getSoaSnapshot(engine, doc), snap)
  assert.equal(snap.resolvedPlans?.has('button:enabled') ?? false, false)
  assert.equal(snap.resolvedPlans?.has('[data-foo="on"]') ?? false, true)
  eqIds(engine, 'button:enabled', doc, ['b2'])
  assert.equal(firstSoa(engine, 'button:enabled', doc)?.id, 'b2')

  // Unindexed attribute mutation preserves unrelated pure tag/class resolvedPlans.
  eqIds(engine, 'div > button.btn', doc, ['b1', 'b2'])
  assert.ok(snap.resolvedPlans !== null)
  doc.getElementById('b2')!.setAttribute('data-unrelated', '1')
  assert.equal(getSoaSnapshot(engine, doc), snap)
  assert.ok(snap.resolvedPlans !== null)

  // Small childList mutation patches the snapshot incrementally without dropping it.
  eqIds(engine, 'div > button.btn', doc, ['b1', 'b2'])
  const b3 = doc.createElement('button')
  b3.id = 'b3'
  b3.className = 'btn'
  doc.getElementById('root')!.append(b3)
  eqIds(engine, 'div > button.btn', doc, ['b1', 'b2', 'b3'])
  assert.equal(getSoaSnapshot(engine, doc), snap)
  nwIds(nw, 'div > button.btn', doc, ['b1', 'b2', 'b3'])
})

test('lazy nodeToDense stays null on document-rooted queries without stamping DOM elements when DOM_HOOKS is off', () => {
  const s1 = setup(
    '<!doctype html><div id="root"><span id="a" class="btn"></span></div>',
  )
  const e1 = makeDirectEngine(s1.doc)
  assert.equal(selectSoa(e1, 'div', s1.doc), undefined)
  eqIds(e1, 'div', s1.doc, ['root'])
  eqIds(e1, '.btn', s1.doc, ['a'])
  eqIds(e1, '#a', s1.doc, ['a'])
  const snap1 = getSoaSnapshot(e1, s1.doc)!
  assert.equal(snap1.useNodeSlot, false)
  assert.equal(snap1.nodeToDense, null)
  assert.deepEqual(
    Object.getOwnPropertySymbols(s1.doc.getElementById('root')!),
    [],
  )
  assert.deepEqual(
    Object.getOwnPropertySymbols(s1.doc.getElementById('a')!),
    [],
  )
  eqIds(e1, '.btn', s1.doc.getElementById('root')!, ['a'])
  assert.ok(getSoaSnapshot(e1, s1.doc)!.nodeToDense instanceof WeakMap)

  const s2 = setup(
    '<!doctype html><div id="root"><span id="a" class="btn"></span></div>',
  )
  const e2 = makeDirectEngine(s2.doc)
  selectSoa(e2, '.btn', s2.doc)
  const snap2 = getSoaSnapshot(e2, s2.doc)!
  assert.equal(snap2.useNodeSlot, false)
  assert.equal(snap2.nodeToDense, null)
  s2.doc.getElementById('a')!.className = 'btn active'
  const snap2After = getSoaSnapshot(e2, s2.doc)!
  assert.equal(snap2After, snap2)
  assert.ok(snap2After.nodeToDense instanceof WeakMap)
  assert.deepEqual(
    Object.getOwnPropertySymbols(s2.doc.getElementById('a')!),
    [],
  )
})

test('lazy AttrIndex.valuesByDense stays null on [attr] existence and populates on [attr="val"]', () => {
  const { doc } = setup(
    '<!doctype html><div><span id="s1" data-k="alpha"></span><span id="s2" data-k="beta"></span></div>',
  )
  const engine = makeDirectEngine(doc)
  selectSoa(engine, 'div', doc)
  const snap = getSoaSnapshot(engine, doc)!
  eqIds(engine, '[data-k]', doc, ['s1', 's2'])
  const idx = snap.attrIndex?.get('data-k')
  assert.ok(idx)
  assert.equal(idx.valuesByDense, null)
  eqIds(engine, '[data-k="alpha"]', doc, ['s1'])
  assert.ok(Array.isArray(idx.valuesByDense))
})
