import { createRequire } from 'node:module'
import { JSDOM } from 'jsdom'
import { expect, test } from 'vitest'

const require = createRequire(import.meta.url)
const factory = require('../../../dist/nwsapi.js') as (global: {
  document: Document
}) => { match: (selector: string, element: Element) => boolean }

test('match() memoizes general sibling backtracking to avoid exponential DoS', () => {
  const { window } = new JSDOM(
    '<!doctype html><html><body><div id="p"></div></body></html>',
  )
  const { document } = window
  const parent = document.getElementById('p')!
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
  expect(engine.match(selector, target)).toBe(true)
  expect(engine.match(selector.replace('div.b', 'div.missing'), target)).toBe(
    false,
  )
  expect(performance.now() - start).toBeLessThan(250)
})
