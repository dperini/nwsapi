import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { JSDOM, type DOMWindow } from 'jsdom'
import factory from '../../../../../dist/nwsapi.js'
import {
  getClassBucket,
  getNodeDense,
  getSoaSnapshot,
} from '../../../../../src/core/cache/soa/snapshot.mts'
import {
  selectSoa,
  firstSoa,
} from '../../../../../src/core/select/soa/select.mts'
import { getEligiblePlan } from '../../../../../src/core/select/soa/plan/plan.mts'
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

test('2nd-query admission gate, childList reset, and attribute patching', () => {
  const { doc, nw } = setup(
    '<!doctype html><main id="m"><ul class="list"><li id="a" class="item active"></li><li id="b" class="item"></li></ul></main>',
  )
  const engine = makeDirectEngine(doc)
  assert.equal(getSoaSnapshot(engine, doc), undefined)
  const snap = getSoaSnapshot(engine, doc)
  assert.ok(snap)
  assert.equal(snap.classExact, true)

  const list = doc.querySelector('ul')!
  assert.equal(
    snap.subtreeEnd[getNodeDense(snap, list)!],
    getNodeDense(snap, doc.getElementById('b')!)! + 1,
  )

  nwIds(nw, 'ul.list > li.item:not(.active)', doc, ['b'])
  doc.getElementById('b')!.className = 'item active'
  nwIds(nw, 'ul.list > li.item:not(.active)', doc, [])
  doc.getElementById('b')!.id = 'b2'
  assert.equal(nw.first('ul > li#b2', doc)?.id, 'b2')

  const added = doc.createElement('li')
  added.id = 'c'
  added.className = 'item'
  list.append(added)
  assert.equal(getSoaSnapshot(engine, doc), snap)
  nwIds(nw, 'ul.list > li.item:not(.active)', doc, ['c'])
})

test('multi-arm, positional pseudos, template skipping, and element scoping', () => {
  const { window, doc, nw } = setup(
    '<!doctype html><section class="outer"><div id="scope" class="wrap"><h2 id="h"></h2><p id="p1" class="a"></p><p id="p2" class="b"></p><span id="s1"></span></div><template><div class="wrap"><p id="tpl"></p></div></template></section>',
  )
  nw.select('section > div.wrap > p', doc)
  nw.select('section > div.wrap > p', doc)

  for (const selector of [
    'h2, p.a',
    ':is(h2, p.b, span:last-child)',
    ':where(div.wrap > p:nth-child(2n+1))',
    ':matches(div.wrap > p:nth-last-child(2))',
    'section div.wrap > p:nth-child(even)',
    'section div.wrap > p:nth-child(odd)',
    'section div.wrap > p:nth-child(-n+2)',
    'section div.wrap > p:nth-child(2n-1)',
    'div.wrap > p:not(.a)',
    '*.a',
    'template',
    'div.wrap > span:first-child, div.wrap > span:only-child, div.wrap > span:last-child',
  ]) {
    assert.deepEqual(
      ids(Array.from(nw.select(selector, doc))),
      ids(
        Array.from(doc.querySelectorAll(selector.replace(':matches(', ':is('))),
      ),
      selector,
    )
    assert.equal(
      nw.first(selector, doc)?.id ?? null,
      doc.querySelector(selector.replace(':matches(', ':is('))?.id ?? null,
      `first(${selector})`,
    )
  }

  const scope = doc.getElementById('scope')!
  assert.deepEqual(ids(Array.from(nw.select('.outer .a', scope))), ['p1'])

  nw.configure({ NODE_LIST: true })
  const nodeList = nw.select('h2, p.a', doc)
  assert.ok(nodeList instanceof window.NodeList)
  assert.deepEqual(ids(Array.from(nodeList)), ['h', 'p1'])
})

test('35+ distinct classes stay in SoA and unsupported selector/context fallbacks', () => {
  const classes = Array.from({ length: 35 }, (_, i) => `c${i}`)
  const { doc, nw } = setup(
    `<!doctype html><div id="d1" class="${classes.join(' ')}"></div><div id="d2" class="c0 c34"></div>`,
  )
  const engine = makeDirectEngine(doc)
  assert.equal(selectSoa(engine, 'div.c0', doc), undefined)
  eqIds(engine, 'div.c0', doc, ['d1', 'd2'])
  const snap = getSoaSnapshot(engine, doc)!
  assert.equal(snap.classExact, true)
  const d1 = getNodeDense(snap, doc.getElementById('d1')!)!
  const d2 = getNodeDense(snap, doc.getElementById('d2')!)!
  assert.deepEqual(Array.from(getClassBucket(snap, 34) ?? []), [d1, d2])
  eqIds(engine, 'div.c30', doc, ['d1'])
  eqIds(engine, 'div.c0.c34', doc, ['d1', 'd2'])
  eqIds(engine, 'div:not(.c30)', doc, ['d2'])
  eqIds(engine, 'div[id]', doc, ['d1', 'd2'])
  eqIds(engine, '[class="c0 c34"]', doc, ['d2'])
  assert.deepEqual(selectSoa(engine, '[class~="c0 c1"]', doc), [])
  assert.deepEqual(selectSoa(engine, '[class~=""]', doc), [])

  doc.getElementById('d2')!.className = 'c30 c35'
  assert.equal(getSoaSnapshot(engine, doc), snap)
  assert.deepEqual(ids(Array.from(nw.select('div.c35', doc))), ['d2'])
  eqIds(engine, 'div.c30', doc, ['d1', 'd2'])
  eqIds(engine, 'div.c35', doc, ['d2'])

  eqIds(engine, '[class~="c0" i]', doc, ['d1'])
  eqIds(engine, '[class~="C0" i]', doc, ['d1'])
  eqIds(engine, '[class~="c0" s]', doc, ['d1'])
  assert.deepEqual(selectSoa(engine, '[class~="C0" s]', doc), [])
  assert.deepEqual(selectSoa(engine, 'div:has(span, p)', doc), [])
  eqIds(engine, 'div:nth-of-type(1)', doc, ['d1'])

  for (const bad of [
    'div\\:x',
    'svg|rect',
    'div:unknown',
    '*',
    'div > *',
    'div:nth-child(2n+1 of .c0)',
    'div:first-child:last-child',
  ]) {
    assert.equal(selectSoa(engine, bad, doc), undefined, bad)
  }

  const detached = doc.createElement('div')
  detached.innerHTML = '<span class="c0"></span>'
  assert.equal(selectSoa(engine, 'span.c0', detached), undefined)
  assert.equal(
    selectSoa(engine, 'div#d1', doc.createDocumentFragment()),
    undefined,
  )

  engine.Config.IDS_DUPES = false
  assert.deepEqual(ids(selectSoa(engine, '#d1', doc)), ['d1'])
  assert.equal(selectSoa(engine, 'div#d1', doc), undefined)
  engine.Config.IDS_DUPES = true

  engine.hasExtensions = true
  assert.equal(selectSoa(engine, 'div#d1', doc), undefined)
  assert.equal(firstSoa(engine, 'div#d1', doc), undefined)

  nw.select('div#d1', doc)
  let seen: string | null = null
  const firstMatch = nw.first('div#d2, div#d1', doc, el => {
    seen = el.id
  })
  assert.equal(firstMatch?.id, 'd1')
  assert.equal(seen, 'd1')
})

test('sibling combinators (+, ~), backtracking, and [class~="tok"]', () => {
  const { doc, nw } = setup(
    '<!doctype html><main id="root">' +
      '<section class="x"><div id="outer-div"><div id="inner-div"><span id="bt-span"></span></div></div></section>' +
      '<section class="card" id="card1"><h1 id="h1"></h1><p id="p1" class="lead"></p><p id="p2" class="body"></p>' +
      '<button id="b1" class="btn primary"></button><label id="l1"></label><span id="s1"></span><span id="s2" class="note"></span></section>' +
      '<div class="example"><p id="ex-p"><a id="ex-a"></a></p></div>' +
      '<div id="sib1" class="sib"></div><div id="sib2" class="sib"></div><div id="sib3" class="sib"></div></main>',
  )
  const engine = makeDirectEngine(doc)
  assert.equal(selectSoa(engine, 'main', doc), undefined)
  assert.deepEqual(ids(selectSoa(engine, 'main', doc)), ['root'])
  nw.select('main', doc)
  nw.select('main', doc)

  for (const selector of [
    'div + div',
    'div ~ div',
    'section > div p',
    '.card > button + label',
    'button ~ span',
    'div.example > p > a',
    '.x > div span',
    'h1 + p ~ span',
    'h1 + p + p + button + label + span',
    'section > h1 ~ span.note',
    '[class~="primary"]',
    "[class~='primary']",
    '[class~=primary]',
    '[ class ~= "primary" ]',
    'button[class~="primary"] + label',
    '.card > [class~="btn"][class~="primary"]',
    ':is(button + label, button ~ span.note)',
  ]) {
    const expected = ids(Array.from(doc.querySelectorAll(selector)))!
    eqIds(engine, selector, doc, expected)
    nwIds(nw, selector, doc, expected)
    const firstId = doc.querySelector(selector)?.id ?? null
    assert.equal(firstSoa(engine, selector, doc)?.id ?? null, firstId)
    assert.equal(nw.first(selector, doc)?.id ?? null, firstId)
  }
})

test('single-predicate #id with IDS_DUPES true and false', () => {
  const { doc, nw } = setup(
    '<!doctype html><main><div id="scope"><span id="dup" class="first"></span><p id="dup" class="second"></p></div><em id="dup" class="third"></em></main>',
  )
  const engine = makeDirectEngine(doc)
  selectSoa(engine, '#dup', doc)
  nw.select('#dup', doc)
  nw.select('#dup', doc)

  const cls = (els: Element[] | undefined) => els?.map(e => e.className)
  engine.Config.IDS_DUPES = true
  const tri = ['first', 'second', 'third']
  assert.deepEqual(cls(selectSoa(engine, '#dup', doc)), tri)
  assert.equal(firstSoa(engine, '#dup', doc)?.className, 'first')
  assert.deepEqual(cls(Array.from(nw.select('#dup', doc))), tri)

  const scope = doc.getElementById('scope')!
  assert.deepEqual(cls(selectSoa(engine, '#dup', scope)), ['first', 'second'])

  engine.Config.IDS_DUPES = false
  assert.deepEqual(cls(selectSoa(engine, '#dup', doc)), ['first'])
  assert.equal(firstSoa(engine, '#dup', doc)?.className, 'first')
  assert.deepEqual(cls(selectSoa(engine, '#dup', scope)), ['first', 'second'])
  assert.equal(selectSoa(engine, 'p#dup', doc), undefined)
})

test('ancestor subtree bounding and element-rooted bucket binary search', () => {
  const manyButtons = Array.from(
    { length: 40 },
    (_, i) => `<button id="bg-${i}" class="btn"></button>`,
  ).join('')
  const { doc } = setup(
    `<!doctype html><main id="main"><div id="bg">${manyButtons}</div>` +
      '<section class="modal" id="m1"><div class="modal" id="m1-nested"><button id="m1-b1" class="btn"></button></div>' +
      '<button id="m1-b2" class="btn"></button><label id="m1-l2"></label></section>' +
      '<section class="modal leaf" id="m2-leaf"></section>' +
      '<section id="sub" class="sub"><button id="sub-b1" class="btn"></button>' +
      '<div class="modal" id="m3"><button id="m3-b1" class="btn"></button></div><button id="sub-b2" class="btn"></button></section></main>',
  )
  const engine = makeDirectEngine(doc)
  selectSoa(engine, 'button', doc)

  const modalBtns = ['m1-b1', 'm1-b2', 'm3-b1']
  eqIds(engine, '.modal button', doc, modalBtns)
  eqIds(engine, '.modal > button', doc, modalBtns)
  eqIds(engine, '.modal > button + label', doc, ['m1-l2'])
  assert.equal(firstSoa(engine, '.modal button', doc)?.id, 'm1-b1')

  const sub = doc.getElementById('sub')!
  const subBtns = ['sub-b1', 'm3-b1', 'sub-b2']
  eqIds(engine, 'button', sub, subBtns)
  eqIds(engine, '.btn', sub, subBtns)
  eqIds(engine, '.modal button', sub, ['m3-b1'])
  assert.equal(firstSoa(engine, 'button', sub)?.id, 'sub-b1')

  eqIds(engine, '.modal', doc.getElementById('m1')!, ['m1-nested'])
  const m2Leaf = doc.getElementById('m2-leaf')!
  assert.deepEqual(selectSoa(engine, '.modal button', m2Leaf), [])
  assert.equal(firstSoa(engine, '.modal button', m2Leaf), null)
})

test('nested :is()/:where()/:matches() plan expansion and fallbacks', () => {
  const { doc, nw } = setup(
    '<!doctype html><main><div id="c1" class="card"><button id="b1" class="a"></button><input id="i1"></div>' +
      '<div id="c2" class="card"><button id="b2" class="b"></button><span id="s1"></span></div>' +
      '<div class="example"><pre id="pre1"></pre><code id="code1"></code></div></main>',
  )
  const engine = makeDirectEngine(doc)
  selectSoa(engine, 'main', doc)
  nw.select('main', doc)
  nw.select('main', doc)

  const p1 = getEligiblePlan(engine, ':where(.card) > button', doc)!
  assert.equal(p1.arms.length, 1)
  assert.equal(p1.arms[0]!.steps[0]!.posClasses[0], 'card')
  assert.equal(p1.arms[0]!.steps[1]!.tag, 'button')

  const p2 = getEligiblePlan(engine, '.card > :is(button, input)', doc)!
  assert.equal(p2.arms.length, 2)
  assert.equal(p2.arms[0]!.steps[1]!.tag, 'button')
  assert.equal(p2.arms[1]!.steps[1]!.tag, 'input')

  const p3 = getEligiblePlan(engine, '.example :matches(pre, code)', doc)!
  assert.equal(p3.arms.length, 2)
  assert.equal(p3.arms[0]!.steps[1]!.tag, 'pre')
  assert.equal(p3.arms[1]!.steps[1]!.tag, 'code')

  for (const [sel, expected] of [
    [':where(.card) > button', ['b1', 'b2']],
    ['.card > :is(button, input)', ['b1', 'i1', 'b2']],
    ['.example :is(pre, code)', ['pre1', 'code1']],
    ['.example :matches(pre, code)', ['pre1', 'code1']],
    ['button:is(.a, .b)', ['b1', 'b2']],
    ['.card:not(.missing) > :where(button, input)', ['b1', 'i1', 'b2']],
    [':is(div, section):is(.card, .example) > button', ['b1', 'b2']],
    ['div > :is(.a, :not(.b))', ['b1', 'i1', 's1', 'pre1', 'code1']],
  ] as Array<[string, string[]]>) {
    eqIds(engine, sel, doc, expected)
    nwIds(nw, sel, doc, expected)
    assert.equal(firstSoa(engine, sel, doc)?.id ?? null, expected[0] ?? null)
  }

  for (const bad of [
    ':is(a, b, c, d, e):is(.f, .g, .h, .i)',
    'div:is(p:nth-child(2))',
    'div:is(button)',
    '.card > :is(.example pre)',
  ]) {
    assert.equal(getEligiblePlan(engine, bad, doc), undefined, bad)
  }
})

test('direct-child :has(> simpleStep) and nested parent deduplication', () => {
  const { doc, nw } = setup(
    '<!doctype html><main id="m">' +
      '<div id="outer"><button id="ob1"></button>' +
      '<div id="inner"><button id="ib1" class="hot"></button></div>' +
      '<button id="ob2" class="hot"></button></div>' +
      '<section id="c1" class="card"><input id="in1" type="checkbox"><button id="cb1"></button></section>' +
      '<ul id="u1"><li id="l1"></li><li id="l2" class="active"></li></ul>' +
      '<ul id="u2"><li id="l3"></li></ul></main>',
  )
  const engine = makeDirectEngine(doc)
  selectSoa(engine, 'main', doc)
  nw.select('main', doc)
  nw.select('main', doc)

  for (const [sel, expected] of [
    ['div:has(> button)', ['outer', 'inner']],
    ['div:has(button)', ['outer', 'inner']],
    ['div:has(> button > span)', []],
    ['main:has(> div > button.hot)', ['m']],
    ['div:has(+ button)', ['inner']],
    ['button:has(~ div)', ['ob1']],
    [':has(> button.hot)', ['outer', 'inner']],
    ['.card:has(> input) > button', ['cb1']],
    ['ul:has(> li.active)', ['u1']],
    ['div:has(> button):has(> div)', ['outer']],
    ['section:has(> input:enabled)', ['c1']],
    ['div:has(> .missing)', []],
    ['div:has(> button, > input)', ['outer', 'inner']],
  ] as Array<[string, string[]]>) {
    eqIds(engine, sel, doc, expected)
    nwIds(nw, sel, doc, expected)
    assert.equal(firstSoa(engine, sel, doc)?.id ?? null, expected[0] ?? null)
  }

  const outer = doc.getElementById('outer')!
  eqIds(engine, 'div:has(> button)', outer, ['inner'])
  eqIds(engine, ':has(> button)', outer, ['inner'])

  for (const bad of [
    'div:has(> div:has(> button))',
    'div:has(> :is(button, input))',
  ]) {
    assert.equal(selectSoa(engine, bad, doc), undefined, bad)
  }
})

test('multi-arm bucket merge, ancestor limit 128, and 1/2-step fast paths', () => {
  const fillers = Array.from(
    { length: 45 },
    (_, i) => `<div class="example"><p><a id="ea-${i}"></a></p></div>`,
  ).join('')
  const { doc, nw } = setup(
    `<!doctype html><main>${fillers}` +
      '<section class="card" id="sc"><button id="btn1" class="btn primary"></button>' +
      '<label id="lbl1"></label><input id="inp1" type="text">' +
      '<span id="sp1" class="note"></span></section>' +
      '<section class="alt" id="sa"><button id="btn2" class="primary"></button></section>' +
      '<ul class="stack"><li id="li1" class="item"></li></ul></main>',
  )
  const engine = makeDirectEngine(doc)
  selectSoa(engine, 'main', doc)
  nw.select('main', doc)
  nw.select('main', doc)

  for (const [sel, expected] of [
    ['button, .primary', ['btn1', 'btn2']],
    ['.card > :is(button, .primary)', ['btn1']],
    [':is(button, input)', ['btn1', 'inp1', 'btn2']],
    ['.card > button, .alt > .primary', ['btn1', 'btn2']],
    ['.missing > button, .alt > .primary', ['btn2']],
    ['button.primary', ['btn1', 'btn2']],
    ['input:enabled', ['inp1']],
    ['button:not(.missing)', ['btn1', 'btn2']],
    ['.card > button.primary', ['btn1']],
    ['main section > button', ['btn1', 'btn2']],
    ['ul.stack > li.item', ['li1']],
    ['label + input', ['inp1']],
    ['button ~ span', ['sp1']],
    [':where(.card) > button', ['btn1']],
  ] as Array<[string, string[]]>) {
    eqIds(engine, sel, doc, expected)
    nwIds(nw, sel, doc, expected)
    assert.equal(firstSoa(engine, sel, doc)?.id ?? null, expected[0] ?? null)
  }

  assert.equal(selectSoa(engine, 'div.example > p > a', doc)?.length, 45)
  eqIds(engine, ':is(button, input)', doc.getElementById('sc')!, [
    'btn1',
    'inp1',
  ])
})
