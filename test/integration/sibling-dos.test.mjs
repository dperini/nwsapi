import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom')
const factory = require(process.env.NWSAPI_TEST_SOURCE || '../../src/nwsapi.js')

test('match() memoizes general sibling backtracking to avoid exponential DoS', () => {
  const { window } = new JSDOM('<!doctype html><html><body><div id="p"></div></body></html>')
  const { document } = window
  const parent = document.getElementById('p')
  for (let i = 0; i < 200; i += 1) {
    const child = document.createElement('div')
    child.className = 'a'
    parent.appendChild(child)
  }
  const target = document.createElement('div')
  target.className = 'b'
  parent.appendChild(target)

  const engine = factory({ document })
  const selector =
    'div:not(.z) ~ div:not(.z) ~ div:not(.z) ~ div:not(.z) ~ div:not(.z) ~ div:not(.z) ~ div:not(.z) ~ div:not(.z) ~ div.b'
  const start = performance.now()
  assert.equal(engine.match(selector, target), true)
  assert.equal(engine.match(selector.replace('div.b', 'div.missing'), target), false)
  assert.ok(performance.now() - start < 250)
})

test('match() with ~ preserves registerSelector modvar', () => {
  const { window } = new JSDOM('<!doctype html><html><body><div id="p"><div class="a"></div><div class="b"></div></div></body></html>')
  const { document } = window
  const target = document.querySelector('.b')
  const engine = factory({ document })

  engine.registerSelector(
    'sibling-modvar',
    /^:sibling-modvar\b(.*)/,
    (_match, source) => ({
      source: 'if(customFlag===1){' + source + '}',
      modvar: 'customFlag=1',
      status: true,
    }),
  )

  assert.equal(engine.match('div:not(.z) ~ div:sibling-modvar', target), true)
})

test('match() avoids Set allocation on instant misses', () => {
  const { window } = new JSDOM('<!doctype html><html><body><div id="p"><div class="a"></div><div class="b"></div></div></body></html>')
  const { document } = window
  const target = document.querySelector('.b')
  const engine = factory({ document })

  const OriginalSet = globalThis.Set
  let setCount = 0
  globalThis.Set = function WrappedSet(...args) {
    setCount += 1
    return new OriginalSet(...args)
  }
  try {
    assert.equal(engine.match('div:not(.z) ~ span.missing', target), false)
    assert.equal(setCount, 0)
  } finally {
    globalThis.Set = OriginalSet
  }
})
