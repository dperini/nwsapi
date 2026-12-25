import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { onTestFinished, test, vi } from 'vitest'
import factory from '../../../../../dist/nwsapi.js'
import {
  getOrBuildSoaSnapshot,
  getSoaSnapshot,
  isShadowRoot,
  isSoaRoot,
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

test('ShadowRoot detection excludes plain detached DocumentFragment and builds multi-root SoA snapshot', () => {
  const { doc } = createDom(
    '<!doctype html><main id="light"><div id="host"></div></main>',
  )
  const host = doc.getElementById('host')!
  const shadow = attachMultiRootShadow(host)
  const frag = doc.createDocumentFragment()
  const fragDiv = doc.createElement('div')
  fragDiv.id = 'frag-only'
  frag.appendChild(fragDiv)

  assert.equal(isShadowRoot(shadow), true)
  assert.equal(isSoaRoot(shadow), true)
  assert.equal(isShadowRoot(doc), false)
  assert.equal(isSoaRoot(doc), true)
  assert.equal(isShadowRoot(frag), false)
  assert.equal(isSoaRoot(frag), false)
  assert.equal(isShadowRoot(host), false)

  const engine = makeDirectEngine(doc)
  // Plain DocumentFragment must never use SoA.
  assert.equal(selectSoa(engine, 'div', frag), undefined)

  // Warm ShadowRoot snapshot on 2nd query.
  assert.equal(selectSoa(engine, '.item', shadow), undefined)
  const items = selectSoa(engine, '.item', shadow)
  assert.deepEqual(ids(items), ['sh-title', 'sh-a', 'sh-b', 'sh-foot'])

  const shadowSnap = getSoaSnapshot(engine, shadow)!
  assert.equal(shadowSnap.isShadowRoot, true)
  assert.equal(shadowSnap.rootChildCount, 3)
  assert.equal(shadowSnap.nodes.length, 10)
  assert.equal(shadowSnap.parentIdx[0], -1)
  assert.equal(shadowSnap.childIndex[0], 1)
  assert.equal(shadowSnap.nextSiblingIdx[0], 2)
  assert.equal(shadowSnap.parentIdx[2], -1)
  assert.equal(shadowSnap.childIndex[2], 2)
  assert.equal(shadowSnap.prevSiblingIdx[2], 0)
  assert.equal(shadowSnap.nextSiblingIdx[2], 8)
  assert.equal(shadowSnap.parentIdx[8], -1)
  assert.equal(shadowSnap.childIndex[8], 3)
  assert.equal(shadowSnap.prevSiblingIdx[8], 2)
  assert.equal(shadowSnap.nextSiblingIdx[8], -1)

  const docSnap = getOrBuildSoaSnapshot(engine, doc)!
  assert.equal(docSnap.isShadowRoot, false)
  assert.equal(docSnap.rootChildCount, 1)

  resetSoaState(engine, shadow)
  resetSoaState(engine, doc)
})

test('Light-DOM Document fast path does not call getRootNode()', () => {
  const { doc, nw } = createDom(
    '<!doctype html><main id="m"><div id="a" class="x"></div><div id="b" class="x"></div></main>',
  )
  const docSpy = vi.spyOn(doc, 'getRootNode')
  const mainEl = doc.getElementById('m')!
  const elSpy = vi.spyOn(mainEl, 'getRootNode')

  assert.deepEqual(ids(nw.select('.x', doc)), ['a', 'b'])
  assert.deepEqual(ids(nw.select('.x', doc)), ['a', 'b'])
  assert.deepEqual(ids(nw.select('.x', doc)), ['a', 'b'])
  assert.equal(nw.count('.x', doc), 2)
  assert.equal(nw.first('.x', doc)?.id, 'a')
  assert.equal(nw.match('.x', doc.getElementById('a')!), true)
  assert.deepEqual(ids(nw.select('.x', mainEl)), ['a', 'b'])
  assert.deepEqual(ids(nw.select('.x', mainEl)), ['a', 'b'])

  assert.equal(docSpy.mock.calls.length, 0)
  assert.equal(elSpy.mock.calls.length, 0)
})

for (const domHooks of [false, true]) {
  test(`ShadowRoot full API parity and CSS Selectors 4 semantics (DOM_HOOKS=${domHooks})`, () => {
    const { doc, nw } = createDom(
      '<!doctype html><body class="dark"><div id="light-dup" class="item"></div>' +
        '<div id="host" class="themed"><span id="slotted-1" slot="lead">Slotted</span></div></body>',
    )
    nw.configure({ DOM_HOOKS: domHooks })
    const host = doc.getElementById('host')!
    const shadow = attachMultiRootShadow(host)
    const shMain = shadow.getElementById('sh-main')!
    const shHead = shadow.getElementById('sh-head')!
    const shFoot = shadow.getElementById('sh-foot')!
    const shA = shadow.getElementById('sh-a')!
    const shB = shadow.getElementById('sh-b')!
    const shC = shadow.getElementById('sh-c')!

    for (let i = 0; i < 3; i++) {
      assert.deepEqual(ids(nw.select('.item', shadow)), [
        'sh-title',
        'sh-a',
        'sh-b',
        'sh-foot',
      ])
      assert.deepEqual(ids(nw.select('.item', doc)), ['light-dup'])
    }

    // :root NEVER matches inside ShadowRoot.
    for (const rootSel of [
      ':root',
      'header:root',
      ':root > *',
      ':root .item',
    ]) {
      assert.deepEqual(nw.select(rootSel, shadow), [], `select ${rootSel}`)
      assert.deepEqual(
        nw.selectReadonly(rootSel, shadow),
        [],
        `selectReadonly ${rootSel}`,
      )
      assert.equal(nw.first(rootSel, shadow), null, `first ${rootSel}`)
      assert.equal(nw.count(rootSel, shadow), 0, `count ${rootSel}`)
    }
    assert.deepEqual(ids(nw.select(':root, .active', shadow)), ['sh-a'])
    assert.equal(nw.match(':root', shHead), false)
    assert.equal(nw.match(':root', shMain), false)
    assert.equal(nw.match(':root', doc.documentElement), true)

    // Positional pseudos on top-level multi-root shadow children + nested children.
    const posChecks: Array<[string, string[]]> = [
      ['.top:first-child', ['sh-head']],
      ['.top:last-child', ['sh-foot']],
      ['.top:only-child', []],
      ['.top:nth-child(2)', ['sh-main']],
      ['.top:nth-last-child(2)', ['sh-main']],
      ['.top:nth-child(odd)', ['sh-head', 'sh-foot']],
      ['.top:nth-last-child(1)', ['sh-foot']],
      ['.top:first-of-type', ['sh-head', 'sh-main', 'sh-foot']],
      ['.top:only-of-type', ['sh-head', 'sh-main', 'sh-foot']],
      ['header + section', ['sh-main']],
      ['header ~ footer', ['sh-foot']],
      ['header:has(+ section)', ['sh-head']],
      ['header:has(~ footer)', ['sh-head']],
      ['#sh-main > :first-child', ['sh-a']],
      ['#sh-main > :last-child', ['sh-c']],
      ['#sh-main > :nth-child(2)', ['sh-b']],
      ['#sh-main > :nth-last-child(2)', ['sh-b']],
      ['#sh-main > div:first-of-type', ['sh-a']],
      ['#sh-main > div:last-of-type', ['sh-b']],
      ['#sh-main > p:only-of-type', ['sh-c']],
      ['#sh-main > div:nth-of-type(2)', ['sh-b']],
      ['#sh-main > div:nth-last-of-type(2)', ['sh-a']],
    ]
    for (const [sel, expected] of posChecks) {
      assert.deepEqual(ids(nw.select(sel, shadow)), expected, `select ${sel}`)
      assert.deepEqual(
        ids(nw.selectReadonly(sel, shadow)),
        expected,
        `selectReadonly ${sel}`,
      )
      assert.equal(nw.count(sel, shadow), expected.length, `count ${sel}`)
      assert.equal(
        nw.first(sel, shadow)?.id ?? null,
        expected[0] ?? null,
        `first ${sel}`,
      )
    }

    // match() on top-level and nested shadow elements.
    assert.equal(nw.match(':first-child', shHead), true)
    assert.equal(nw.match(':last-child', shHead), false)
    assert.equal(nw.match(':only-child', shHead), false)
    assert.equal(nw.match(':nth-child(2)', shMain), true)
    assert.equal(nw.match(':nth-last-child(2)', shMain), true)
    assert.equal(nw.match(':last-child', shFoot), true)
    assert.equal(nw.match(':nth-child(3)', shFoot), true)
    assert.equal(nw.match('section > .item.active', shA), true)
    assert.equal(nw.match('section > .item:nth-child(2)', shB), true)
    assert.equal(nw.match('p:only-of-type', shC), true)

    // Element-rooted queries inside ShadowRoot.
    assert.deepEqual(ids(nw.select('.item', shMain)), ['sh-a', 'sh-b'])
    assert.equal(nw.count('.item', shMain), 2)
    assert.equal(nw.first('.item', shMain)?.id, 'sh-a')
    assert.deepEqual(ids(nw.selectReadonly('.item', shMain)), ['sh-a', 'sh-b'])

    // Single-child ShadowRoot: :only-child matches sole top-level child, :root never matches.
    const singleHost = doc.createElement('div')
    doc.body.appendChild(singleHost)
    const singleShadow = singleHost.attachShadow({ mode: 'open' })
    singleShadow.innerHTML = '<div id="sole" class="solo"></div>'
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(ids(nw.select(':only-child', singleShadow)), ['sole'])
      assert.deepEqual(ids(nw.select(':first-child', singleShadow)), ['sole'])
      assert.deepEqual(ids(nw.select(':last-child', singleShadow)), ['sole'])
      assert.deepEqual(nw.select(':root', singleShadow), [])
    }
    const soleEl = singleShadow.getElementById('sole')!
    assert.equal(nw.match(':only-child', soleEl), true)
    assert.equal(nw.match(':root', soleEl), false)

    // Shadow-specific CSS Selectors 4 pseudos remain 100% spec-accurate alongside warm SoA.
    assert.deepEqual(nw.select(':host', shadow), [])
    assert.deepEqual(ids(nw.select(':host > .top', shadow)), [
      'sh-head',
      'sh-main',
      'sh-foot',
    ])
    assert.deepEqual(ids(nw.select(':host(.themed) > header', shadow)), [
      'sh-head',
    ])
    assert.deepEqual(nw.select(':host(.missing) > header', shadow), [])
    assert.deepEqual(ids(nw.select(':host-context(.dark) > footer', shadow)), [
      'sh-foot',
    ])
    assert.deepEqual(nw.select(':host-context(.nope) > footer', shadow), [])
    assert.deepEqual(nw.select('::slotted(span)', shadow), [])
    assert.deepEqual(nw.select('::part(action)', doc), [])
    assert.equal(
      nw.match(':has-slotted(span)', shadow.querySelector('slot')!),
      true,
    )
    assert.deepEqual(nw.select(':scope', shadow), [])
    assert.deepEqual(nw.select(':scope > .top', shadow), [])
    assert.deepEqual(ids(nw.select(':scope > .item', shMain)), ['sh-a', 'sh-b'])
    assert.equal(nw.match(':scope', shMain), true)

    // prepare() on ShadowRoot and shadow descendant Element.
    const prepShadow = nw.prepare('.top:nth-last-child(odd)', shadow)
    assert.deepEqual(ids(prepShadow.select()), ['sh-head', 'sh-foot'])
    assert.deepEqual(ids(prepShadow.selectReadonly()), ['sh-head', 'sh-foot'])
    assert.equal(prepShadow.count(), 2)
    assert.equal(prepShadow.first()?.id, 'sh-head')
    const prepElem = nw.prepare('.item', shMain)
    assert.deepEqual(ids(prepElem.select()), ['sh-a', 'sh-b'])
    assert.equal(prepElem.count(), 2)

    // batch() on ShadowRoot (including mixed scopes: shadow descendant + light DOM).
    nw.batch(shadow, q => {
      assert.deepEqual(ids(q.select('.item')), [
        'sh-title',
        'sh-a',
        'sh-b',
        'sh-foot',
      ])
      assert.equal(q.count('.top:last-child'), 1)
      assert.equal(q.first('.top:nth-child(2)')?.id, 'sh-main')
      assert.deepEqual(q.select(':root'), [])
      assert.deepEqual(ids(q.select('.item', shMain)), ['sh-a', 'sh-b'])
      assert.deepEqual(ids(q.select('.item', doc)), ['light-dup'])
    })

    // SelectorSet on ShadowRoot.
    const set = nw.compileSet([
      ':root',
      '.top:first-child',
      '.top:last-child',
      '#sh-main > .item',
      'div[data-k="2"]',
    ])
    const allRes = set.matchAll(shadow)
    assert.deepEqual(ids(allRes.matches[0]), [])
    assert.deepEqual(ids(allRes.matches[1]), ['sh-head'])
    assert.deepEqual(ids(allRes.matches[2]), ['sh-foot'])
    assert.deepEqual(ids(allRes.matches[3]), ['sh-a', 'sh-b'])
    assert.deepEqual(ids(allRes.matches[4]), ['sh-b'])
    const roRes = set.matchAllReadonly(shadow)
    assert.deepEqual(ids(roRes.matches[3]), ['sh-a', 'sh-b'])
    assert.deepEqual(set.matchElement(shHead), [1])
    assert.deepEqual(set.matchElement(shFoot), [2])
    assert.deepEqual(set.matchElement(shB), [3, 4])
    assert.deepEqual(
      set.cascade(shB).map(m => m.index),
      [4, 3],
    )
    assert.deepEqual(set.matchElement(doc.documentElement), [0])
  })
}
