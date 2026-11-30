import { registerLegacy } from '../common/legacy.mts'
import assert from 'node:assert/strict'
import { test, describe, afterEach } from 'vitest'
import { JSDOM, type BinaryData, type DOMWindow } from 'jsdom'
import {
  selectByDescent,
  selectByClosest,
  selectDirectChildren,
  selectTypeUnion,
} from '../../../src/core/select/all.mts'
import { initializeApi } from '../../../src/core/initialize/api.mts'
import { initializeMatching } from '../../../src/core/initialize/matching.mts'
import { initializeRuntime } from '../../../src/core/initialize/runtime.mts'
import { createState } from '../../../src/core/state/create.mts'
import factory from '../../../dist/nwsapi.js'
import type {
  EngineState,
  EngineGlobal,
} from '../../../src/core/state/types.mts'
const windows: DOMWindow[] = []
afterEach(() => {
  for (const window of windows.splice(0)) {
    window.close()
  }
})
function build(html: string | Buffer | BinaryData | undefined) {
  const { window } = new JSDOM(html)
  windows.push(window)
  const NW = registerLegacy(factory(window))
  return { window, document: window.document, NW }
}

test('exported descent routes expose their selected paths for focused tests', () => {
  const { window } = new JSDOM(
    '<!doctype html><dl><dd><a id=a></a><code id=c></code></dd></dl>' +
      '<ul class=list><li id=item></li></ul>' +
      '<section class=card><div><a class=primary id=inside></a></div></section>',
  )
  windows.push(window)
  const engine = createState(
    window as unknown as EngineGlobal,
    factory as unknown as EngineState['Factory'],
  )
  initializeRuntime(engine)
  initializeMatching(engine)
  initializeApi(engine)
  engine.initialize(engine.doc)
  const { document } = window
  engine.hasDupes = true
  const union = selectTypeUnion(
    engine,
    'dl dd :where(a, code)',
    document,
    undefined!,
  )
  assert.deepEqual(
    Array.from(union as Element[]).map(element => element.id),
    ['a', 'c'],
  )
  assert.equal(engine.hasDupes, false)
  assert.equal(
    selectTypeUnion(engine, 'dl dd :where(a, code)', document, () => {}),
    undefined,
  )
  const closest = selectByClosest(
    engine,
    'section.card .primary',
    document,
    undefined!,
  )
  assert.deepEqual(
    Array.from(closest as Element[]).map(element => element.id),
    ['inside'],
  )
  assert.equal(
    selectByClosest(engine, 'section.card .primary', document, () => {}),
    undefined,
  )
  assert.deepEqual(
    Array.from(
      selectDirectChildren(
        engine,
        '.list > li',
        document,
        undefined!,
      ) as Element[],
    ).map(element => element.id),
    ['item'],
  )
  assert.equal(
    selectDirectChildren(engine, '.list > li', document, () => {}),
    undefined,
  )
  assert.deepEqual(
    Array.from(
      selectByDescent(
        engine,
        'dl dd :where(a, code)',
        document,
        undefined!,
      ) as Element[],
    ).map(element => element.id),
    ['a', 'c'],
  )
})

describe('a descendant chain of tags answered by descending', () => {
  test('string-like selector arguments retain normal conversion', () => {
    const { document, NW } = build('<main><a id="inside"></a></main>')
    const selector = { toString: () => 'main a' }
    assert.deepEqual(
      Array.from(NW.select(selector as unknown as string, document)).map(
        element => element.id,
      ),
      ['inside'],
    )
  })
  test('element scopes can match ancestors outside the scope', () => {
    const { document, NW } = build(
      '<main><section><a id="inside"></a></section></main>',
    )
    const scope = document.querySelector('section')!
    for (const selector of ['main a', 'section a', 'main section a'] as const) {
      assert.deepEqual(
        Array.from(NW.select(selector, scope)).map(element => element.id),
        ['inside'],
      )
    }
  })
  test('tag-class parts preserve HTML case rules', () => {
    const { document, NW } = build(
      '<!doctype html><DIV class=x><P id=p class=y></P></DIV>',
    )
    for (const selector of ['DIV.x P.y', 'div.x p.y', 'DIV.x p.y'] as const) {
      assert.deepEqual(
        Array.from(NW.select(selector, document)).map(e => e.id),
        ['p'],
      )
    }
  })

  test('narrow chains fetch descendants instead of global final candidates', () => {
    const { document, NW } = build(
      '<!doctype html><ul><li><a id=a></a></li></ul><a id=outside></a>',
    )
    const reads: string[] = []
    const original = document.getElementsByTagName.bind(document)
    document.getElementsByTagName = function (tag: string) {
      reads.push(tag)
      return original(tag)
    }
    assert.deepEqual(
      Array.from(NW.select('ul li a', document)).map(e => e.id),
      ['a'],
    )
    assert.deepEqual(
      reads,
      ['ul'],
      'only the first chain level uses a document-wide lookup',
    )
    reads.length = 0
    NW.select('ul li a', document, () => {})
    assert.ok(
      reads.includes('a'),
      'callbacks use the ordinary rightmost candidate route',
    )
  })

  test('terminal tag unions use descendant routes and preserve selector results', () => {
    const html =
      '<!doctype html><dl><dd><a id=a></a><code id=c></code>' +
      '<dl><dd><a id=nested></a></dd></dl></dd></dl>' +
      '<dd><a id=outside></a></dd>'
    const { document, NW } = build(html)
    for (const selector of [
      'dl dd :where(a, code)',
      'dl dd :is(a, code)',
      'dl dd :is(a, a)',
    ] as const) {
      assert.deepEqual(
        Array.from(NW.select(selector, document)).map(e => e.id),
        Array.from(document.querySelectorAll(selector), e => e.id),
        selector,
      )
    }
    const spyReads = (doc: Document) => {
      const reads: string[] = []
      const original = doc.getElementsByTagName.bind(doc)
      doc.getElementsByTagName = function (tag: string) {
        reads.push(tag)
        return original(tag)
      }
      return reads
    }
    const union = build(html)
    const unionReads = spyReads(union.document)
    union.NW.select('dl dd :where(a, code)', union.document)
    assert.deepEqual(unionReads, ['dd', 'a', 'dl'])
    const dedupe = build(html)
    const dedupeReads = spyReads(dedupe.document)
    assert.deepEqual(
      Array.from(dedupe.NW.select('dl dd :is(a, a)', dedupe.document)).map(
        e => e.id,
      ),
      ['a', 'nested'],
    )
    assert.deepEqual(
      dedupeReads,
      ['dl'],
      'duplicate terminal types should run the shared prefix query once',
    )
    const callbackReads = spyReads(document)
    NW.select('dl dd :where(a, code)', document, () => {})
    assert.ok(callbackReads.includes('a'), 'callbacks keep the ordinary route')
  })

  test('terminal tag unions skip empty branches and preserve NodeList output', () => {
    const { window } = new JSDOM(
      '<!doctype html><dl><dd><code id="first"></code><code id="second"></code></dd></dl>',
    )
    windows.push(window)
    const nw = registerLegacy(factory(window))
    const doc = window.document
    const selector = 'dl dd :is(a, code)'
    const expected = [...doc.querySelectorAll(selector)]
    assert.equal(expected.length, 2)
    assert.deepEqual(Array.from(nw.select(selector, doc)), expected)
    nw.configure({ NODE_LIST: true })
    const result = nw.select(selector, doc)
    assert.ok(result instanceof window.NodeList)
    assert.deepEqual(Array.from(result), expected)
  })

  test('closest class routes refresh candidates after DOM mutations', () => {
    const { document, NW } = build(
      '<!doctype html><section class="card"><a class="primary" id="first"></a></section>',
    )
    const selector = 'section.card .primary'
    const matches = () =>
      Array.from(NW.select(selector, document), element => element.id)
    assert.deepEqual(matches(), ['first'])
    const second = document.createElement('a')
    second.className = 'primary'
    second.id = 'second'
    document.querySelector('section')!.append(second)
    assert.deepEqual(matches(), ['first', 'second'])
    document.getElementById('first')!.remove()
    assert.deepEqual(matches(), ['second'])
  })

  test('simple selectors skip foreign-type scans after unrelated mutations', () => {
    const { window, document, NW } = build(
      '<!doctype html><main><p class="card" data-kind="x"></p></main>',
    )
    const descriptor = Object.getOwnPropertyDescriptor(
      window.Element.prototype,
      'localName',
    )!
    let reads = 0
    Object.defineProperty(window.Element.prototype, 'localName', {
      ...descriptor,
      get() {
        reads++
        return descriptor.get!.call(this)
      },
    })
    for (const selector of ['.card', '[data-kind="x"]']) {
      assert.equal(NW.select(selector, document).length, 1)
      document.body!.append(document.createElement('aside'))
      reads = 0
      assert.equal(NW.select(selector, document).length, 1)
      assert.equal(reads, 0, `${selector} should not inspect element types`)
    }
  })

  test('XML preserves case while HTML foreign types follow browser folding', () => {
    const { window } = new JSDOM(
      '<root><Parent><Child id="c" class="x"/></Parent></root>',
      { contentType: 'application/xml' },
    )
    windows.push(window)
    const nw = registerLegacy(factory(window))
    assert.deepEqual(
      Array.from(nw.select('Parent Child.x')).map(e => e.id),
      ['c'],
    )
    assert.deepEqual(nw.select('Parent child.x'), [])
    const html = build(
      '<!doctype html><svg><foreignObject class=x id=f></foreignObject></svg>',
    )
    for (const selector of [
      'svg foreignObject.x',
      'svg foreignobject.x',
      'svg FOREIGNOBJECT.x',
    ] as const) {
      assert.deepEqual(
        Array.from(html.NW.select(selector)).map(e => e.id),
        ['f'],
      )
    }
  })

  test('fragments and legacy mode keep the ordinary route', () => {
    const { document, NW } = build(
      '<!doctype html><ul><li><a id=a></a></li></ul>',
    )
    const fragment = document.createDocumentFragment()
    fragment.append(document.querySelector('ul')!.cloneNode(true))
    assert.deepEqual(
      Array.from(NW.select('ul li a', fragment)).map(e => e.id),
      ['a'],
    )
    NW.configure({ LEGACY: true }, true)
    const reads: string[] = []
    const original = document.getElementsByTagName.bind(document)
    document.getElementsByTagName = function (tag: string) {
      reads.push(tag)
      return original(tag)
    }
    assert.deepEqual(
      Array.from(NW.select('ul li a', document)).map(e => e.id),
      ['a'],
    )
    assert.ok(reads.includes('a'))
    assert.equal(reads.includes('ul'), false)
  })
  // 'div ul li a' matched right to left starts from every <a> in the context.
  // Descending from the leftmost tag instead returns the answer directly, so
  // these cover what the resolver would otherwise have guaranteed: document
  // order, no duplicates, scoping, and the cases that must not take the path.
  function fixture() {
    return build(
      '<!doctype html><body>' +
        '<div id=d1><ul id=u1><li id=l1><a id=a1>1</a></li></ul></div>' +
        // nested same-tag chains: the naive descent returns these twice
        '<div id=d2><div id=d3><ul id=u2><li id=l2><a id=a2>2</a>' +
        '<ul id=u3><li id=l3><a id=a3>3</a></li></ul></li></ul></div></div>' +
        '<ul id=u4><li id=l4><a id=a4>4</a></li></ul>' +
        '<a id=a5>5</a>' +
        '</body>',
    )
  }

  test('the same elements as the reference engine, in the same order', () => {
    const { document, NW } = fixture()
    for (const selector of [
      'div ul li a',
      'div div ul li a',
      'ul li a',
      'body a',
      'div ul',
      'ul li',
      'body div div',
      'html body ul li a',
    ] as const) {
      const mine = Array.from(NW.select(selector, document)).map(
        node => node.id,
      )
      const reference = Array.from(
        document.querySelectorAll(selector),
        (node: Element) => node.id,
      )
      assert.deepEqual(mine, reference, selector)
    }
  })

  test('a nested match is returned once', () => {
    // u3 sits inside u2, so a3 is reachable through both; descending level by
    // level would collect it twice without the containment check.
    const { document, NW } = fixture()
    assert.deepEqual(
      Array.from(NW.select('ul li a', document)).map(node => node.id),
      ['a1', 'a2', 'a3', 'a4'],
    )
    assert.deepEqual(
      Array.from(NW.select('ul ul li a', document)).map(node => node.id),
      ['a3'],
    )
  })

  test('scoped to an element, and to a detached subtree', () => {
    const { document, NW } = fixture()
    const scope = document.getElementById('d2')
    assert.deepEqual(
      Array.from(NW.select('ul li a', scope!)).map(node => node.id),
      ['a2', 'a3'],
    )
    assert.deepEqual(
      Array.from(
        scope!.querySelectorAll('ul li a'),
        (node: Element) => node.id,
      ),
      ['a2', 'a3'],
    )

    const detached = document.createElement('div')
    detached.innerHTML = '<ul><li><a id=x>x</a></li></ul>'
    assert.deepEqual(
      Array.from(NW.select('ul li a', detached)).map(node => node.id),
      ['x'],
    )
  })

  test('a callback still sees every match', () => {
    // The descent returns the answer rather than a candidate list, so a query
    // carrying a callback has to stay on the ordinary path.
    const { document, NW } = fixture()
    const seen: string[] = []
    const found = NW.select('ul li a', document, node => seen.push(node.id))
    assert.deepEqual(
      Array.from(found).map(node => node.id),
      ['a1', 'a2', 'a3', 'a4'],
    )
    assert.deepEqual(seen, ['a1', 'a2', 'a3', 'a4'])
  })

  test('first() returns the first in tree order', () => {
    const { document, NW } = fixture()
    assert.equal(NW.first('div ul li a', document)!.id, 'a1')
    assert.equal(NW.first('ul ul li a', document)!.id, 'a3')
    assert.equal(NW.first('div span a', document), null)
  })

  test('a chain that is not plain tags is unaffected', () => {
    const { document, NW } = fixture()
    for (const selector of [
      'div.x ul li a',
      'div ul li a.y',
      'div > ul li a',
      'div ul li a:first-child',
    ] as const) {
      const mine = Array.from(NW.select(selector, document)).map(
        node => node.id,
      )
      const reference = Array.from(
        document.querySelectorAll(selector),
        (node: Element) => node.id,
      )
      assert.deepEqual(mine, reference, selector)
    }
  })

  // A level wide enough to matter is routed by counting how many elements of
  // the last part the context holds, so these cover the wide shapes and the
  // one hazard the counting brings: a count outliving the document it
  // describes.
  function wide(inner: (index: number) => string, tail = '') {
    let html = '<!doctype html><body>'
    for (let i = 0; i < 200; ++i) {
      html += `<ul id=u${i}><li id=l${i}>${inner(i)}</li></ul>`
    }
    return build(`${html}${tail ?? ''}</body>`)
  }

  test('a level too wide for the budget answers the same', () => {
    const { document, NW } = wide(
      i => `<a id=a${i}>${i}</a>`,
      '<a id=loose>x</a>',
    )
    for (const selector of [
      'ul li a',
      'ul li',
      'body ul li a',
      'body li a',
    ] as const) {
      const mine = Array.from(NW.select(selector, document)).map(
        node => node.id,
      )
      const reference = Array.from(
        document.querySelectorAll(selector),
        (node: Element) => node.id,
      )
      assert.deepEqual(mine, reference, selector)
      assert.ok(mine.length > 0, selector)
    }
  })

  test('a count taken before a change does not decide the answer', () => {
    // Nothing of the last part is in the document, so the count taken on the
    // first query is zero. It may pick the route for the second query and
    // must not stand in for its answer.
    const { document, NW } = wide(() => '')
    assert.deepEqual(NW.select('ul li a', document), [])

    const link = document.createElement('a')
    link.id = 'late'
    document.getElementById('l7')!.append(link)
    assert.deepEqual(
      Array.from(NW.select('ul li a', document)).map(node => node.id),
      ['late'],
    )

    link.remove()
    assert.deepEqual(NW.select('ul li a', document), [])
  })
})
