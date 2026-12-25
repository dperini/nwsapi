import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { onTestFinished, test } from 'vitest'
import factory from '../../../../../dist/nwsapi.js'
import { setDomHooksEnabled } from '../../../../../src/core/cache/soa/dom-hooks.mts'
import { compactEulerToDense } from '../../../../../src/core/cache/soa/euler/euler.mts'
import {
  getOrBuildSoaSnapshot,
  getSoaSnapshot,
  resetSoaState,
} from '../../../../../src/core/cache/soa/snapshot.mts'
import { selectSoa } from '../../../../../src/core/select/soa/select.mts'
import type { EngineState } from '../../../../../src/core/state/types.mts'

function createDom(html: string) {
  const dom = new JSDOM(html)
  onTestFinished(() => dom.window.close())
  const nw = factory(dom.window)
  return { dom, window: dom.window, doc: dom.window.document, nw }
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
      DOM_HOOKS: false,
    },
  } as unknown as EngineState
}

const ids = (els: ArrayLike<Element> | null | undefined) =>
  els ? Array.from(els, e => e.id) : undefined

function attachMultiRootShadow(host: Element): ShadowRoot {
  const shadow = host.attachShadow({ mode: 'open' })
  shadow.innerHTML =
    '<header id="sh-head" class="top"><span id="sh-title" class="item">Title</span></header>' +
    '<section id="sh-main" class="top">' +
    '<div id="sh-a" class="item active" data-k="1"><button id="sh-btn" part="action">Go</button></div>' +
    '<div id="sh-b" class="item" data-k="2"><slot name="lead"></slot></div>' +
    '<p id="sh-c" class="note" data-k="3">Text</p>' +
    '</section>' +
    '<footer id="sh-foot" class="top item"><span id="sh-copy">End</span></footer>'
  return shadow
}

for (const domHooks of [false, true]) {
  test(`ShadowRoot incremental mutations, Euler compaction, top-level edits, and innerHTML (DOM_HOOKS=${domHooks})`, () => {
    const { doc, nw } = createDom('<!doctype html><div id="host"></div>')
    nw.configure({ DOM_HOOKS: domHooks })
    const host = doc.getElementById('host')!
    const shadow = attachMultiRootShadow(host)
    const shMain = shadow.getElementById('sh-main')!
    const shA = shadow.getElementById('sh-a')!
    const shB = shadow.getElementById('sh-b')!
    const shFoot = shadow.getElementById('sh-foot')!

    const prepItems = nw.prepare('.item', shadow)
    const prepLast = nw.prepare('.top:last-child', shadow)

    assert.deepEqual(ids(prepItems.select()), [
      'sh-title',
      'sh-a',
      'sh-b',
      'sh-foot',
    ])
    assert.deepEqual(ids(prepLast.select()), ['sh-foot'])

    // 1. Attribute & classList incremental mutations.
    shB.classList.add('active')
    shA.classList.remove('active')
    shB.setAttribute('data-k', '99')
    assert.deepEqual(ids(nw.select('.active', shadow)), ['sh-b'])
    assert.deepEqual(ids(nw.select('[data-k="99"]', shadow)), ['sh-b'])
    assert.equal(nw.match('.active', shB), true)
    assert.equal(nw.match('.active', shA), false)

    // 2. Mid-tree descendant insert & remove (Euler mode inside multi-root shadow).
    const inserted = doc.createElement('div')
    inserted.id = 'sh-mid'
    inserted.className = 'item active'
    shMain.insertBefore(inserted, shB)
    assert.deepEqual(ids(prepItems.select()), [
      'sh-title',
      'sh-a',
      'sh-mid',
      'sh-b',
      'sh-foot',
    ])
    assert.deepEqual(ids(nw.select('#sh-main > :nth-child(2)', shadow)), [
      'sh-mid',
    ])

    shA.remove()
    assert.deepEqual(ids(prepItems.select()), [
      'sh-title',
      'sh-mid',
      'sh-b',
      'sh-foot',
    ])
    assert.deepEqual(ids(nw.select('#sh-main > :first-child', shadow)), [
      'sh-mid',
    ])

    const appended = doc.createElement('div')
    appended.id = 'sh-tail'
    appended.className = 'item'
    shMain.appendChild(appended)
    assert.deepEqual(ids(prepItems.select()), [
      'sh-title',
      'sh-mid',
      'sh-b',
      'sh-tail',
      'sh-foot',
    ])

    // 3. Direct top-level shadow child add and remove.
    const extraTop = doc.createElement('aside')
    extraTop.id = 'sh-aside'
    extraTop.className = 'top item'
    shadow.appendChild(extraTop)
    assert.deepEqual(ids(prepLast.select()), ['sh-aside'])
    assert.deepEqual(ids(nw.select('.top:nth-child(4)', shadow)), ['sh-aside'])
    assert.deepEqual(ids(nw.select('.top:nth-last-child(2)', shadow)), [
      'sh-foot',
    ])

    shFoot.remove()
    assert.deepEqual(ids(nw.select('.top', shadow)), [
      'sh-head',
      'sh-main',
      'sh-aside',
    ])
    assert.deepEqual(ids(nw.select('.top:nth-child(3)', shadow)), ['sh-aside'])
    assert.deepEqual(ids(prepLast.select()), ['sh-aside'])

    // 4. shadowRoot.innerHTML replacement -> single top-level child -> :only-child matches.
    shadow.innerHTML = '<article id="rebuilt" class="top item"></article>'
    assert.deepEqual(ids(prepItems.select()), ['rebuilt'])
    assert.deepEqual(ids(nw.select(':only-child', shadow)), ['rebuilt'])
    assert.deepEqual(nw.select(':root', shadow), [])

    // 5. Transition to empty ShadowRoot and back to populated.
    shadow.innerHTML = ''
    assert.deepEqual(prepItems.select(), [])
    assert.equal(nw.count('*', shadow), 0)
    assert.equal(nw.first('*', shadow), null)
    const revived = doc.createElement('span')
    revived.id = 'revived'
    revived.className = 'item'
    shadow.appendChild(revived)
    assert.deepEqual(ids(prepItems.select()), ['revived'])
    assert.deepEqual(ids(nw.select(':only-child', shadow)), ['revived'])
  })
}

test('Euler compaction on multi-root ShadowRoot preserves all top-level shadow subtrees', () => {
  const { doc } = createDom('<!doctype html><div id="host"></div>')
  const host = doc.getElementById('host')!
  const shadow = attachMultiRootShadow(host)
  const engine = makeDirectEngine(doc)
  getOrBuildSoaSnapshot(engine, shadow)

  const shHead = shadow.getElementById('sh-head')!
  const extra = doc.createElement('em')
  extra.id = 'sh-em'
  extra.className = 'item'
  shHead.appendChild(extra)
  const afterInsert = selectSoa(engine, '.item', shadow)
  assert.deepEqual(ids(afterInsert), [
    'sh-title',
    'sh-em',
    'sh-a',
    'sh-b',
    'sh-foot',
  ])
  const liveSnap = getSoaSnapshot(engine, shadow)!
  assert.equal(liveSnap.isDenseOrdered, false)

  compactEulerToDense(liveSnap)
  assert.equal(liveSnap.isDenseOrdered, true)
  assert.equal(liveSnap.rootChildCount, 3)
  assert.deepEqual(ids(selectSoa(engine, '.top', shadow)), [
    'sh-head',
    'sh-main',
    'sh-foot',
  ])
  assert.deepEqual(ids(selectSoa(engine, '.item', shadow)), [
    'sh-title',
    'sh-em',
    'sh-a',
    'sh-b',
    'sh-foot',
  ])

  resetSoaState(engine, shadow)
})

for (const domHooks of [false, true]) {
  test(`Nested shadow roots and light/shadow isolation with watch() (DOM_HOOKS=${domHooks})`, () => {
    const { doc, nw } = createDom(
      '<!doctype html><div id="light-box"><span id="light-hit" class="hit"></span></div>' +
        '<div id="outer-host"></div><div id="sibling-host"></div>',
    )
    nw.configure({ DOM_HOOKS: domHooks })

    const outerShadow = doc
      .getElementById('outer-host')!
      .attachShadow({ mode: 'open' })
    outerShadow.innerHTML =
      '<div id="outer-hit" class="hit"></div><div id="inner-host"></div>'

    const innerShadow = outerShadow
      .getElementById('inner-host')!
      .attachShadow({ mode: 'open' })
    innerShadow.innerHTML =
      '<span id="inner-1" class="hit"></span><span id="inner-2" class="hit"></span>'

    const siblingShadow = doc
      .getElementById('sibling-host')!
      .attachShadow({ mode: 'open' })
    siblingShadow.innerHTML = '<b id="sib-hit" class="hit"></b>'

    for (let i = 0; i < 3; i++) {
      assert.deepEqual(ids(nw.select('.hit', doc)), ['light-hit'])
      assert.deepEqual(ids(nw.select('.hit', outerShadow)), ['outer-hit'])
      assert.deepEqual(ids(nw.select('.hit', innerShadow)), [
        'inner-1',
        'inner-2',
      ])
      assert.deepEqual(ids(nw.select('.hit', siblingShadow)), ['sib-hit'])
    }

    const innerEvents: string[][] = []
    const outerEvents: string[][] = []
    const wInner = nw.watch(
      '.hit',
      change => {
        innerEvents.push(ids(change.matches)!)
      },
      innerShadow,
    )
    const wOuter = nw.watch(
      '.hit',
      change => {
        outerEvents.push(ids(change.matches)!)
      },
      outerShadow,
    )
    onTestFinished(() => {
      wInner.disconnect()
      wOuter.disconnect()
    })

    const lightExtra = doc.createElement('span')
    lightExtra.id = 'light-hit-2'
    lightExtra.className = 'hit'
    doc.getElementById('light-box')!.appendChild(lightExtra)
    siblingShadow.innerHTML = '<b id="sib-new" class="hit"></b>'
    wInner.flush()
    wOuter.flush()
    assert.deepEqual(innerEvents, [])
    assert.deepEqual(outerEvents, [])
    assert.deepEqual(ids(nw.select('.hit', doc)), ['light-hit', 'light-hit-2'])
    assert.deepEqual(ids(nw.select('.hit', siblingShadow)), ['sib-new'])

    const inner3 = doc.createElement('span')
    inner3.id = 'inner-3'
    inner3.className = 'hit'
    innerShadow.appendChild(inner3)
    wInner.flush()
    wOuter.flush()
    assert.deepEqual(innerEvents, [['inner-1', 'inner-2', 'inner-3']])
    assert.deepEqual(outerEvents, [])

    outerShadow.getElementById('outer-hit')!.classList.remove('hit')
    wInner.flush()
    wOuter.flush()
    assert.deepEqual(innerEvents, [['inner-1', 'inner-2', 'inner-3']])
    assert.deepEqual(outerEvents, [[]])

    assert.equal(nw.match('.hit:last-child', inner3), true)
    assert.equal(nw.match(':root', inner3), false)
    assert.equal(
      nw.match('.hit', outerShadow.getElementById('outer-hit')!),
      false,
    )
  })
}

test('DOM_HOOKS scoping isolates ShadowRoot snapshot generation from foreign root mutations', () => {
  const { doc, nw } = createDom(
    '<!doctype html><div id="light-a" class="x"></div><div id="h1"></div><div id="h2"></div>',
  )
  nw.configure({ DOM_HOOKS: true })
  const s1 = doc.getElementById('h1')!.attachShadow({ mode: 'open' })
  const s2 = doc.getElementById('h2')!.attachShadow({ mode: 'open' })
  s1.innerHTML = '<div id="s1-a" class="x"></div>'
  s2.innerHTML = '<div id="s2-a" class="x"></div>'

  const engine = makeDirectEngine(doc)
  engine.Config['DOM_HOOKS'] = true
  setDomHooksEnabled(doc, true)
  const docSnapBefore = getOrBuildSoaSnapshot(engine, doc)!
  const s1SnapBefore = getOrBuildSoaSnapshot(engine, s1)!
  const s2SnapBefore = getOrBuildSoaSnapshot(engine, s2)!
  assert.equal(getSoaSnapshot(engine, doc), docSnapBefore)
  assert.equal(getSoaSnapshot(engine, s1), s1SnapBefore)
  assert.equal(getSoaSnapshot(engine, s2), s2SnapBefore)
  const s1GenBefore = s1SnapBefore.generation
  const docGenBefore = docSnapBefore.generation

  s2.innerHTML =
    '<div id="s2-b" class="x"></div><div id="s2-c" class="x"></div>'
  doc.getElementById('light-a')!.setAttribute('class', 'y')
  const s1SnapAfter = getSoaSnapshot(engine, s1)!
  assert.equal(s1SnapAfter, s1SnapBefore)
  assert.equal(s1SnapAfter.generation, s1GenBefore)
  const docSnapAfter = getSoaSnapshot(engine, doc)!
  assert.equal(docSnapAfter, docSnapBefore)
  assert.equal(docSnapAfter.generation, docGenBefore + 1)
  assert.notEqual(getOrBuildSoaSnapshot(engine, s2), s2SnapBefore)
  assert.deepEqual(ids(selectSoa(engine, '.x', s2)), ['s2-b', 's2-c'])
  assert.deepEqual(ids(selectSoa(engine, '.x', s1)), ['s1-a'])
  assert.deepEqual(ids(selectSoa(engine, '.x', doc)), [])

  resetSoaState(engine, s1)
  resetSoaState(engine, s2)
  resetSoaState(engine, doc)

  for (let i = 0; i < 3; i++) {
    assert.deepEqual(ids(nw.select('.x', s1)), ['s1-a'])
    assert.deepEqual(ids(nw.select('.x', s2)), ['s2-b', 's2-c'])
  }
  nw.configure({ DOM_HOOKS: false })
  s1.getElementById('s1-a')!.classList.add('z')
  assert.deepEqual(ids(nw.select('.z', s1)), ['s1-a'])
})

test('DOM_HOOKS=true tracks outerHTML and detached-host ShadowRoot mutations', () => {
  const { doc, nw } = createDom(
    '<!doctype html><div id="box"><span id="old" class="x"></span></div><div id="h"></div>',
  )
  nw.configure({ DOM_HOOKS: true })

  // Connected light DOM outerHTML replacement
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(ids(nw.select('.x', doc)), ['old'])
  }
  doc.getElementById('old')!.outerHTML = '<span id="new" class="x"></span>'
  assert.deepEqual(ids(nw.select('.x', doc)), ['new'])

  // Connected ShadowRoot nested + top-level outerHTML replacement
  const sh = doc.getElementById('h')!.attachShadow({ mode: 'open' })
  sh.innerHTML =
    '<div id="sbox"><span id="sold" class="y"></span></div><p id="stop" class="y"></p>'
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(ids(nw.select('.y', sh)), ['sold', 'stop'])
  }
  sh.getElementById('sold')!.outerHTML = '<span id="snew" class="y"></span>'
  assert.deepEqual(ids(nw.select('.y', sh)), ['snew', 'stop'])
  sh.getElementById('stop')!.outerHTML = '<p id="stop2" class="y"></p>'
  assert.deepEqual(ids(nw.select('.y', sh)), ['snew', 'stop2'])

  // Detached-host ShadowRoot innerHTML, textContent, outerHTML, and shadowRoot.textContent
  const detachedHost = doc.createElement('div')
  const dsh = detachedHost.attachShadow({ mode: 'open' })
  dsh.innerHTML =
    '<div id="dbox"><span id="da" class="z">hi</span></div><p id="dp" class="z"></p>'
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(ids(nw.select('.z', dsh)), ['da', 'dp'])
  }
  dsh.getElementById('dbox')!.innerHTML = '<span id="db" class="z">bye</span>'
  assert.deepEqual(ids(nw.select('.z', dsh)), ['db', 'dp'])
  dsh.getElementById('db')!.outerHTML = '<span id="dc" class="z">out</span>'
  assert.deepEqual(ids(nw.select('.z', dsh)), ['dc', 'dp'])
  dsh.getElementById('dbox')!.textContent = ''
  assert.deepEqual(ids(nw.select('.z', dsh)), ['dp'])
  dsh.textContent = ''
  assert.deepEqual(ids(nw.select('.z', dsh)), [])
})

test('ShadowRoot respects IDS_DUPES=false and null defaultView documents', () => {
  const { doc, nw } = createDom('<!doctype html><div id="h"></div>')
  nw.configure({ IDS_DUPES: false })
  const sh = doc.getElementById('h')!.attachShadow({ mode: 'open' })
  sh.innerHTML =
    '<div id="dup" class="first"></div><div id="dup" class="second"></div>'

  for (let i = 0; i < 3; i++) {
    assert.deepEqual(
      Array.from(nw.select('#dup', sh), e => e.className),
      ['first'],
    )
    assert.equal(nw.count('#dup', sh), 1)
    assert.equal(nw.first('#dup', sh)?.className, 'first')
    assert.deepEqual(
      Array.from(nw.select('div#dup', sh), e => e.className),
      ['first'],
    )
  }

  // Document with defaultView === null falls back cleanly
  const subDoc = doc.implementation.createHTMLDocument('sub')
  assert.equal(subDoc.defaultView, null)
  const subHost = subDoc.createElement('div')
  subDoc.body.appendChild(subHost)
  const subShadow = subHost.attachShadow({ mode: 'open' })
  subShadow.innerHTML =
    '<span id="n1" class="k"></span><span id="n2" class="k"></span>'
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(ids(nw.select('.k', subShadow)), ['n1', 'n2'])
  }
  subShadow.getElementById('n1')!.classList.remove('k')
  assert.deepEqual(ids(nw.select('.k', subShadow)), ['n2'])
})
