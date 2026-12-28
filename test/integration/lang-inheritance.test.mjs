import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom')
const factory = require(process.env.NWSAPI_TEST_SOURCE || '../../src/nwsapi.js')

const HTML = '<!doctype html><html lang="en-US"><body>' +
  '<div id="us" lang="en-US"><p id="us-child"></p>' +
  '<svg id="svg" lang="de-AT"><g id="svg-child"></g></svg>' +
  '<svg id="xml" lang="fr" xml:lang="de"><g id="xml-child"></g></svg></div>' +
  '<div id="en" lang="en"><p id="en-child"></p></div>' +
  '<div id="upper" lang="EN"><p id="upper-child"></p></div>' +
  '<div id="at" lang="de-AT"><p id="at-child"></p></div>' +
  '<div id="english" lang="english"><p id="english-child"></p></div>' +
  '<div id="region" lang="en-DE"><p id="region-child"></p></div>' +
  '<div id="de" lang="de"><div id="none" lang=""><p id="none-child"></p></div></div>' +
  '</body></html>'

// The expected ids are the ones Chrome returns for this document.
const CASES = {
  ':lang(en)': ['us', 'us-child', 'en', 'en-child', 'upper', 'upper-child', 'region', 'region-child'],
  ':lang(en-us)': ['us', 'us-child'],
  ':lang(de)': ['svg', 'svg-child', 'xml', 'xml-child', 'at', 'at-child', 'de'],
  ':lang(fr)': [],
  'p:not(:lang(en))': ['at-child', 'english-child', 'none-child']
}

function setup(t) {
  const { window } = new JSDOM(HTML)
  t.after(() => window.close())
  return { document: window.document, engine: factory(window) }
}

for (const [selector, expected] of Object.entries(CASES)) {
  test(`${selector} compares own and inherited languages the same way`, t => {
    const { document, engine } = setup(t)
    const elements = [...document.querySelectorAll('[id]')]
    const selected = engine.select(selector, document).filter(e => e.id).map(e => e.id)
    assert.deepEqual(selected, expected)
    assert.deepEqual(elements.filter(e => engine.match(selector, e)).map(e => e.id), expected)
  })
}

test(':lang() inherits inside a detached tree', t => {
  const { document, engine } = setup(t)
  const root = document.createElement('div')
  root.lang = 'de-AT'
  root.innerHTML = '<p></p>'
  assert.equal(engine.match('p:lang(de)', root.firstChild), true)
  assert.equal(engine.match('p:lang(en)', root.firstChild), false)
  root.removeAttribute('lang')
  assert.equal(engine.match('p:lang(en)', root.firstChild), false)
})
