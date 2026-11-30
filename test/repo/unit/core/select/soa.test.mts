import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { JSDOM, type DOMWindow } from 'jsdom'
import factory from '../../../../../dist/nwsapi.js'
import { getSoaSnapshot } from '../../../../../src/core/cache/soa.mts'
import { selectSoa, firstSoa } from '../../../../../src/core/select/soa.mts'
import type { EngineState } from '../../../../../src/core/state/types.mts'
import { registerLegacy } from '../../../common/legacy.mts'

const windows: DOMWindow[] = []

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
    primordials: {
      MapCtor: Map,
      WeakMapCtor: WeakMap,
    },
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
  const listDense = snap.nodeToDense.get(list)!
  assert.equal(
    snap.subtreeEnd[listDense],
    snap.nodeToDense.get(doc.getElementById('b')!)! + 1,
  )

  assert.deepEqual(
    Array.from(nw.select('ul.list > li.item:not(.active)', doc), e => e.id),
    ['b'],
  )
  doc.getElementById('b')!.className = 'item active'
  assert.deepEqual(
    Array.from(nw.select('ul.list > li.item:not(.active)', doc), e => e.id),
    [],
  )
  doc.getElementById('b')!.id = 'b2'
  assert.equal(nw.first('ul > li#b2', doc)?.id, 'b2')

  const added = doc.createElement('li')
  added.id = 'c'
  added.className = 'item'
  list.append(added)
  assert.equal(getSoaSnapshot(engine, doc), undefined)
  assert.ok(getSoaSnapshot(engine, doc))
  assert.deepEqual(
    Array.from(nw.select('ul.list > li.item:not(.active)', doc), e => e.id),
    ['c'],
  )
})

test('multi-arm, positional pseudos, template skipping, and element scoping', () => {
  const { window, doc, nw } = setup(
    '<!doctype html><section class="outer"><div id="scope" class="wrap"><h2 id="h"></h2><p id="p1" class="a"></p><p id="p2" class="b"></p><span id="s1"></span></div><template><div class="wrap"><p id="tpl"></p></div></template></section>',
  )
  // Warm past 2nd-query gate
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
      Array.from(nw.select(selector, doc), e => e.id),
      Array.from(
        doc.querySelectorAll(selector.replace(':matches(', ':is(')),
        e => e.id,
      ),
      selector,
    )
    assert.equal(
      nw.first(selector, doc)?.id ?? null,
      doc.querySelector(selector.replace(':matches(', ':is('))?.id ?? null,
      `first(${selector})`,
    )
  }

  // Element-rooted query matches outer ancestors
  const scope = doc.getElementById('scope')!
  assert.deepEqual(
    Array.from(nw.select('.outer .a', scope), e => e.id),
    ['p1'],
  )

  // NodeList wrapper
  nw.configure({ NODE_LIST: true })
  const nodeList = nw.select('h2, p.a', doc)
  assert.ok(nodeList instanceof window.NodeList)
  assert.deepEqual(
    Array.from(nodeList, e => e.id),
    ['h', 'p1'],
  )
})

test('30-class Smi bitmask overflow and unsupported selector/context fallbacks', () => {
  const classes = Array.from({ length: 30 }, (_, i) => `c${i}`)
  const { doc, nw } = setup(
    `<!doctype html><div id="d1" class="${classes.join(' ')}"></div><div id="d2" class="c0"></div>`,
  )
  const engine = makeDirectEngine(doc)
  // Gate: 1st query undefined, 2nd ready
  assert.equal(selectSoa(engine, 'div.c0', doc), undefined)
  assert.deepEqual(
    selectSoa(engine, 'div.c0', doc)?.map(e => e.id),
    ['d1', 'd2'],
  )

  // Trigger overflow (>30 distinct classes) via class mutation
  doc.getElementById('d2')!.className = 'c30'
  // Non-class SoA query still works when classExact === false
  assert.deepEqual(
    selectSoa(engine, 'div#d2', doc)?.map(e => e.id),
    ['d2'],
  )
  // Class SoA query falls back cleanly when classExact === false
  assert.equal(selectSoa(engine, 'div.c30', doc), undefined)

  // Unsupported syntax & ChainPhase rejection return undefined
  for (const bad of [
    'div[id]',
    'div + div',
    'div ~ div',
    'div:has(span)',
    'div:nth-of-type(1)',
    'div\\:x',
    'svg|rect',
    'div:unknown',
    '*',
    'div > *',
    'section > div p',
    'div:nth-child(2n+1 of .c0)',
    'div:first-child:last-child',
  ]) {
    assert.equal(selectSoa(engine, bad, doc), undefined, bad)
  }

  // Disconnected element & DocumentFragment fall back cleanly
  const detached = doc.createElement('div')
  detached.innerHTML = '<span class="c0"></span>'
  assert.equal(selectSoa(engine, 'span.c0', detached), undefined)
  const frag = doc.createDocumentFragment()
  assert.equal(selectSoa(engine, 'div#d1', frag), undefined)

  // IDS_DUPES === false on single-arm document-rooted #id falls back
  engine.Config.IDS_DUPES = false
  assert.equal(selectSoa(engine, '#d1', doc), undefined)
  assert.equal(selectSoa(engine, 'div#d1', doc), undefined)
  engine.Config.IDS_DUPES = true

  // Extensions bypass SoA
  engine.hasExtensions = true
  assert.equal(selectSoa(engine, 'div#d1', doc), undefined)
  assert.equal(firstSoa(engine, 'div#d1', doc), undefined)

  // first() callback runs when SoA handles first()
  nw.select('div#d1', doc)
  let seen: string | null = null
  const firstMatch = nw.first('div#d2, div#d1', doc, el => {
    seen = el.id
  })
  assert.equal(firstMatch?.id, 'd1')
  assert.equal(seen, 'd1')
})
