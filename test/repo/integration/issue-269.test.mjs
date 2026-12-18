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
