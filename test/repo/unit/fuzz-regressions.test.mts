import { expect, test } from 'vitest'
import { JSDOM } from 'jsdom'
import factory from '../../../dist/nwsapi.js'

test('escaped attribute values remain intact during candidate lookup', t => {
  const dom = new JSDOM('<!doctype html><p></p>')
  t.onTestFinished(() => dom.window.close())
  const document = dom.window.document
  const node = document.getElementsByTagName('p')[0]!
  node.setAttribute('data-value', '\\')
  const engine = factory(dom.window)
  for (const selector of [
    '[data-value=\\\\]',
    'p[data-value=\\\\]',
    '[data-value="\\\\"]',
  ]) {
    expect(Array.from(document.querySelectorAll(selector))).toEqual([node])
    expect(Array.from(engine.select(selector, document))).toEqual([node])
    expect(engine.first(selector, document)).toBe(node)
    expect(engine.match(selector, node)).toBe(true)
  }
})

test('eval detector sentinels remain ordinary selector data', t => {
  const dom = new JSDOM(
    '<!doctype html><p vitiate_eval_inject data-value="vitiate_eval_inject"></p>',
  )
  t.onTestFinished(() => dom.window.close())
  const engine = factory(dom.window)
  const document = dom.window.document
  const node = document.getElementsByTagName('p')[0]!
  for (const selector of [
    'p[vitiate_eval_inject]',
    'p[data-value="vitiate_eval_inject"]',
  ]) {
    expect(Array.from(engine.select(selector, document))).toEqual([node])
    expect(engine.first(selector, document)).toBe(node)
    expect(engine.match(selector, node)).toBe(true)
  }
})

test('CSS attribute name escapes cannot become JavaScript octal escapes', t => {
  const dom = new JSDOM('<!doctype html><p data-value="a"></p>')
  t.onTestFinished(() => dom.window.close())
  const engine = factory(dom.window)
  const document = dom.window.document
  const node = document.getElementsByTagName('p')[0]!
  for (const selector of ['p[\\64 ata-value]', 'p[data-\\76 alue="a"]']) {
    expect(Array.from(engine.select(selector, document))).toEqual([node])
    expect(engine.first(selector, document)).toBe(node)
    expect(engine.match(selector, node)).toBe(true)
  }
  // Minimized by the coverage-guided byte fuzzer.
  // Per CSS Syntax Level 3, escaped type selectors (`\\\\`) plus an EOF-closed
  // attribute block (`[\3`) are valid CSS and must not emit JS octal escapes.
  const selector = String.fromCharCode(92, 92, 92, 92, 91, 92, 51)
  expect(Array.from(engine.select(selector, document))).toEqual([])
  expect(engine.first(selector, document)).toBeNull()
  expect(engine.match(selector, node)).toBe(false)
  // An actually invalid selector with a numeric escape still throws DOMException.
  const invalid = String.fromCharCode(91, 92, 51, 93, 93)
  expect(() => engine.select(invalid, document)).toThrow(
    dom.window.DOMException,
  )
  expect(() => engine.first(invalid, document)).toThrow(dom.window.DOMException)
  expect(() => engine.match(invalid, node)).toThrow(dom.window.DOMException)
})

test('escaped type selectors compile as CSS identifiers, not JavaScript escapes', t => {
  const dom = new JSDOM('<!doctype html><au><p></p></au>')
  t.onTestFinished(() => dom.window.close())
  const engine = factory(dom.window)
  const document = dom.window.document
  const child = document.getElementsByTagName('p')[0]!
  for (const selector of ['a\\u p', 'a\\75>p']) {
    expect(Array.from(engine.select(selector, document))).toEqual([child])
    expect(engine.first(selector, document)).toBe(child)
    expect(engine.match(selector, child)).toBe(true)
  }
  expect(Array.from(engine.select('A\\u _', document))).toEqual([])
})
