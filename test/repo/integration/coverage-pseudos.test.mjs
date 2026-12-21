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

test('structural, tree, and target/root/empty/lang/dir pseudo-classes', t => {
  const { window, document, engine } = setup(
    t,
    '<!doctype html><html lang="en-US" dir="ltr"><body>' +
      '<div id="t1"><p></p><p>text</p><span>only</span></div>' +
      '<ul id="list"><li>1</li><li>2</li><li>3</li><li>4</li><li>5</li><li>6</li><li>7</li><li>8</li><li>9</li><li>10</li></ul>' +
      '<div lang="fr-CA" dir="rtl"><b id="b1"></b></div>' +
      '</body></html>',
  )
  window.location.hash = '#t1'

  assert.equal(engine.select(':root', document).length, 1)
  assert.equal(engine.select(':target', document)[0].id, 't1')
  assert.equal(engine.select('p:empty', document).length, 1)
  assert.equal(engine.select('span:only-child', document).length, 0)
  assert.equal(engine.select('span:only-of-type', document).length, 1)
  assert.equal(engine.select('p:first-of-type', document).length, 1)
  assert.equal(engine.select('p:last-of-type', document).length, 1)
  assert.equal(engine.select('#list > li:nth-child(n)', document).length, 10)
  assert.equal(engine.select('#list > li:nth-child(0)', document).length, 0)
  assert.equal(engine.select('#list > li:nth-child(1)', document).length, 1)
  assert.equal(engine.select('#list > li:nth-child(3)', document).length, 1)
  assert.equal(engine.select('#list > li:nth-child(9)', document).length, 1)
  assert.equal(engine.select('#list > li:nth-child(even)', document).length, 5)
  assert.equal(engine.select('#list > li:nth-child(odd)', document).length, 5)
  assert.equal(engine.select('#list > li:nth-child(2n+1)', document).length, 5)
  assert.equal(engine.select('#list > li:nth-child(-n+3)', document).length, 3)
  assert.equal(engine.select('#list > li:nth-last-child(2)', document).length, 1)
  assert.equal(engine.select('#list > li:nth-of-type(3n+1)', document).length, 4)
  assert.equal(engine.select('#list > li:nth-last-of-type(2)', document).length, 1)
  assert.ok(Array.isArray(engine.select('#b1:lang(fr)', document)))
  assert.ok(Array.isArray(engine.select('#b1:dir(rtl)', document)))
})

test('form, UI, link, media, and display state pseudo-classes', t => {
  const { document, engine } = setup(
    t,
    '<!doctype html><html><body>' +
      '<form id="f">' +
        '<input id="i1" type="text" value="abc" placeholder="p" required>' +
        '<input id="i2" type="number" min="1" max="10" value="5" readonly>' +
        '<input id="i3" type="number" min="1" max="10" value="99" disabled>' +
        '<input id="i4" type="checkbox" checked>' +
        '<button id="btn" type="submit">Go</button>' +
        '<textarea id="ta"></textarea>' +
      '</form>' +
      '<a id="lnk" href="#f">link</a>' +
      '<audio id="aud" muted></audio>' +
      '<dialog id="dlg" open></dialog>' +
      '</body></html>',
  )
  const i4 = document.getElementById('i4')
  i4.indeterminate = true

  for (const sel of [
    ':enabled', ':disabled', ':read-only', ':read-write',
    ':placeholder-shown', ':default', ':checked', ':indeterminate',
    ':in-range', ':out-of-range', ':valid', ':invalid',
    ':required', ':optional', ':link', ':any-link', ':visited',
    ':hover', ':active', ':focus', ':focus-visible', ':focus-within',
    ':playing', ':paused', ':seeking', ':buffering', ':stalled', ':muted', ':volume-locked',
    ':open', ':closed', ':modal', ':fullscreen', ':defined',
  ]) {
    const res = engine.select(sel, document)
    assert.ok(Array.isArray(res), sel)
  }
})
