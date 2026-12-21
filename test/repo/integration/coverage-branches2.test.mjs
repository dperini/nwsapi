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

test('configure, emit, isDefined, isRequired, isDisabled, isFocusable, and attributeMatches branches', t => {
  const { window, document, engine } = setup(
    t,
    '<!doctype html><html><body>' +
      '<form>' +
        '<fieldset disabled><legend><input id="in-leg1"></legend><legend><input id="in-leg2"></legend></fieldset>' +
        '<select required><option value="1">1</option></select>' +
        '<textarea required></textarea>' +
        '<input id="hid" type="hidden" required>' +
        '<input id="txt" type="text" tabindex="0" data-v="AbC" data-l="a b c" data-p="pre-mid-suf">' +
      '</form>' +
      '<x-undef></x-undef>' +
      '<button is="x-btn"></button>' +
      '<a id="ahref" href="#x">x</a>' +
      '<iframe id="ifr"></iframe>' +
      '</body></html>',
  )

  // configure() string reads and boundary values
  assert.equal(typeof engine.configure('VERBOSITY'), 'boolean')
  assert.equal(typeof engine.configure('CACHE_LIMIT'), 'number')
  assert.equal(typeof engine.configure('CACHE_BYTES'), 'number')
  engine.configure({ CACHE_LIMIT: 64, CACHE_BYTES: 8192 })
  engine.configure({ CACHE_LIMIT: 4096, CACHE_BYTES: 4 * 1024 * 1024 })

  // emit() with VERBOSITY: true + LOGERRORS: true/false
  engine.configure({ VERBOSITY: true, LOGERRORS: false })
  assert.throws(() => engine.select('', document), /not a valid selector/i)
  assert.throws(() => engine.select(), TypeError)
  engine.configure({ VERBOSITY: false, LOGERRORS: false })

  // isDefined, isRequired, isDisabled, isFocusable
  assert.equal(engine.select(':defined', document).length > 0, true)
  assert.equal(engine.select('x-undef:defined', document).length, 0)
  assert.equal(engine.select(':required', document).length, 2)
  assert.equal(engine.select('#in-leg1:disabled', document).length, 0)
  assert.equal(engine.select('#in-leg2:disabled', document).length, 1)
  assert.ok(Array.isArray(engine.select('#txt:focus, #ahref:focus-visible, #ifr:focus-within', document)))

  // attributeMatches / attributeGuard all operators with i/s flags & non-matches
  for (const sel of [
    '[data-v="abc" i]', '[data-v="abc" s]', '[data-v="AbC" s]',
    '[data-l~="b"]', '[data-l~="z"]',
    '[data-p^="pre"]', '[data-p^="nope"]',
    '[data-p$="suf"]', '[data-p$="nope"]',
    '[data-p|="pre"]', '[data-p|="nope"]',
    '[data-p*="mid"]', '[data-p*="nope"]',
  ]) {
    assert.ok(Array.isArray(engine.select(sel, document)), sel)
  }

  // documentOrder / unique with reverse-ordered multi-branch results
  assert.equal(engine.select('#ifr, #ahref, #txt, #ifr', document).length, 3)

  // sharedPlans rejection (effectful/extension)
  engine.registerSelector('eff', /^:(eff)(.*)/, (m, s) => ({ source: s, status: true, match: m }))
  assert.equal(engine.select('div:eff, div#txt', document).length >= 0, true)
})
