import { JSDOM } from 'jsdom'
import { expect, test } from 'vitest'
import factory from '../../../../../dist/nwsapi.js'

test('switchContext updates QUIRKS_MODE when compatMode changes on the same document', () => {
  const dom = new JSDOM(
    '<!doctype html><div><button class="Foo"></button></div>',
  )
  const { document } = dom.window
  const nw = factory(dom.window)
  const div = document.querySelector('div')!

  const button = div.firstElementChild!

  expect(nw.match('button.foo', button)).toBe(false)

  Object.defineProperty(document, 'compatMode', {
    configurable: true,
    value: 'BackCompat',
  })

  // Switching context on the same document updates QUIRKS_MODE.
  nw.select('div', document.body)
  expect(nw.match('button.foo', button)).toBe(true)
})
