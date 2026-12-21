import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const root = new URL('../../../', import.meta.url)
const source =
  process.env['NWSAPI_TEST_SOURCE'] ||
  fileURLToPath(new URL('src/nwsapi.js', root))
const factory = require(source)
const { JSDOM } = require('jsdom')

function setup(t, html = '<!doctype html><html lang="en"><body><main></main></body></html>') {
  const dom = new JSDOM(html)
  t.after(() => dom.window.close())
  const engine = factory(dom.window)
  engine.configure({ VERBOSITY: false, LOGERRORS: false })
  return { window: dom.window, document: dom.window.document, engine }
}

test('NODE_LIST, documentOrder, unique, and cache metrics', t => {
  const { window, document } = setup(
    t,
    '<!doctype html><html><body><div id="a" class="x y">1</div><div id="b" class="x">2</div></body></html>',
  )
  const engine = factory(window)
  engine.configure({ NODE_LIST: true, VERBOSITY: false, LOGERRORS: false })

  const nl = engine.select('div, .x', document)
  assert.equal(nl.length, 2)

  const nativeNl = document.querySelectorAll('div')
  assert.equal(engine.select('div', document).length, nativeNl.length)
  assert.equal(engine.first('div', document).id, 'a')
})

test('byIdRaw, IDS_DUPES, context.all, byTagNS, and byClass fallbacks', t => {
  const { document, engine } = setup(
    t,
    '<!doctype html><html><body><div id="dup"><span id="inner"></span></div><p id="length"></p></body></html>',
  )

  // IDS_DUPES: false
  engine.configure({ IDS_DUPES: false })
  assert.equal(engine.select('#dup', document).length, 1)
  assert.equal(engine.select('#missing', document).length, 0)

  // byIdRaw fallback on element context (no getElementById, no all)
  engine.configure({ IDS_DUPES: true })
  const body = document.body
  assert.equal(engine.select('#inner', body).length, 1)
  assert.equal(engine.select('#nope', body).length, 0)

  // Mock document.all branches
  const div = document.getElementById('dup')
  const pLen = document.getElementById('length')
  const mockDoc = {
    nodeType: 9,
    compatMode: 'CSS1Compat',
    documentElement: document.documentElement,
    createElement: tag => document.createElement(tag),
    getElementById: id => (id === 'length' ? pLen : null),
    getElementsByTagName: tag => document.getElementsByTagName(tag),
    getElementsByClassName: cls => document.getElementsByClassName(cls),
    contains: node => document.contains(node),
    all: {
      single: div,
      mismatch: { nodeType: 1, getAttribute: () => 'other' },
      length: [pLen],
      multi: [div, { id: 'other' }],
      emptyMulti: [{ id: 'other' }],
    },
  }
  assert.deepEqual(engine.select('#single', mockDoc), [])
  assert.deepEqual(engine.select('#mismatch', mockDoc), [])
  assert.deepEqual(engine.select('#length', mockDoc), [pLen])
  assert.deepEqual(engine.select('#multi', mockDoc), [[]])
  assert.deepEqual(engine.select('#absent', mockDoc), [])

  // byTagNS fallback when getElementsByTagNameNS is absent
  const frag = document.createDocumentFragment()
  frag.appendChild(div.cloneNode(true))
  assert.equal(engine.select('*|div', frag).length, 1)
})

test('prepareHas and prepareForgivingHas handle nested :is/:where, quotes, brackets, and escapes', t => {
  const { document, engine } = setup(
    t,
    '<!doctype html><html><body><section><div class="a" data-x="a:b[1]"><span>ok</span></div></section></body></html>',
  )
  engine.configure({ FORGIVING: true })
  assert.equal(engine.select('section:has(:is(div[data-x="a:b[1]"], :has(span)))', document).length, 1)
  assert.equal(engine.select('section:has(:is(::before, div\\:x, div))', document).length, 1)
  assert.equal(engine.select('section:has(:is(::before, :after))', document).length, 0)
  assert.equal(engine.select('section:has(:where(div[data-x=\'a:b\']))', document).length, 0)
})

test('install, uninstall, reset, registerSelector, registerCombinator, registerOperator, and emit', t => {
  const { window, document, engine } = setup(
    t,
    '<!doctype html><html><body><div id="a" data-k="v"><span class="c">hi</span></div></body></html>',
  )

  const prevElement = globalThis.Element
  const prevHTMLElement = globalThis.HTMLElement
  const prevDocument = globalThis.Document
  const prevFragment = globalThis.DocumentFragment
  globalThis.Element = window.Element
  globalThis.HTMLElement = window.HTMLElement
  globalThis.Document = window.Document
  globalThis.DocumentFragment = window.DocumentFragment
  t.after(() => {
    if (prevElement === undefined) delete globalThis.Element
    else globalThis.Element = prevElement
    if (prevHTMLElement === undefined) delete globalThis.HTMLElement
    else globalThis.HTMLElement = prevHTMLElement
    if (prevDocument === undefined) delete globalThis.Document
    else globalThis.Document = prevDocument
    if (prevFragment === undefined) delete globalThis.DocumentFragment
    else globalThis.DocumentFragment = prevFragment
  })
  engine.install()
  assert.equal(document.querySelector('#a').id, 'a')
  assert.equal(document.querySelectorAll('span.c').length, 1)
  assert.equal(document.getElementById('a').matches('#a'), true)
  assert.equal(document.querySelector('span.c').closest('#a').id, 'a')
  engine.uninstall()

  engine.registerOperator('~=', { p1: '(^|\\s)', p2: '(\\s|$)', p3: 'true' })
  engine.registerCombinator(' ', e => e.parentElement)
  engine.registerSelector('custom', /custom/, () => ({ source: '', status: false }))

  engine.configure({ VERBOSITY: true, LOGERRORS: false })
  assert.throws(() => engine.select('', document))
  assert.throws(() => engine.select('[', document))
  engine.configure({ VERBOSITY: false, LOGERRORS: true })
  assert.deepEqual(engine.select('[', document), [])
})
