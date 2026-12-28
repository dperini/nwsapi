import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'

const require = createRequire(import.meta.url)
const nwsapi = require(process.env.NWSAPI_TEST_SOURCE || '../../../src/nwsapi.js')

function setup(html) {
  const dom = new JSDOM('<!doctype html><html><body>' + html + '</body></html>')
  const { window } = dom
  const engine = nwsapi({
    document: window.document,
    DOMException: window.DOMException,
  })
  return { document: window.document, engine }
}

test('general sibling (~) memoizes failed siblings without false negatives in document order', () => {
  const { document, engine } = setup(
    '<div id="wrap"><p id="p1"></p><span></span><p id="p2"></p><p id="p3"></p></div>',
  )
  const matches = engine.select('span ~ p', document)
  assert.deepEqual(
    matches.map(node => node.id),
    ['p2', 'p3'],
  )
})

test('general sibling (~) works on DocumentFragment direct children where parentElement is null', () => {
  const { document, engine } = setup('')
  const frag = document.createDocumentFragment()
  const p1 = document.createElement('p')
  p1.id = 'p1'
  const span = document.createElement('span')
  const p2 = document.createElement('p')
  p2.id = 'p2'
  frag.append(p1, span, p2)
  const matches = engine.select('span ~ p', frag)
  assert.deepEqual(
    matches.map(node => node.id),
    ['p2'],
  )
})

test('general sibling (~) isolates memoization across chained combinators and selector lists', () => {
  const { document, engine } = setup(
    '<div><a id="a1"></a><b id="b1"></b><c id="c1"></c><p id="p1"></p></div>',
  )
  assert.deepEqual(
    engine.select('a ~ b ~ c', document).map(node => node.id),
    ['c1'],
  )
  assert.deepEqual(
    engine.select('x ~ p, b ~ p', document).map(node => node.id),
    ['p1'],
  )
})

test('general sibling (~) sees DOM mutations between repeated queries', () => {
  const { document, engine } = setup(
    '<div id="wrap"><p id="p1"></p><p id="p2"></p></div>',
  )
  assert.deepEqual(engine.select('span ~ p', document), [])
  const wrap = document.getElementById('wrap')
  const span = document.createElement('span')
  wrap.insertBefore(span, document.getElementById('p2'))
  assert.deepEqual(
    engine.select('span ~ p', document).map(node => node.id),
    ['p2'],
  )
})
