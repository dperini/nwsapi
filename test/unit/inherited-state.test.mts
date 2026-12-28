import { JSDOM } from 'jsdom'
import { expect, test } from 'vitest'
import factory from '../../dist/nwsapi.js'

test('language inheritance survives detachment and reparenting', t => {
  const { window } = new JSDOM(
    '<!doctype html><main lang="en"><i></i></main><aside lang="fr"></aside>',
  )
  t.onTestFinished(() => window.close())
  const engine = factory(window)
  const main = window.document.querySelector('main')!
  const aside = window.document.querySelector('aside')!
  const child = main.firstElementChild!
  expect(engine.match(':lang(en)', child)).toBe(true)
  main.remove()
  expect(engine.match(':lang(en)', child)).toBe(true)
  aside.append(child)
  expect(engine.match(':lang(fr)', child)).toBe(true)
  expect(engine.match(':lang(en)', child)).toBe(false)
})

test('fallback directionality respects an explicit inherited direction after moves', t => {
  const { window } = new JSDOM(
    '<!doctype html><main dir="rtl"><i>English</i></main><aside dir="ltr"></aside>',
  )
  t.onTestFinished(() => window.close())
  const engine = factory(window)
  Reflect.get(engine, 'Snapshot').matchesNative = (
    _node: Element,
    _selector: string,
    fallback: boolean,
  ) => fallback
  const child = window.document.querySelector('i')!
  expect(engine.match(':dir(rtl)', child)).toBe(true)
  expect(engine.match(':dir(ltr)', child)).toBe(false)
  window.document.querySelector('aside')!.append(child)
  expect(engine.match(':dir(rtl)', child)).toBe(false)
  expect(engine.match(':dir(ltr)', child)).toBe(true)
})

test('focus-within fallback distinguishes default body state from actual focus', t => {
  const { window } = new JSDOM(
    '<!doctype html><body tabindex="0"><input></body>',
  )
  t.onTestFinished(() => window.close())
  const engine = factory(window)
  const { body } = window.document
  let focused: Element | null = null
  Reflect.get(engine, 'Snapshot').matchesNative = (
    node: Element,
    selector: string,
    fallback: boolean,
  ) => (selector === ':focus' ? node === focused : fallback)
  expect(engine.match(':focus-within', body)).toBe(false)
  body.focus()
  focused = body
  expect(engine.match(':focus-within', body)).toBe(true)
  body.blur()
  focused = null
  expect(engine.match(':focus-within', body)).toBe(false)
  const input = window.document.querySelector('input')!
  input.focus()
  focused = input
  expect(engine.match(':focus-within', body)).toBe(true)
})

test('focus matching falls back to activeElement when native matches is absent', t => {
  const { window } = new JSDOM(
    '<!doctype html><input><button>Focus</button><iframe></iframe>',
  )
  t.onTestFinished(() => window.close())
  Object.defineProperty(window.Element.prototype, 'matches', {
    value: undefined,
  })
  const engine = factory(window)
  const input = window.document.querySelector('input')!
  const button = window.document.querySelector('button')!
  const frame = window.document.querySelector('iframe')!
  expect(engine.match(':focus', input)).toBe(false)
  input.focus()
  expect(engine.match(':focus', input)).toBe(true)
  expect(engine.match(':focus', button)).toBe(false)
  button.focus()
  expect(engine.match(':focus', input)).toBe(false)
  expect(engine.match(':focus', button)).toBe(true)
  frame.focus()
  expect(engine.match(':focus', frame)).toBe(false)
})

test(':lang() matches Chrome across inherited prefixes, SVG, xml:lang, MathML, empty lang, and detached trees', t => {
  const { window } = new JSDOM(
    '<!doctype html><html lang="en-US"><body>' +
      '<div id="us" lang="en-US"><p id="us-child"></p>' +
      '<svg id="svg" lang="de-AT"><g id="svg-child"></g></svg>' +
      '<svg id="xml" lang="fr" xml:lang="de"><g id="xml-child"></g></svg></div>' +
      '<div id="upper" lang="EN"><p id="upper-child"></p></div>' +
      '<div id="region" lang="en-DE"><p id="region-child"></p></div>' +
      '<div id="de" lang="de"><div id="none" lang=""><p id="none-child"></p></div></div>' +
      '<math id="m1" lang="es-MX"><mi id="mi1"></mi></math>' +
      '<math id="m2" lang="fr" xml:lang="es-MX"><mi id="mi2"></mi></math>' +
      '</body></html>',
  )
  t.onTestFinished(() => window.close())
  const engine = factory(window)
  const { document } = window
  const ids = (sel: string) =>
    Array.from(engine.select(sel, document))
      .filter((e: Element) => e.id)
      .map((e: Element) => e.id)

  expect(ids(':lang(en)')).toEqual([
    'us',
    'us-child',
    'upper',
    'upper-child',
    'region',
    'region-child',
    'm1',
    'mi1',
  ])
  expect(ids(':lang(de)')).toEqual([
    'svg',
    'svg-child',
    'xml',
    'xml-child',
    'de',
  ])
  expect(ids(':lang(fr)')).toEqual([])
  expect(ids(':lang(es)')).toEqual(['m2', 'mi2'])
  expect(ids('p:not(:lang(en))')).toEqual(['none-child'])

  const root = document.createElement('div')
  root.lang = 'de-AT'
  root.innerHTML = '<p></p>'
  expect(engine.match('p:lang(de)', root.firstElementChild!)).toBe(true)
  expect(engine.match('p:lang(en)', root.firstElementChild!)).toBe(false)
  root.removeAttribute('lang')
  expect(engine.match('p:lang(en)', root.firstElementChild!)).toBe(false)
})
