import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom')
const factory = require('../../../src/nwsapi.js')

function setup(t, html) {
  const { window } = new JSDOM(html)
  t.after(() => window.close())
  const engine = factory(window)
  engine.configure({ VERBOSITY: false, LOGERRORS: false })
  return { window, engine }
}

test('issue 269: hex-escaped identifiers match in select, first, and match', t => {
  const { window, engine } = setup(
    t,
    '<!doctype html><html lang="en"><body><section><div id="a\\c">x</div><div id="a b">y</div><div id="2o">z</div></section></body></html>',
  )
  const divs = window.document.querySelectorAll('div')

  const cases = [
    ['#a\\5c c', divs[0]],
    ['#a\\20 b', divs[1]],
    ['#\\32 o', divs[2]],
    ['#a\\\\c', divs[0]],
    ['section > #a\\5c c', divs[0]],
    ['section > #a\\20 b', divs[1]],
    ['section > #\\32 o', divs[2]],
    ['div#a\\5c c:lang(en)', divs[0]],
    ['div#a\\20 b:lang(en)', divs[1]],
    ['div#\\32 o:lang(en)', divs[2]],
  ]

  for (const [selector, expected] of cases) {
    assert.deepEqual(engine.select(selector, window.document), [expected], selector)
    assert.equal(engine.first(selector, window.document), expected, selector)
    assert.equal(engine.match(selector, expected), true, selector)
  }
})

test('issue 269: hex-escaped tag names and attribute names compile without SyntaxError', t => {
  const { window, engine } = setup(
    t,
    '<!doctype html><html lang="en"><body><div id="x" data-x="1" data-2o="2" data-a(b="3"></div></body></html>',
  )
  const div = window.document.getElementById('x')

  for (const selector of [
    '\\64 iv',
    '\\64 iv#x',
    '\\64 iv:lang(en)',
    'd\\69 v:lang(en)',
    '[data-\\78]',
    'div[data-\\78]:lang(en)',
    'div[data-\\32 o]:lang(en)',
    'div[*|data-\\78="1"]:lang(en)',
    'div[*|data-a\\28 b]:lang(en)',
  ]) {
    assert.deepEqual(engine.select(selector, window.document), [div], selector)
    assert.equal(engine.first(selector, window.document), div, selector)
    assert.equal(engine.match(selector, div), true, selector)
  }

  for (const selector of [
    'div[data-\\22]:lang(en)',
    'div[data-\\5c]:lang(en)',
  ]) {
    assert.deepEqual(engine.select(selector, window.document), [], selector)
    assert.equal(engine.first(selector, window.document), null, selector)
    assert.equal(engine.match(selector, div), false, selector)
  }
})

test('issue 269: invalid leading - or \\ selectors do not throw TypeError and respect VERBOSITY/forgiving :is()', t => {
  const { window, engine } = setup(t, '<!doctype html><html lang="en"><body><div id="x"></div></body></html>')
  const div = window.document.getElementById('x')

  for (const selector of ['\\:lang(en)']) {
    engine.configure({ VERBOSITY: false, LOGERRORS: false })
    assert.deepEqual(engine.select(selector, window.document), [], selector)
    assert.equal(engine.first(selector, window.document), null, selector)
    assert.equal(engine.match(selector, div), false, selector)

    engine.configure({ VERBOSITY: true, LOGERRORS: false })
    assert.throws(() => engine.select(selector, window.document), /not a valid selector|SyntaxError/i, selector)

    engine.configure({ VERBOSITY: false, LOGERRORS: false, FORGIVING: true })
    assert.deepEqual(engine.select(`:is(${selector}, div)`, window.document), [div], selector)
  }
})

test('issue 269: hex-escaped classes, attribute values, and custom/non-ASCII tags work in standard and quirks mode', t => {
  for (const doctype of ['<!doctype html>', '']) {
    const { window, engine } = setup(
      t,
      `${doctype}<html lang="en"><body><x-a id="x" class="a\\c a-b 2o" data-x="1a"></x-a></body></html>`,
    )
    const el = window.document.getElementById('x')
    for (const selector of [
      '.a\\5c c',
      '.a\\2d b',
      '.\\32 o',
      '.a\\5c c:lang(en)',
      '.a\\2d b:lang(en)',
      '.\\32 o:lang(en)',
      'x-\\61 :lang(en)',
      'x-a[*|data-\\78="\\31 a"]:lang(en)',
      'x-a[data-\\78^="\\31 "]:lang(en)',
    ]) {
      assert.deepEqual(engine.select(selector, window.document), [el], `${doctype || 'quirks'}: ${selector}`)
      assert.equal(engine.first(selector, window.document), el, `${doctype || 'quirks'}: ${selector}`)
      assert.equal(engine.match(selector, el), true, `${doctype || 'quirks'}: ${selector}`)
    }
  }
})
