import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom')
const source = readFileSync(
  process.env['NWSAPI_TEST_SOURCE'] ||
    new URL('../../../../src/nwsapi.js', import.meta.url),
  'utf8',
)

function fixture(t) {
  const { window } = new JSDOM('<!doctype html><main></main>', {
    runScripts: 'outside-only',
  })
  t.after(() => window.close())
  window.eval(source)
  return { window, document: window.document, engine: window.NW.Dom }
}

test('simple general-sibling chains scan a candidate parent once', t => {
  const { window, document, engine } = fixture(t)
  const parent = document.querySelector('main')
  parent.append(document.createElement('i'), document.createElement('b'))
  parent.firstElementChild.className = 'start'
  parent.lastElementChild.className = 'middle'
  for (let i = 0; i < 600; ++i) {
    const child = document.createElement('span')
    child.className = 'end'
    parent.append(child)
  }

  const expected = Array.from(document.querySelectorAll('.start ~ .middle ~ .end'))
  const elementPrototype = window.Element.prototype
  const next = Object.getOwnPropertyDescriptor(elementPrototype, 'nextElementSibling')
  const previous = Object.getOwnPropertyDescriptor(elementPrototype, 'previousElementSibling')
  let nextReads = 0
  let previousReads = 0
  Object.defineProperty(elementPrototype, 'nextElementSibling', {
    configurable: true,
    get() {
      nextReads++
      return next.get.call(this)
    },
  })
  Object.defineProperty(elementPrototype, 'previousElementSibling', {
    configurable: true,
    get() {
      previousReads++
      return previous.get.call(this)
    },
  })
  t.after(() => {
    Object.defineProperty(elementPrototype, 'nextElementSibling', next)
    Object.defineProperty(elementPrototype, 'previousElementSibling', previous)
  })

  const actual = engine.select('.start ~ .middle ~ .end', document)
  assert.deepEqual(Array.from(actual), expected)
  assert.ok(nextReads <= parent.children.length + 1)
  assert.equal(previousReads, 0)
})

test('sibling-chain fast path declines pseudo, attribute, escaped, and callback queries', t => {
  const { document, engine } = fixture(t)
  const parent = document.querySelector('main')
  parent.innerHTML = '<i class="start"></i><b class="middle" data-x="1"></b><span class="end"></span>'

  for (const selector of [
    '.start:hover ~ .middle ~ .end',
    '.start ~ [data-x] ~ .end',
    '.start\\20x ~ .middle ~ .end',
  ]) {
    assert.deepEqual(
      Array.from(engine.select(selector, document)),
      Array.from(document.querySelectorAll(selector)),
    )
  }

  const visited = []
  const results = engine.select('.start ~ .middle ~ .end', document, element => {
    visited.push(element)
  })
  assert.deepEqual(Array.from(results), Array.from(document.querySelectorAll('.start ~ .middle ~ .end')))
  assert.deepEqual(visited, Array.from(results))
})

test('compiled attribute sibling queries cache each prefix once', t => {
  const { window, document, engine } = fixture(t)
  const parent = document.querySelector('main')
  parent.innerHTML = '<i data-a></i>' + '<b class="end"></b>'.repeat(256)
  const expected = Array.from(document.querySelectorAll('[data-a] ~ .end'))
  const prototype = window.Element.prototype
  const previous = Object.getOwnPropertyDescriptor(prototype, 'previousElementSibling')
  let reads = 0
  Object.defineProperty(prototype, 'previousElementSibling', {
    configurable: true,
    get() { reads++; return previous.get.call(this) },
  })
  t.after(() => Object.defineProperty(prototype, 'previousElementSibling', previous))
  assert.deepEqual(Array.from(engine.select('[data-a] ~ .end', document)), expected)
  assert.ok(reads < 600, `expected prefix caching, got ${reads} sibling reads`)
})

test('compiled attribute sibling queries fall back without WeakMap', t => {
  const { window } = new JSDOM('<!doctype html><main></main>', {
    runScripts: 'outside-only',
  })
  t.after(() => window.close())
  window.WeakMap = undefined
  window.eval(source)
  const document = window.document
  const parent = document.querySelector('main')
  parent.innerHTML = '<i data-a></i>' + '<b class="end"></b>'.repeat(32)
  const actual = window.NW.Dom.select('[data-a] ~ .end', document)
  assert.deepEqual(Array.from(actual), Array.from(document.querySelectorAll('[data-a] ~ .end')))
})

test('a shared parent can reject a sibling chain before walking its children', t => {
  const { window, document, engine } = fixture(t)
  const parent = document.querySelector('main')
  for (let i = 0; i < 256; ++i) {
    const item = document.createElement('i')
    item.className = 'item'
    parent.append(item)
  }
  for (let i = 0; i < 256; ++i) {
    const target = document.createElement('b')
    target.className = 'target'
    parent.append(target)
  }
  const selector = 'section.root > .item ~ .target'
  const expected = Array.from(document.querySelectorAll(selector))
  const elementPrototype = window.Element.prototype
  const next = Object.getOwnPropertyDescriptor(elementPrototype, 'nextElementSibling')
  const previous = Object.getOwnPropertyDescriptor(elementPrototype, 'previousElementSibling')
  let nextReads = 0
  let previousReads = 0
  Object.defineProperty(elementPrototype, 'nextElementSibling', {
    configurable: true,
    get() { nextReads++; return next.get.call(this) },
  })
  Object.defineProperty(elementPrototype, 'previousElementSibling', {
    configurable: true,
    get() { previousReads++; return previous.get.call(this) },
  })
  t.after(() => {
    Object.defineProperty(elementPrototype, 'nextElementSibling', next)
    Object.defineProperty(elementPrototype, 'previousElementSibling', previous)
  })
  assert.deepEqual(Array.from(engine.select(selector, document)), expected)
  assert.equal(nextReads, 0)
  assert.equal(previousReads, 0)
})

test('multi-step pure attribute sibling chains scan each parent once in O(N)', t => {
  const { window, document, engine } = fixture(t)
  const parent = document.querySelector('main')
  parent.innerHTML = '<i data-a></i><b data-b></b>' + '<span class="end"></span>'.repeat(256)
  const selector = '[data-a] ~ [data-b] ~ .end'
  const expected = Array.from(document.querySelectorAll(selector))
  const prototype = window.Element.prototype
  const next = Object.getOwnPropertyDescriptor(prototype, 'nextElementSibling')
  const previous = Object.getOwnPropertyDescriptor(prototype, 'previousElementSibling')
  let reads = 0
  Object.defineProperty(prototype, 'nextElementSibling', {
    configurable: true,
    get() { reads++; return next.get.call(this) },
  })
  Object.defineProperty(prototype, 'previousElementSibling', {
    configurable: true,
    get() { reads++; return previous.get.call(this) },
  })
  t.after(() => {
    Object.defineProperty(prototype, 'nextElementSibling', next)
    Object.defineProperty(prototype, 'previousElementSibling', previous)
  })
  assert.deepEqual(Array.from(engine.select(selector, document)), expected)
  assert.ok(reads < 600, `expected O(N) sibling reads, got ${reads}`)
})

test('mixed sibling chains memoize and handle WeakMap = undefined safely', t => {
  const { document, engine } = fixture(t)
  const main = document.querySelector('main')
  main.innerHTML = '<section><i data-a></i>' + '<span class="end"></span>'.repeat(64) + '</section>' +
    '<div><h1></h1><h2></h2>' + '<p></p>'.repeat(64) + '</div>'
  for (const selector of ['section > [data-a] ~ .end', 'div h2 ~ p', 'h1 + h2 ~ p']) {
    assert.deepEqual(
      Array.from(engine.select(selector, document)),
      Array.from(document.querySelectorAll(selector)),
    )
  }

  const { window: w2 } = new JSDOM('<!doctype html><main></main>', { runScripts: 'outside-only' })
  t.after(() => w2.close())
  w2.WeakMap = undefined
  w2.eval(source)
  const d2 = w2.document
  d2.querySelector('main').innerHTML = '<section><i data-a></i>' + '<span class="end"></span>'.repeat(16) + '</section>'
  assert.deepEqual(
    Array.from(w2.NW.Dom.select('section > [data-a] ~ .end', d2)),
    Array.from(d2.querySelectorAll('section > [data-a] ~ .end')),
  )
})

test('element-rooted simple sibling chains match document.querySelectorAll', t => {
  const { document, engine } = fixture(t)
  const main = document.querySelector('main')
  main.innerHTML = '<section id="s"><i class="start"></i><b class="end"></b><b class="end"></b></section>'
  const sec = document.getElementById('s')
  assert.deepEqual(
    Array.from(engine.select('.start ~ .end', sec)),
    Array.from(sec.querySelectorAll('.start ~ .end')),
  )
  assert.deepEqual(
    Array.from(engine.select('section > .start ~ .end', sec)),
    Array.from(sec.querySelectorAll('section > .start ~ .end')),
  )
})

test('multi-step pure attribute sibling chains work on DocumentFragment direct children', t => {
  const { document, engine } = fixture(t)
  const frag = document.createDocumentFragment()
  const a = document.createElement('i')
  a.setAttribute('data-a', '1')
  const b = document.createElement('b')
  b.setAttribute('data-b', '1')
  const end = document.createElement('span')
  end.className = 'end'
  frag.append(a, b, end)
  assert.deepEqual(Array.from(engine.select('[data-a] ~ [data-b] ~ .end', frag)), [end])
})

test('overlapping stages, interleaved nested parents, match(), and first() match native querySelectorAll', t => {
  const { document, engine } = fixture(t)
  const main = document.querySelector('main')
  main.innerHTML =
    '<div id="overlap"><i data-a></i><b data-b class="end"></b><span class="end"></span></div>' +
    '<div id="p1"><b data-b></b><em class="end"></em>' +
      '<div id="p2"><b data-b></b><em class="end"></em></div>' +
      '<i data-a></i><b data-b></b><em class="end"></em>' +
    '</div>'

  for (const selector of [
    '[data-a] ~ [data-b] ~ .end',
    '[data-a] ~ .end',
    'div > [data-a] ~ .end',
    'main div [data-a] ~ .end',
  ]) {
    const expected = Array.from(document.querySelectorAll(selector))
    assert.deepEqual(Array.from(engine.select(selector, document)), expected, selector)
    assert.equal(engine.first(selector, document), expected[0] || null, selector)
    for (const el of document.querySelectorAll('.end')) {
      assert.equal(engine.match(selector, el), el.matches(selector), selector)
    }
  }

  // Element-rooted multi-parent document order and detached element context
  assert.deepEqual(
    Array.from(engine.select('div > .end', main)),
    Array.from(main.querySelectorAll('div > .end')),
  )
  const detached = document.createElement('div')
  detached.innerHTML = '<i class="start"></i><b class="end"></b>'
  assert.deepEqual(Array.from(engine.select('.start ~ .end', detached)), [detached.querySelector('.end')])
})

test('general sibling fallback and compiled chains via require()', t => {
  const sourcePath =
    process.env['NWSAPI_TEST_SOURCE'] ||
    fileURLToPath(new URL('../../../../src/nwsapi.js', import.meta.url))
  const factory = require(sourcePath)
  const dom = new JSDOM(
    '<!doctype html><html lang="en"><body>' +
      '<i></i><span id="s"></span>' +
      '<section><i data-a></i><b data-b></b><span class="end"></span></section>' +
    '</body></html>',
  )
  t.after(() => dom.window.close())
  const doc = dom.window.document
  const engine = factory(dom.window)
  engine.configure({ VERBOSITY: false, LOGERRORS: false })

  assert.equal(engine.select('i:lang(en) ~ span', doc).length, 2)
  assert.equal(engine.match('i:lang(en) ~ span', doc.getElementById('s')), true)
  assert.equal(engine.select('[data-a] ~ [data-b] ~ .end', doc).length, 1)
  assert.equal(engine.select('section > [data-a] ~ .end', doc).length, 1)
})
