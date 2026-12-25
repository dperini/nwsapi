import { JSDOM } from 'jsdom'
import { expect, test } from 'vitest'
import createNwsapi from '../../../dist/nwsapi.js'

test('issue 269: hex-escaped ids, tags, and attribute names resolve cleanly', t => {
  const { window } = new JSDOM(
    '<!doctype html><html lang="en"><body><section>' +
      '<div id="a\\c" data-x="1" data-2o="2" data-a(b="3">x</div>' +
      '<div id="a b">y</div>' +
      '<div id="2o">z</div>' +
      '</section></body></html>',
  )
  t.onTestFinished(() => window.close())
  const engine = createNwsapi(window)
  const divs = window.document.querySelectorAll('div')

  const idCases: Array<[string, Element]> = [
    ['#a\\5c c', divs[0]!],
    ['#a\\20 b', divs[1]!],
    ['#\\32 o', divs[2]!],
    ['#a\\\\c', divs[0]!],
    ['div#a\\5c c:lang(en)', divs[0]!],
    ['\\64 iv#a\\5c c', divs[0]!],
  ]
  for (const [selector, expected] of idCases) {
    expect(engine.select(selector, window.document), selector).toEqual([
      expected,
    ])
    expect(engine.first(selector, window.document), selector).toBe(expected)
    expect(engine.match(selector, expected), selector).toBe(true)
  }

  for (const selector of ['\\64 iv', '\\64 iv:lang(en)', 'd\\69 v:lang(en)']) {
    expect(engine.select(selector, window.document), selector).toHaveLength(3)
  }

  for (const selector of [
    'div[data-\\78]:lang(en)',
    'div[data-\\32 o]:lang(en)',
    'div[*|data-\\78="1"]:lang(en)',
    'div[*|data-a\\28 b]:lang(en)',
  ]) {
    expect(engine.select(selector, window.document), selector).toEqual([
      divs[0]!,
    ])
  }
})

test('issue 261: scan-resistant cache retains hot plans across unique ID queries', t => {
  const { window } = new JSDOM(
    '<!doctype html><div><label for="id1">A</label><input id="id1"><span aria-labelledby="id1"></span></div>',
  )
  t.onTestFinished(() => window.close())
  const engine = createNwsapi(window)
  const hot = [
    'label:lang(en)',
    'input:lang(en)',
    'span:lang(en)',
    'div:lang(en)',
  ]
  for (let round = 0; round < 3; round++) {
    for (const selector of hot) {
      engine.select(selector, window.document)
    }
  }
  for (let i = 0; i < 2000; i++) {
    engine.select(`[aria-labelledby~="gen-id-${i}"]`, window.document)
  }
  const resolvers = (
    engine as unknown as {
      selectResolvers?: { has?(key: string): boolean }
    }
  ).selectResolvers
  for (const selector of hot) {
    expect(resolvers?.has?.(selector), selector).toBe(true)
  }
})

test('issue 162: callback returning false short-circuits DOM work and supports 2-arg/3-arg install()', t => {
  const { window } = new JSDOM(
    '<!doctype html><section id="root">' +
      '<p data-k="x" id="p1"></p>' +
      '<div data-k="x" id="d1"></div>' +
      '<div data-k="x" id="d2"></div>' +
      '<div data-k="x" id="d3"></div>' +
      '</section>',
  )
  t.onTestFinished(() => window.close())
  const engine = createNwsapi(window)

  let reads = 0
  for (const el of window.document.querySelectorAll('p, div')) {
    const orig = el.getAttribute.bind(el)
    el.getAttribute = name => {
      if (name === 'data-k') {
        reads++
      }
      return orig(name)
    }
  }

  // 1. Direct select with callback returning false stops on first match
  let calls = 0
  const firstRes = engine.select('div[data-k="x"]', window.document, () => {
    calls++
    return false
  })
  expect(reads).toBe(1)
  expect(calls).toBe(1)
  expect(firstRes).toHaveLength(1)
  expect(1 in firstRes).toBe(false)

  // 2. Cached plan reuse: full query still returns all 3, then callback query short-circuits again
  const fullRes = engine.select('div[data-k="x"]', window.document)
  expect(fullRes).toHaveLength(3)

  reads = 0
  calls = 0
  const cachedCbRes = engine.select('div[data-k="x"]', window.document, () => {
    calls++
    return false
  })
  expect(reads).toBe(1)
  expect(calls).toBe(1)
  expect(cachedCbRes).toHaveLength(1)

  // 3. Pure candidate seed stops after first match
  let seedCalls = 0
  const seedRes = engine.select('div', window.document, () => {
    seedCalls++
    return false
  })
  expect(seedCalls).toBe(1)
  expect(seedRes).toHaveLength(1)

  // 4. Comma-separated selector visits in document order and stops on false before touching <div>
  reads = 0
  let commaCalls = 0
  const commaRes = engine.select(
    'div[data-k="x"], p[data-k="x"]',
    window.document,
    el => {
      commaCalls++
      expect(el.id).toBe('p1')
      return false
    },
  )
  expect(reads).toBeLessThanOrEqual(1)
  expect(commaRes).toHaveLength(1)

  // 5. install() supports both 2-arg and 3-arg querySelectorAll with true short-circuiting
  engine.install()
  try {
    reads = 0
    let qsa2Calls = 0
    const qsa2 = (
      window.document.querySelectorAll as unknown as (
        sel: string,
        cb: (el: Element) => unknown,
      ) => NodeListOf<Element>
    )('div[data-k="x"]', () => {
      qsa2Calls++
      return false
    })
    expect(reads).toBe(1)
    expect(qsa2Calls).toBe(1)
    expect(qsa2.length).toBe(1)

    reads = 0
    let qsa3Calls = 0
    const section = window.document.getElementById('root')!
    const qsa3 = (
      window.document.querySelectorAll as unknown as (
        sel: string,
        ctx: Element,
        cb: (el: Element) => unknown,
      ) => NodeListOf<Element>
    )('div[data-k="x"]', section, () => {
      qsa3Calls++
      return false
    })
    expect(reads).toBe(1)
    expect(qsa3Calls).toBe(1)
    expect(qsa3.length).toBe(1)
  } finally {
    engine.uninstall()
  }

  // 6. selectDeep() stops early when callback returns false
  let deepCalls = 0
  const deepRes = engine.selectDeep('div', window.document, () => {
    deepCalls++
    return false
  })
  expect(deepCalls).toBe(1)
  expect(deepRes).toHaveLength(1)
})
