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

test('hasClassValue whitespace delimiters, vendor MatchesSelector, and nested switchContext', t => {
  const { document, engine } = setup(
    t,
    '<!doctype html><html><body>' +
      '<div id="ws" class="\ta\n\fb\rc\t"></div>' +
      '<svg><g id="sg" class="s1 s2"></g></svg>' +
      '</body></html>',
  )
  for (const cls of ['.a', '.b', '.c', '.s1', '.s2']) {
    assert.equal(engine.select(cls, document).length, 1, cls)
  }

  // Vendor *MatchesSelector mocks on Element.prototype
  for (const prop of ['webkitMatchesSelector', 'mozMatchesSelector', 'msMatchesSelector']) {
    let calledWith = null
    const mockEl = {
      nodeType: 1,
      localName: 'select',
      ownerDocument: null,
    }
    const mockWin = {
      Element: {
        prototype: {
          [prop](sel) {
            calledWith = sel
            return sel === ':open'
          },
        },
      },
      document: {
        nodeType: 9,
        documentElement: {
          nodeType: 1,
          localName: 'html',
          namespaceURI: 'http://www.w3.org/1999/xhtml',
        },
        compatMode: 'CSS1Compat',
        contentType: 'text/html',
        createElement: tag => document.createElement(tag),
        addEventListener: () => {},
        createDocumentFragment: () => document.createDocumentFragment(),
      },
    }
    mockEl.ownerDocument = mockWin.document
    const eng = factory(mockWin)
    assert.equal(eng.match(':open', mockEl), true, prop)
    assert.equal(calledWith, ':open', prop)
  }

  // Nested switchContext inside callback
  const dom2 = new JSDOM('<!doctype html><html><body><p id="p2"></p></body></html>')
  t.after(() => dom2.window.close())
  let innerCount = 0
  engine.select('#ws', document, () => {
    innerCount = engine.select('#p2', dom2.window.document).length
  })
  assert.equal(innerCount, 1)
})

test('attribute operators, flags, namespaces, and nth formulas', t => {
  const { document, engine } = setup(
    t,
    '<!doctype html><html lang="en"><body>' +
      '<div id="a" data-x="foo bar" data-y="en-US" data-empty=""></div>' +
      '<ul>' +
        '<li>1</li><li>2</li><li>3</li><li>4</li><li>5</li>' +
        '<li>6</li><li>7</li><li>8</li><li>9</li><li>10</li>' +
      '</ul>' +
      '</body></html>',
  )

  for (const sel of [
    '[data-empty=""]',
    '[data-x~=""]',
    '[data-x~="foo bar"]',
    '[data-x~="foo" i]:lang(en)',
    '[data-x^="foo" s]:lang(en)',
    '[data-x$="bar"]:lang(en)',
    '[data-x*="o b"]:lang(en)',
    '[data-y|="en"]:lang(en)',
    '[*|data-x="foo bar"]:lang(en)',
    '[|data-x="foo bar"]:lang(en)',
  ]) {
    assert.ok(Array.isArray(engine.select(sel, document)), sel)
  }

  for (const f of [
    'n', '0', '-2', '1', '2', '4', '8', 'even', '2n', '2n0', '2n+0',
    'odd', '2n1', '2n+1', '+n', '-n', '3n-2', '3n+2', '-2n+5', '0n+3', '',
  ]) {
    assert.ok(Array.isArray(engine.select(`li:nth-child(${f})`, document)), f)
    assert.ok(Array.isArray(engine.select(`li:nth-last-child(${f})`, document)), f)
    assert.ok(Array.isArray(engine.select(`li:nth-of-type(${f})`, document)), f)
    assert.ok(Array.isArray(engine.select(`li:nth-last-of-type(${f})`, document)), f)
  }
})

test('form, UI, link, media, display pseudos, and EOF-unclosed logicals', t => {
  const { document, engine } = setup(
    t,
    '<!doctype html><html><body>' +
      '<form>' +
        '<input type="image" id="img">' +
        '<input type="submit" id="sub">' +
        '<input type="number" min="1" max="5" value="3">' +
        '<input type="number" min="1" max="5" value="9">' +
        '<input type="number" min="1" max="5" value="">' +
        '<progress value="0.5"></progress>' +
        '<input type="radio" name="r">' +
      '</form>' +
      '<a id="a1" href="#x">x</a><a id="a2">y</a>' +
      '<details open><summary>s</summary></details>' +
      '</body></html>',
  )

  for (const sel of [
    ':default', ':in-range', ':out-of-range', ':valid', ':invalid',
    ':indeterminate', ':any-link', ':link', ':visited', ':open', ':closed',
    ':is(div', ':where(a, b',
  ]) {
    assert.ok(Array.isArray(engine.select(sel, document)), sel)
  }

  // uninstall when not installed
  engine.uninstall()
})
