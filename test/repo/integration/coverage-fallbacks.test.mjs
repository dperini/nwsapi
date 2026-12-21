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

test('compileMixed, compileSelector combinators, sharedScan, and bulkHasScan', t => {
  const { document, engine } = setup(
    t,
    '<!doctype html><html><body>' +
      '<div class="a"><section><ul><li><a id="x" href="#x">link</a></li></ul></section></div>' +
      '<div class="b"><p id="p1"></p><span id="s1"></span><em id="e1"></em></div>' +
      '</body></html>',
  )

  // compileMixed (4+ parts with >= 2 descendant/general-sibling)
  assert.equal(engine.select('div section ul li a', document).length, 1)
  assert.equal(engine.match('div section ul li a', document.getElementById('x')), true)

  // compileSelector +, >, ~, ' ' with :is() so compileSimple declines
  assert.equal(engine.select(':is(div) > section ul > li a', document).length, 1)
  assert.equal(engine.select(':is(p) + span ~ em', document).length, 1)
  assert.equal(engine.match(':is(p) + span ~ em', document.getElementById('e1')), true)

  // sharedScan (multiple pure branches sharing same candidate seed)
  assert.equal(engine.select('a[href], a#x', document).length, 1)
  assert.equal(engine.first('a[href], a#x', document).id, 'x')

  // bulkHasScan (div:has(a))
  assert.equal(engine.select('div:has(a)', document).length, 1)
})

test('select, first, match callbacks, closest, and XML/namespace fallbacks', t => {
  const { document, engine } = setup(
    t,
    '<!doctype html><html><body>' +
      '<div id="outer" xml:lang="en"><span id="inner" contenteditable="true">hi</span></div>' +
      '</body></html>',
  )
  const inner = document.getElementById('inner')
  const outer = document.getElementById('outer')

  const seenSelect = []
  engine.select('span', document, el => seenSelect.push(el.id))
  assert.deepEqual(seenSelect, ['inner'])

  let seenFirst = null
  engine.first('span', document, el => { seenFirst = el.id })
  assert.equal(seenFirst, 'inner')

  let seenMatch = null
  assert.equal(engine.match('#inner', inner, el => { seenMatch = el.id }), true)
  assert.equal(seenMatch, 'inner')

  assert.equal(engine.closest('#outer', inner), outer)
  assert.equal(engine.closest('#missing', inner), null)

  // hasAttributeNS & :read-write on contenteditable
  assert.equal(engine.select('[*|lang]', document).length, 1)
  assert.equal(engine.select('#inner:read-write', document).length, 1)

  // sharedScan with first() and :nth-child
  assert.equal(engine.first('span:nth-child(1), span#inner', document).id, 'inner')

  // byTag / byClass fallback on element without getElementsByClassName
  const customCtx = {
    nodeType: 1,
    ownerDocument: document,
    getElementsByTagName: tag => document.getElementsByTagName(tag),
  }
  assert.equal(engine.select('.a', customCtx).length, 0)
})
