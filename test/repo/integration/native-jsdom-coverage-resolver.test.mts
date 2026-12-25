import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { JSDOM } from 'jsdom'
import { test } from 'vitest'
import type { DOMSelectorAdapter } from '../../../src/adapter/dom-selector.mts'
import type { NativeQueryBinding } from '../../../src/adapter/native-query.mts'
import { requireNativeAddon } from '../common/native-env.mts'

const require = createRequire(import.meta.url)
const addon = requireNativeAddon()

type HostWindow = Window & typeof globalThis
type AdapterInstance = InstanceType<DOMSelectorAdapter>

test.skipIf(!addon)(
  'native regex and resolver patterns cover escapes, classes, quantifiers, and fallbacks',
  () => {
    const DOMSelector =
      require('../../../dist/adapter/dom-selector.js') as DOMSelectorAdapter
    const binding = require(addon!) as NativeQueryBinding
    const { window } = new JSDOM(
      '<!doctype html><main><p id=p1 data-v="ab\t\n\r\f\v\0cd"></p></main>',
    )
    try {
      const document = window.document
      const p1 = document.getElementById('p1')!
      let calls = 0
      const adapter = new DOMSelector(
        window as unknown as HostWindow,
        document,
        {
          nativeQuery: {
            ...binding,
            queryHost(...args: Parameters<NativeQueryBinding['queryHost']>) {
              calls++
              return binding.queryHost(...args)
            },
          },
        },
      )
      const engine = adapter.engine
      engine.registerOperator('@=', { p1: '^', p2: '$', p3: 'true' })

      const validOps: Array<[string, string, string, string, boolean]> = [
        ['^\\t\\n\\r\\f\\v\\0', '$', 'ab', '\t\n\r\f\v\0ab', true],
        ['^[\\t\\n\\r\\f\\v\\0]+', '$', 'ab', '\t\r\v\0ab', true],
        ['^[\\x41-\\x5a\\u0061]{2,3}', '$', 'z', 'Aaz', true],
        ['^[\\x41]{0,}', '$', 'z', 'AAz', true],
        ['^[\\x41]{2,}', '$', 'z', 'AAAz', true],
        ['^[\\x41]{2}', '$', 'z', 'AAz', true],
        ['^\\d{0,}', '$', 'z', '12z', true],
        ['^\\d{2,}', '$', 'z', '123z', true],
        ['^.{0,}', '$', 'z', 'xyz', true],
        ['^.{2,}', '$', 'z', 'wxyz', true],
        ['^(?:a)', '(?:b)$', 'x', 'axb', true],
        ['(?:a|b)', '(?:[a|b])', 'x', 'axb', true],
        ['(?:(?:\\a))', '(?:(c))', 'x', 'axc', true],
        ['(?:a)(?:b)', '$', 'x', 'abx', true],
        ['^(?:[a|b])', '$', 'x', '|x', true],
        ['^(?:(c))', '$', 'x', 'cx', true],
        ['^(?:\\a)', '$', 'x', 'ax', true],
      ]
      for (const [p1Pat, p2Pat, val, attrVal, expectMatch] of validOps) {
        engine.Operators['@='] = { p1: p1Pat, p2: p2Pat, p3: 'true' }
        engine.configure({}, true)
        p1.setAttribute('data-v', attrVal)
        const sel = `p[data-v@="${val}"]`
        const res = adapter.querySelectorAll(sel, document)
        assert.equal(res.length === 1, expectMatch, p1Pat)
      }

      const invalidNativeOps: Array<Record<string, unknown>> = [
        { p1: '^', p2: '$', p3: 'maybe' },
        { p1: 123, p2: '$', p3: 'true' },
        { p1: 'a'.repeat(129), p2: '$', p3: 'true' },
        { p1: '^\\', p2: '$', p3: 'true' },
        { p1: '^\\d{bad}', p2: '$', p3: 'true' },
        { p1: '^\\d{129}', p2: '$', p3: 'true' },
        { p1: '^\\d{3,1}', p2: '$', p3: 'true' },
        { p1: '^\\dx', p2: '$', p3: 'true' },
        { p1: '^\\b+', p2: '$', p3: 'true' },
        { p1: '^\\xZZ', p2: '$', p3: 'true' },
        { p1: '^\\u12', p2: '$', p3: 'true' },
        { p1: '^\\q', p2: '$', p3: 'true' },
        { p1: '^[\\Da]', p2: '$', p3: 'true' },
        { p1: '^[a\\D]', p2: '$', p3: 'true' },
        { p1: '^[\\s\\D]', p2: '$', p3: 'true' },
        { p1: '^[a\\', p2: '$', p3: 'true' },
        { p1: '^[\\xZZ]', p2: '$', p3: 'true' },
        { p1: '^[\\q]', p2: '$', p3: 'true' },
        { p1: '^[a-\\', p2: '$', p3: 'true' },
        { p1: '^[a-', p2: '$', p3: 'true' },
        { p1: '^[\\u0100]', p2: '$', p3: 'true' },
        { p1: '^[a-\\u0100]', p2: '$', p3: 'true' },
        { p1: '^[z-a]', p2: '$', p3: 'true' },
        { p1: '^[abc', p2: '$', p3: 'true' },
        { p1: '^[a-z]{bad}', p2: '$', p3: 'true' },
        { p1: '^[a-z]{129}', p2: '$', p3: 'true' },
        { p1: '^[a-z]{3,1}', p2: '$', p3: 'true' },
        { p1: '^.{bad}', p2: '$', p3: 'true' },
        { p1: '^.{129}', p2: '$', p3: 'true' },
        { p1: '^.{3,1}', p2: '$', p3: 'true' },
        { p1: '^(?:a|b)', p2: '$', p3: 'true' },
        { p1: '^(?:a)(?:b)', p2: '$', p3: 'true' },
        { p1: '^a|b', p2: '$', p3: 'true' },
      ]
      for (const op of invalidNativeOps) {
        engine.Operators['@='] = op
        assert.equal(adapter.supports('p[data-v@="x"]'), true)
        assert.ok(
          Array.isArray(adapter.querySelectorAll('p[data-v@="x"]', document)),
        )
      }

      assert.equal(adapter.supports('p[data-v="/*@=*/x\\@="]'), true)
      assert.equal(adapter.supports('p[data-v="x"]/*unclosed'), true)
      assert.ok(
        Array.isArray(
          adapter.querySelectorAll('p[data-v="/*@=*/x\\@="]', document),
        ),
      )
      assert.ok(
        Array.isArray(
          adapter.querySelectorAll('p[data-v="x"]/*unclosed', document),
        ),
      )

      engine.registerSelector('custom:bad', /^:bad(.*)/, (match, source) => ({
        match,
        status: true,
        source,
      }))
      const entry = engine.Selectors['custom:bad']!
      entry.Callback = null as unknown as typeof entry.Callback
      assert.throws(() => adapter.querySelectorAll('p:other:bad', document), {
        name: 'SyntaxError',
      })
      assert.equal(adapter.supports('p/*:bad*/\\:bad[x=":bad"]'), false)

      const savedCombinators = engine.Combinators
      const savedCfgComb = engine.CFG.combinators
      try {
        engine.Combinators = { '!': 'not-fn' as unknown as () => string }
        assert.throws(() => adapter.querySelectorAll('p!p', document), {
          name: 'SyntaxError',
        })
        engine.Combinators = undefined as unknown as typeof savedCombinators
        engine.CFG.combinators = '[>+~\\x2f/]'
        assert.throws(() => adapter.querySelectorAll('p/p', document), {
          name: 'SyntaxError',
        })
        engine.CFG.combinators = '[>+~'
        assert.deepEqual(adapter.querySelectorAll('p>p', document), [])
      } finally {
        engine.Combinators = savedCombinators
        engine.CFG.combinators = savedCfgComb
      }

      const beforeFallback = calls
      engine.Operators['@='] = { p1: '^a|b', p2: '$', p3: 'true' }
      assert.ok(
        Array.isArray(adapter.querySelectorAll('p[data-v@="x"]', document)),
      )
      assert.equal(calls, beforeFallback)
    } finally {
      window.close()
    }
  },
)

test.skipIf(!addon)(
  'NodeList wrappers, supports, stylesheet checks, and adapter lifecycle cover remaining paths',
  () => {
    const DOMSelector =
      require('../../../dist/adapter/dom-selector.js') as DOMSelectorAdapter
    const binding = require(addon!) as NativeQueryBinding
    const { window } = new JSDOM(
      '<!doctype html><main><p id=a></p><p id=b></p></main>',
    )
    try {
      const document = window.document
      const host = window as unknown as HostWindow
      DOMSelector.configure(host, { NODE_LIST: true, CACHE_LIMIT: 8 })
      assert.throws(
        () => DOMSelector.configure(host, { CACHE_LIMIT: -1 }),
        TypeError,
      )
      assert.throws(
        () => DOMSelector.configure(host, { VERBOSITY: false }),
        /VERBOSITY: true/,
      )
      const adapter = new DOMSelector(host, document, { nativeQuery: binding })

      const list = adapter.querySelectorAll(
        'p',
        document,
      ) as NodeListOf<Element>
      assert.equal(list.length, 2)
      assert.equal(list.item(0)?.id, 'a')
      assert.equal(list.item(99), null)
      assert.throws(
        () => (list as unknown as { item(): unknown }).item(),
        TypeError,
      )
      assert.throws(
        () =>
          (list as unknown as { forEach(cb: unknown): void }).forEach('bad'),
        TypeError,
      )
      const visited: string[] = []
      const ctx = { tag: 'ok' }
      list.forEach(function (this: typeof ctx, node: Element, idx: number) {
        visited.push(`${this.tag}:${idx}:${node.id}`)
      }, ctx)
      assert.deepEqual(visited, ['ok:0:a', 'ok:1:b'])
      assert.deepEqual(
        Array.from(list, el => el.id),
        ['a', 'b'],
      )
      assert.deepEqual(
        Array.from(list.values(), el => el.id),
        ['a', 'b'],
      )
      assert.deepEqual(Array.from(list.keys()), [0, 1])
      assert.deepEqual(
        Array.from(list.entries(), ([i, el]) => [i, el.id]),
        [
          [0, 'a'],
          [1, 'b'],
        ],
      )

      const savedNodeList = window.NodeList
      Object.defineProperty(window, 'NodeList', {
        configurable: true,
        value: undefined,
      })
      try {
        assert.ok(Array.isArray(adapter.querySelectorAll('p', document)))
      } finally {
        Object.defineProperty(window, 'NodeList', {
          configurable: true,
          value: savedNodeList,
        })
      }

      assert.equal(adapter.supports(123), false)
      assert.deepEqual(adapter.extractSubjects(), [
        { id: null, className: null, tag: null },
      ])

      const p = document.getElementById('a')!
      const text = document.createTextNode('x')
      assert.equal(adapter.check('p', text).match, false)
      assert.equal(adapter.check('p[', p).match, false)
      for (let index = 0; index < 260; index++) {
        adapter.check(`.c${index}`, p)
      }
      assert.equal(adapter.selectors?.size, 256)
      adapter.clear(false)
      adapter.clear(true)
      assert.equal(adapter.selectors?.size, 0)

      adapter.install(false)
      adapter.uninstall()
    } finally {
      window.close()
    }

    const plainDom = new JSDOM('<!doctype html><main><p></p></main>')
    try {
      const plainHost = plainDom.window as unknown as HostWindow
      DOMSelector.configure(plainHost, { LEGACY: true })
      const plainAdapter = new DOMSelector(plainHost)
      plainAdapter.install(false)
      assert.equal(plainDom.window.document.querySelector('p')?.localName, 'p')
      plainAdapter.uninstall()
    } finally {
      plainDom.window.close()
    }

    const useDom1 = new JSDOM('<!doctype html><main><p></p></main>')
    const useDom2 = new JSDOM('<!doctype html><main><p></p></main>')
    try {
      const factory = require('../../../dist/nwsapi.js') as (
        host: HostWindow,
      ) => AdapterInstance['engine']
      const host1 = useDom1.window as unknown as HostWindow
      const host2 = useDom2.window as unknown as HostWindow
      const engine1 = factory(host1)
      assert.throws(
        () => DOMSelector.use(host1, {} as AdapterInstance['engine']),
        /engine for this document/,
      )
      engine1.configure({ VERBOSITY: false })
      assert.throws(() => DOMSelector.use(host1, engine1), /VERBOSITY: true/)
      engine1.configure({ VERBOSITY: true })
      assert.equal(DOMSelector.use(host1, engine1), engine1)
      assert.throws(
        () => DOMSelector.use(host1, factory(host1)),
        /already has an adapter engine/,
      )
      engine1.select('p', useDom2.window.document)
      assert.throws(
        () => DOMSelector.use(host2, engine1),
        /bound to another document/,
      )
    } finally {
      useDom1.window.close()
      useDom2.window.close()
    }
  },
)
