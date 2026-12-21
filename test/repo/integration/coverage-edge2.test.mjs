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

test('registerCombinator, registerSelector, logicalCall, and extension errors', t => {
  const { document, engine } = setup(
    t,
    '<!doctype html><html><body><div><span id="s"></span></div></body></html>',
  )

  engine.registerCombinator('^', () => '')
  assert.ok(Array.isArray(engine.select('div ^ span', document)))

  engine.registerSelector('myext', /^:(myext)(.*)/, (match, source) => ({
    source: 'if(e.id=="s"){' + source + '}',
    status: true,
    modvar: 'MEXT=0',
    match,
  }))
  assert.equal(engine.select(':myext', document).length, 1)
  assert.equal(engine.match(':myext', document.getElementById('s')), true)

  engine.registerSelector('badext', /^:(badext)(.*)/, () => ({
    source: '',
    status: false,
  }))
  assert.equal(engine.select(':badext', document).length, 0)
  assert.equal(engine.select(':is(:badext, #s)', document).length, 1)
})

test('asciiLower, compileRelative, initEnv hover, install(true), codePointToUTF16, and compat|', t => {
  const { window, document, engine } = setup(
    t,
    '<!doctype html><html lang="en"><body>' +
      '<div id="d"><span id="s"></span><em></em></div>' +
      '<iframe id="fr"></iframe>' +
      '</body></html>',
  )

  // L1469 asciiLower
  assert.equal(engine.select('DIV', document).length, 1)
  assert.equal(engine.match('DIV', document.getElementById('d')), true)
  assert.equal(engine.select('DIV[id]', document).length, 1)

  // L3062 & L3074 compileRelative
  const bRel = document.createElement('b')
  document.getElementById('d').appendChild(bRel)
  assert.equal(engine.select('span:has(~ em ~ b)', document).length, 1)
  assert.equal(engine.select('div:has(> :nth-child(0))', document).length, 0)

  // L3457 & L3458 initEnv hover listeners
  const s = document.getElementById('s')
  s.dispatchEvent(new window.Event('mouseover'))
  assert.equal(engine.match(':hover', s), true)
  s.dispatchEvent(new window.Event('mouseout'))
  assert.equal(engine.match(':hover', s), false)

  // L3504, L3510, L3527 install(true)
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
  engine.install(true)
  const d = document.getElementById('d')
  assert.equal(d.querySelector('span').id, 's')
  assert.equal(d.querySelector('span', () => {}).id, 's')
  assert.equal(d.querySelectorAll('span').length, 1)
  assert.equal(d.querySelectorAll('span', 'not-a-fn').length, 1)
  document.getElementById('fr').dispatchEvent(new window.Event('load'))
  d.dispatchEvent(new window.Event('load'))
  engine.uninstall()

  // L462 codePointToUTF16 via quirks-mode class regex in compileSelector
  const quirks = new JSDOM('<html lang="en"><body><div class="a\ufffd b\uD83D\uDE00"></div></body></html>')
  t.after(() => quirks.window.close())
  assert.equal(engine.select('.a\\0 :lang(en)', quirks.window.document).length, 1)
  assert.equal(engine.select('.b\\1f600 :lang(en)', quirks.window.document).length, 1)
  assert.equal(engine.select('.a\\61 :lang(en)', quirks.window.document).length, 0)

  // L698 & L748 compat['|'] + byTagNS
  const frag = document.createDocumentFragment()
  frag.appendChild(document.createElement('div'))
  assert.equal(engine.select('*|div', frag).length, 1)
  assert.equal(engine.select('|div', frag).length, 0)

  // L509, L611-612, L623, L906-908, L1101, L1216-1217, L2796-2798, L2858-2871, L3005-3027, L3164, L3359-3364, L3722-3725
  assert.equal(engine.select('.a\\.b:lang(en)', quirks.window.document).length, 0)
  engine.configure({ FORGIVING: false })
  assert.equal(engine.select(':not(123)', document).length, 0)
  assert.equal(engine.select(':not(:unknown)', document).length, 0)
  assert.equal(typeof engine.configure(), 'object')

  const ul = document.createElement('ul')
  ul.innerHTML = '<li>1</li><li>2</li><li>3</li><li>4</li><li>5</li><li>6</li>'
  document.body.appendChild(ul)
  assert.equal(engine.select('li:nth-child(odd):nth-child(3n+1)', document).length, 1)

  const badEl = document.createElement('div')
  badEl.matches = () => { throw new Error('boom') }
  assert.equal(engine.match(':autofill', badEl), false)

  assert.equal(engine.select('#a\\61\r\nb', document).length, 0)
  assert.deepEqual(engine.select(), [])
  assert.equal(engine.select('.123', document).length, 0)
  assert.equal(engine.select(null, document).length, 0)

  assert.equal(engine.select('div:has(,)', document).length, 0)
  assert.equal(engine.select('span:has(+ em:lang(en))', document).length, 1)
  assert.equal(engine.first(':myext, div', document).id, 'd')

  const sibWrap = document.createElement('section')
  sibWrap.innerHTML = '<i></i><span class="a"></span><b></b><p class="b"></p>'
  document.body.appendChild(sibWrap)
  assert.equal(engine.select('section > span.a ~ p.b', document).length, 1)

  const svgWrap = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const c = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g')
  g.setAttribute('class', 'a')
  const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
  r.setAttribute('class', 'b')
  svgWrap.append(c, g, r)
  document.body.appendChild(svgWrap)
  assert.equal(engine.select('svg > g.a ~ rect.b', document).length, 1)

  engine.registerOperator('!=', { p1: '^', p2: '$', p3: 'false' })
  assert.equal(engine.select('[id!="d"]', document).length > 0, true)
})
