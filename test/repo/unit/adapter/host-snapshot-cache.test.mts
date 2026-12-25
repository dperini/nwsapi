import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { test } from 'vitest'
import { row } from '../../../../src/adapter/native-query-host/rows.mts'
import { collectHostSnapshot } from '../../../../src/adapter/native-query-host/snapshot.mts'
import type { SnapshotOptions } from '../../../../src/adapter/native-query-host/types.mts'
import { queryNativeHost } from '../../../../src/adapter/native-query.mts'
import {
  createWasmInstalledQuery,
  type WasmQueryModule,
} from '../../../../src/adapter/wasm-query.mts'

test('WASM adapter patches persistent snapshot attributes incrementally without rebuilding', () => {
  const { window } = new JSDOM(
    '<!doctype html><html><body><div id="box"><span data-state="a">hi</span></div></body></html>',
  )
  let constructed = 0
  const patches: Array<{
    index: number
    name: string
    value: string | undefined
  }> = []

  const wasm = {
    compile_host_selector() {
      return { free() {} }
    },
    BrowserSnapshot: class {
      constructor() {
        constructed++
      }
      set_ids_dupes() {}
      set_route_planner() {}
      set_route_planner_host() {}
      push_node() {
        return true
      }
      push_nodes_flat(meta: Uint32Array) {
        return Math.floor(meta.length / 6)
      }
      push_attrs_and_flags_flat() {
        return true
      }
      patch_attribute(index: number, name: string, value: string | undefined) {
        patches.push({ index, name, value })
        return true
      }
      set_attribute() {
        return true
      }
      set_form_property() {
        return true
      }
      set_target() {
        return true
      }
      set_custom_element_defined() {
        return true
      }
      set_directionality() {
        return true
      }
      set_has_child() {
        return true
      }
      set_has_offset_dimensions() {
        return true
      }
      set_host_states() {
        return true
      }
      query() {
        return new Uint32Array()
      }
      free() {}
    },
  } satisfies WasmQueryModule

  const query = createWasmInstalledQuery(
    wasm,
    window.document,
    () => 'ltr',
    undefined,
    false,
    () => false,
    () => true,
    () => true,
    () => true,
    () => undefined,
    () => 16,
    () => 1024 * 1024,
    () => false,
    () => false,
    () => false,
    () => undefined,
    () => undefined,
  )

  const span = window.document.querySelector('span')!
  assert.deepEqual(query('select', 'span', window.document), [])
  assert.equal(constructed, 1)

  span.setAttribute('data-state', 'b')
  assert.deepEqual(query('select', 'span', window.document), [])
  assert.equal(constructed, 1)
  assert.equal(patches.length, 1)
  assert.equal(patches[0]!.name, 'data-state')
  assert.equal(patches[0]!.value, 'b')

  span.removeAttribute('data-state')
  assert.deepEqual(query('select', 'span', window.document), [])
  assert.equal(constructed, 1)
  assert.equal(patches.length, 2)
  assert.equal(patches[1]!.name, 'data-state')
  assert.equal(patches[1]!.value, undefined)

  query.clearCache?.()
  window.close()
})

test('persistent host snapshot does not thrash when flat create falls back to structured create', () => {
  const { window } = new JSDOM(
    '<!doctype html><html><body><div id="w"><span>ok</span></div></body></html>',
  )
  let flatCalls = 0
  let structuredCalls = 0
  let queryCalls = 0

  const binding = {
    directionality: () => 'ltr' as const,
    jquery: false,
    notEqualOperator: () => false,
    forgiving: true,
    idsDupes: true,
    routePlanner: true,
    routePlannerHost: undefined,
    customBulkHasPlanner: false,
    customResolvers: false,
    usesCustomResolver: () => false,
    customOperatorForSelector: () => undefined,
    supportsHostSelector: () => true,
    createHostSnapshotFlat: () => {
      flatCalls++
      return 0
    },
    createHostSnapshot: () => {
      structuredCalls++
      return 2
    },
    queryHostSnapshot: () => {
      queryCalls++
      return new Uint32Array()
    },
    releaseHostSnapshot: () => {},
    queryHost: () => new Uint32Array(),
  }

  assert.deepEqual(
    queryNativeHost(
      binding,
      window.document,
      'select',
      'span',
      window.document,
    ),
    [],
  )
  assert.deepEqual(
    queryNativeHost(
      binding,
      window.document,
      'select',
      'span',
      window.document,
    ),
    [],
  )
  assert.equal(flatCalls, 1)
  assert.equal(structuredCalls, 1)
  assert.equal(queryCalls, 2)
  window.close()
})

function stubSnapshotOptions(doc: Document): SnapshotOptions {
  return {
    document: doc,
    context: doc,
    root: doc,
    xmlDocument: false,
    targetId: undefined,
    registry: undefined,
    binding: {
      jquery: false,
      notEqualOperator: () => false,
      forgiving: true,
      idsDupes: true,
      routePlanner: false,
      routePlannerHost: undefined,
      customBulkHasPlanner: false,
      customResolvers: false,
      usesCustomResolver: () => false,
      customOperatorForSelector: () => undefined,
      supportsHostSelector: () => true,
      queryHost: () => new Uint32Array(),
    },
    selector: 'div',
    selectorStatesRequired: false,
    visibilityRequired: false,
  }
}

function fakeHtmlElement(
  attrs: Array<{ name: string; value: string; namespaceURI: string | null }>,
): Element {
  return {
    nodeType: 1,
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    prefix: null,
    localName: 'div',
    firstChild: null,
    id: '',
    getAttribute: () => null,
    attributes: {
      length: attrs.length,
      item: (index: number) => attrs[index] ?? null,
    },
  } as unknown as Element
}

test('modernHostAttributes handles 0, 1, 2..8, >8, duplicate, uppercase, and namespaced attrs', () => {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>')
  const options = stubSnapshotOptions(window.document)

  const zero = row(fakeHtmlElement([]), 0, options)
  assert.deepEqual(zero?.attrs, [])

  const one = row(
    fakeHtmlElement([{ name: 'data-a', value: '1', namespaceURI: null }]),
    0,
    options,
  )
  assert.equal(one?.attrs?.length, 1)

  const five = row(
    fakeHtmlElement(
      Array.from({ length: 5 }, (_, i) => ({
        name: `data-k${i}`,
        value: String(i),
        namespaceURI: null,
      })),
    ),
    0,
    options,
  )
  assert.equal(five?.attrs?.length, 5)

  const dupSmall = row(
    fakeHtmlElement([
      { name: 'data-a', value: '1', namespaceURI: null },
      { name: 'data-a', value: '2', namespaceURI: null },
    ]),
    0,
    options,
  )
  assert.equal(dupSmall, undefined)

  const ten = row(
    fakeHtmlElement(
      Array.from({ length: 10 }, (_, i) => ({
        name: `data-m${i}`,
        value: String(i),
        namespaceURI: null,
      })),
    ),
    0,
    options,
  )
  assert.equal(ten?.attrs?.length, 10)

  const dupLarge = row(
    fakeHtmlElement([
      ...Array.from({ length: 9 }, (_, i) => ({
        name: `data-m${i}`,
        value: String(i),
        namespaceURI: null,
      })),
      { name: 'data-m0', value: 'dup', namespaceURI: null },
    ]),
    0,
    options,
  )
  assert.equal(dupLarge, undefined)

  const upperHtml = row(
    fakeHtmlElement([{ name: 'Data-A', value: '1', namespaceURI: null }]),
    0,
    options,
  )
  assert.equal(upperHtml, undefined)

  const nsId = row(
    fakeHtmlElement([
      { name: 'id', value: 'x', namespaceURI: 'http://example.com/ns' },
    ]),
    0,
    options,
  )
  assert.equal(nsId, undefined)

  const nsOther = row(
    fakeHtmlElement([
      {
        name: 'href',
        value: '#a',
        namespaceURI: 'http://www.w3.org/1999/xlink',
      },
    ]),
    0,
    options,
  )
  assert.equal(nsOther?.attrs?.length, 1)
  assert.ok(nsOther?.attrs?.[0]?.namespace)

  window.close()
})

test('collectHostSnapshot falls back cleanly when lastElementChild or previousElementSibling is undefined', () => {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>')
  const child = Object.assign(fakeHtmlElement([]), {
    childNodes: { length: 0, item: () => null },
    lastElementChild: null,
    previousElementSibling: undefined,
  }) as unknown as Element

  const rootWithUndefinedLastChild = Object.assign(fakeHtmlElement([]), {
    lastElementChild: undefined,
    childNodes: {
      length: 1,
      item: (index: number) => (index === 0 ? child : null),
    },
  }) as unknown as Element

  const options = {
    ...stubSnapshotOptions(window.document),
    context: rootWithUndefinedLastChild,
    root: rootWithUndefinedLastChild,
  }
  const snap = collectHostSnapshot(options)
  assert.ok(snap)
  assert.equal(snap.nodes.length, 2)
  assert.equal(snap.nodes[1], child)

  const rootWithChild = Object.assign(fakeHtmlElement([]), {
    lastElementChild: child,
    childNodes: {
      length: 1,
      item: (index: number) => (index === 0 ? child : null),
    },
  }) as unknown as Element
  const snap2 = collectHostSnapshot({
    ...options,
    context: rootWithChild,
    root: rootWithChild,
  })
  assert.ok(snap2)
  assert.equal(snap2.nodes.length, 2)
  assert.equal(snap2.nodes[1], child)

  window.close()
})

test('collectHostSnapshot emits directionRtl=false for LTR overrides inside RTL subtrees while omitting default LTR', () => {
  const { window } = new JSDOM(
    '<!doctype html><html><body><p id="plain"></p><div id="rtl" dir="rtl"><span id="override">hello</span></div></body></html>',
  )
  const doc = window.document
  const plain = doc.getElementById('plain')!
  const rtl = doc.getElementById('rtl')!
  const override = doc.getElementById('override')!
  const base = stubSnapshotOptions(doc)
  const options: SnapshotOptions = {
    ...base,
    binding: {
      ...base.binding,
      directionality: el => (el === rtl ? 'rtl' : 'ltr'),
    },
  }
  const snap = collectHostSnapshot(options)
  assert.ok(snap)
  const plainRow = snap.rows[snap.nodes.indexOf(plain)]!
  const rtlRow = snap.rows[snap.nodes.indexOf(rtl)]!
  const overrideRow = snap.rows[snap.nodes.indexOf(override)]!
  assert.equal(plainRow.directionRtl, undefined)
  assert.equal(rtlRow.directionRtl, true)
  assert.equal(overrideRow.directionRtl, false)
  window.close()
})
