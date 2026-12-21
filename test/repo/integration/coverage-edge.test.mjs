import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'

const require = createRequire(import.meta.url)
const root = new URL('../../../', import.meta.url)
const source =
  process.env['NWSAPI_TEST_SOURCE'] ||
  fileURLToPath(new URL('src/nwsapi.js', root))
const factory = require(source)
const { JSDOM } = require('jsdom')

function setup(t, html = '<!doctype html><html lang="en"><body><main></main></body></html>', opts = {}) {
  const dom = new JSDOM(html, opts)
  t.after(() => dom.window.close())
  const engine = factory(dom.window)
  engine.configure({ VERBOSITY: false, LOGERRORS: false })
  return { window: dom.window, document: dom.window.document, engine }
}

test('UMD AMD and browser-global initialization', t => {
  const code = readFileSync(source, 'utf8')
  const script = new vm.Script(code, { filename: source })

  let amdFactory = null
  const defineFn = Object.assign(fn => { amdFactory = fn }, { amd: true })
  script.runInNewContext({ define: defineFn })
  assert.equal(typeof amdFactory, 'function')

  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  t.after(() => dom.window.close())
  const ctx = { document: dom.window.document }
  script.runInNewContext(ctx)
  assert.equal(typeof ctx.NW.Dom.select, 'function')
})

test('NODE_LIST true, switchContext cache clear, and escapeIdentifier / codePoint fallbacks', t => {
  const { window, document, engine } = setup(
    t,
    '<!doctype html><html><body><div id="a" class="x" data-q="a&quot;b"></div></body></html>',
  )
  engine.configure({ NODE_LIST: true })
  const nl = engine.select('div', document)
  assert.equal(nl.length, 1)
  assert.equal(nl.item(0).id, 'a')
  assert.equal(nl.item().id, 'a')
  engine.configure({ NODE_LIST: false })

  // switchContext: HTML -> quirks -> XML
  const quirks = new JSDOM('<html><body><div class="a\ufffd .x \uD83D\uDE00"></div></body></html>')
  t.after(() => quirks.window.close())
  assert.equal(engine.select('.a\\0 ', quirks.window.document).length, 1)
  assert.equal(engine.select('.\\1f600 ', quirks.window.document).length, 1)
  assert.equal(engine.select('.\\.', quirks.window.document).length, 0)
  assert.equal(engine.select('[*|data-q="a\\"b"]', document).length, 1)

  const xml = new JSDOM('<root><item xml:id="1"/></root>', { contentType: 'application/xml' })
  t.after(() => xml.window.close())
  assert.equal(engine.select('item', xml.window.document).length, 1)

  const origFromCodePoint = String.fromCodePoint
  String.fromCodePoint = undefined
  try {
    assert.equal(engine.select('#\\1f600 ', document).length, 0)
  } finally {
    String.fromCodePoint = origFromCodePoint
  }
})

test('validateLogical, DocumentFragment byTag/byClass, nth cache, and form/contenteditable edges', t => {
  const { document, engine } = setup(
    t,
    '<!doctype html><html><body>' +
      '<div contenteditable="false"><span id="ce"></span></div>' +
      '<select><optgroup disabled><option id="opt">1</option></optgroup></select>' +
      '</body></html>',
  )
  engine.configure({ FORGIVING: false })
  assert.equal(engine.select(':is()', document).length, 0)
  assert.equal(engine.select(':not([)', document).length, 0)
  assert.equal(engine.select('#ce:read-only', document).length, 1)
  assert.equal(engine.select('#opt:disabled', document).length, 1)

  // Radio group without form
  const r1 = document.createElement('input')
  r1.type = 'radio'
  r1.name = 'grp'
  r1.checked = true
  const r2 = document.createElement('input')
  r2.type = 'radio'
  r2.name = 'grp'
  const wrap = document.createElement('div')
  wrap.append(r1, r2)
  assert.equal(engine.match(':checked', r1), true)
  assert.equal(engine.match(':checked', r2), false)

  // DocumentFragment byTag / byClass (0, 1 non-match, 1 match, 2+ children)
  const frag0 = document.createDocumentFragment()
  assert.equal(engine.select('div', frag0).length, 0)
  assert.equal(engine.select('.c', frag0).length, 0)

  const frag1 = document.createDocumentFragment()
  const p = document.createElement('p')
  p.className = 'c d'
  frag1.appendChild(p)
  assert.equal(engine.select('span', frag1).length, 0)
  assert.equal(engine.select('.c.d', frag1).length, 1)

  const frag2 = document.createDocumentFragment()
  const d1 = document.createElement('div')
  d1.className = 'c'
  const d2 = document.createElement('span')
  frag2.append(d1, d2)
  assert.equal(engine.select('div', frag2).length, 1)
  assert.equal(engine.select('.c', frag2).length, 1)
})

test('compileSelector structural pseudos, custom combinator, bulkHasScan, and siblingChain', t => {
  const { window, document, engine } = setup(
    t,
    '<!doctype html><html lang="en"><body>' +
      '<section><p id="p1"></p></section>' +
      '<svg><g class="a"></g><rect class="b"></rect></svg>' +
      '</body></html>',
  )

  for (const sel of [
    ':scope:lang(en)',
    ':root:lang(en)',
    'p:empty:lang(en)',
    'p:only-child:lang(en)',
    'p:last-child:lang(en)',
    'p:first-child:lang(en)',
    'p:only-of-type:lang(en)',
    'p:last-of-type:lang(en)',
    'p:first-of-type:lang(en)',
    ':is(:nth-child(odd), :nth-child(3n+1))',
  ]) {
    assert.ok(Array.isArray(engine.select(sel, document)), sel)
  }

  // bulkHasScan (40+ anchors: 0 witnesses, 2 witnesses, 100 witnesses)
  const main = document.body
  main.insertAdjacentHTML('beforeend', '<div></div>'.repeat(40))
  assert.equal(engine.select('div:has(b)', document).length, 0)
  main.querySelectorAll('div')[0].innerHTML = '<b></b>'
  main.querySelectorAll('div')[1].innerHTML = '<b></b>'
  assert.equal(engine.select('div:has(b)', document).length, 2)
  main.insertAdjacentHTML('beforeend', '<div><b></b><b></b><b></b></div>'.repeat(40))
  assert.equal(engine.select('div:has(b)', document).length, 42)

  // siblingChain with SVG and WeakSet = undefined
  assert.equal(engine.select('svg > .a ~ .b', document).length, 1)
  const prevWeakSet = globalThis.WeakSet
  globalThis.WeakSet = undefined
  t.after(() => { globalThis.WeakSet = prevWeakSet })
  assert.equal(engine.select('svg > .a ~ .b', document).length, 1)
})
