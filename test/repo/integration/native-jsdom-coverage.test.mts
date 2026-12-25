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

function createDomAdapter(
  html: string,
  options?: { contentType?: string },
): {
  window: InstanceType<typeof JSDOM>['window']
  document: Document
  adapter: AdapterInstance
  fallback: AdapterInstance
  getCalls: () => number
  setForceSupported: (value: boolean) => void
} {
  const DOMSelector =
    require('../../../dist/adapter/dom-selector.js') as DOMSelectorAdapter
  const binding = require(addon!) as NativeQueryBinding
  const dom = new JSDOM(html, options)
  const window = dom.window
  const document = window.document
  let calls = 0
  let forceSupported = false
  const host = window as unknown as HostWindow
  const adapter = new DOMSelector(host, document, {
    nativeQuery: {
      ...binding,
      supportsHostSelector(
        ...args: Parameters<NativeQueryBinding['supportsHostSelector']>
      ) {
        return forceSupported ? true : binding.supportsHostSelector(...args)
      },
      queryHost(...args: Parameters<NativeQueryBinding['queryHost']>) {
        calls++
        return binding.queryHost(...args)
      },
    },
  })
  const fallback = new DOMSelector(host, document)
  return {
    window,
    document,
    adapter,
    fallback,
    getCalls: () => calls,
    setForceSupported: (value: boolean) => {
      forceSupported = value
    },
  }
}

test.skipIf(!addon)(
  'native state selectors cover range, validity, default, indeterminate, and placeholder',
  () => {
    const { window, document, adapter, fallback } = createDomAdapter(
      '<!doctype html><form id=f><input id=inR type=number min=1 max=10 value=5>' +
        '<input id=low type=number min=1 max=10 value=0>' +
        '<input id=high type=number min=1 max=10 value=12>' +
        '<input id=rng type=range min=1 max=10 value=5>' +
        '<fieldset id=fsBad><input id=req required></fieldset>' +
        '<fieldset id=fsGood><input id=opt></fieldset>' +
        '<select><option id=o1 selected>a</option><option id=o2>b</option></select>' +
        '<input id=cb type=checkbox checked><input id=cbInd type=checkbox>' +
        '<input id=r1 type=radio name=g><input id=r2 type=radio name=g>' +
        '<input id=r3 type=radio name=g2 checked><input id=r4 type=radio name=g2>' +
        '<progress id=pInd></progress><progress id=pVal value=1 max=2></progress>' +
        '<input id=ph1 type=text placeholder=hint><textarea id=ph2 placeholder=hint></textarea>' +
        '<input id=img1 type=image></form><input id=img2 form=f type=image>',
    )
    try {
      const cbInd = document.getElementById('cbInd') as HTMLInputElement
      cbInd.indeterminate = true
      const detachedRadio = document.createElement('input')
      detachedRadio.type = 'radio'
      detachedRadio.name = 'solo'
      assert.equal(adapter.matches(':indeterminate', detachedRadio), true)

      const selectors: readonly string[] = [
        ':in-range',
        ':out-of-range',
        'fieldset:valid',
        'fieldset:invalid',
        'form:invalid',
        ':default',
        ':indeterminate',
        ':placeholder-shown',
      ]
      for (const selector of selectors) {
        assert.deepEqual(
          adapter.querySelectorAll(selector, document),
          fallback.querySelectorAll(selector, document),
          selector,
        )
      }
      const r2 = document.getElementById('r2') as HTMLInputElement
      r2.checked = true
      assert.deepEqual(
        adapter.querySelectorAll('input[type=radio]:indeterminate', document),
        [],
      )

      const snapshot = adapter.engine.Snapshot as {
        isRadioGroupChecked?: unknown
      }
      const savedRadioCheck = snapshot.isRadioGroupChecked
      snapshot.isRadioGroupChecked = undefined
      try {
        r2.checked = false
        assert.equal(
          adapter.querySelectorAll('input[type=radio]:indeterminate', document)
            .length,
          2,
        )
        r2.checked = true
        assert.deepEqual(
          adapter.querySelectorAll('input[type=radio]:indeterminate', document),
          [],
        )
        assert.equal(adapter.matches(':indeterminate', detachedRadio), true)
        const unnamedRadio = document.createElement('input')
        unnamedRadio.type = 'radio'
        document.body.append(unnamedRadio)
        assert.equal(adapter.matches(':indeterminate', unnamedRadio), true)
        const checkedRadio = document.getElementById('r3') as HTMLInputElement
        assert.equal(adapter.matches(':indeterminate', checkedRadio), false)
      } finally {
        snapshot.isRadioGroupChecked = savedRadioCheck
      }
    } finally {
      window.close()
    }
  },
)

test.skipIf(!addon)(
  'native state selectors cover host matchers, display readers, functional, and custom states',
  () => {
    const { window, document, adapter } = createDomAdapter(
      '<!doctype html><main dir=rtl lang=en-US><a id=link href=#>link</a>' +
        '<dialog id=dlg open></dialog><video id=vid></video>' +
        '<div id=pop popover><span id=child>x</span></div>' +
        '<svg><g id=svgNode></g></svg>' +
        '<x-custom id=custom></x-custom>' +
        '<x-host id=shost><p slot=s class=assigned></p>text</x-host></main>',
    )
    try {
      const link = document.getElementById('link') as HTMLElement & {
        visited?: boolean
      }
      link.visited = true
      const dlg = document.getElementById('dlg')!
      const vid = document.getElementById('vid')!
      const pop = document.getElementById('pop')!
      const child = document.getElementById('child')!
      const custom = document.getElementById('custom')!
      const shost = document.getElementById('shost')!
      const shadow = shost.attachShadow({ mode: 'open' })
      shadow.innerHTML =
        '<slot></slot><slot name=s></slot><slot name=empty></slot>'

      const doc = document as Document & {
        fullscreenElement: Element | null
        pictureInPictureElement: Element | null
      }
      Object.defineProperty(doc, 'fullscreenElement', {
        configurable: true,
        value: child,
      })
      Object.defineProperty(doc, 'pictureInPictureElement', {
        configurable: true,
        value: vid,
      })

      const matched = new Set<string>([
        ':hover',
        ':autofill',
        ':-webkit-autofill',
        ':open',
        ':user-valid',
        ':placeholder-shown',
        ':indeterminate',
        ':modal',
        ':fullscreen',
        ':-webkit-full-screen-ancestor',
        ':current(a)',
        ':active-view-transition-type(slide)',
        ':state(ready)',
        ':state(-ok)',
        ':state(--dash)',
        ':state(1a)',
        ':state(\ufffda)',
      ])
      custom.matches = ((selector: string): boolean =>
        matched.has(selector)) as Element['matches']
      dlg.matches = ((selector: string): boolean =>
        selector === ':modal' || selector === ':open') as Element['matches']
      pop.matches = ((selector: string): boolean =>
        selector === ':popover-open') as Element['matches']
      vid.matches = ((selector: string): boolean =>
        selector === ':playing' ||
        selector === ':picture-in-picture') as Element['matches']
      link.matches = ((selector: string): boolean =>
        selector === ':hover' || selector === ':autofill') as Element['matches']

      const queries: readonly string[] = [
        ':visited',
        ':hover',
        ':autofill',
        ':open',
        ':user-valid',
        ':modal',
        ':fullscreen',
        ':fullscreen-ancestor',
        ':picture-in-picture',
        ':popover-open',
        ':playing',
        ':dir(rtl)',
        ':lang(en)',
        ':nth-child(1)',
        ':current(/*c*/a)',
        ':active-view-transition-type(slide)',
        ':state(ready)',
        ':state(--dash)',
        ':state(\\31 a)',
        ':state(\\31\r\na)',
        ':state(\\0)',
        ':state(\\110000)',
        ':state(\\-ok)',
        ':state(a\0b)',
        'svg :indeterminate',
      ]
      for (const selector of queries) {
        assert.ok(Array.isArray(adapter.querySelectorAll(selector, document)))
      }

      assert.equal(
        adapter.querySelectorAll('slot[name=s]:has-slotted', shadow).length,
        1,
      )
      assert.equal(
        adapter.querySelectorAll('slot[name=empty]:has-slotted', shadow).length,
        0,
      )
      assert.equal(
        adapter.querySelectorAll('slot:has-slotted(.assigned)', shadow).length,
        1,
      )
      assert.equal(
        adapter.querySelectorAll('slot:has-slotted(.missing)', shadow).length,
        0,
      )
      assert.throws(
        () =>
          adapter.querySelectorAll('slot:has-slotted ( .assigned )', shadow),
        {
          name: 'SyntaxError',
        },
      )

      const snapshot = adapter.engine.Snapshot
      const origMatchesNative = snapshot.matchesNative
      snapshot.matchesNative = (): undefined => undefined
      try {
        assert.deepEqual(
          adapter.querySelectorAll('slot:has-slotted(.assigned)', shadow),
          [shadow.querySelector('slot[name=s]')],
        )
      } finally {
        snapshot.matchesNative = origMatchesNative
      }
    } finally {
      window.close()
    }
  },
)

test.skipIf(!addon)(
  'native state parser handles comments, escapes, brackets, and invalid pseudos',
  () => {
    const { window, document, adapter, setForceSupported } = createDomAdapter(
      '<!doctype html><x-host id=h><p slot=s class=a></p></x-host>',
    )
    try {
      const shost = document.getElementById('h')!
      const shadow = shost.attachShadow({ mode: 'open' })
      shadow.innerHTML = '<slot name=s></slot>'

      const trickySelectors: readonly string[] = [
        ':is(:state(1bad), x-host)',
        ':is(:state(-1bad), x-host)',
        ':is(:state(foo\\), x-host)',
        ':is(:state(foo\\\n), x-host)',
        ':is(:state(a\ud800b), x-host)',
        ':is(:state(a/*c*/b), x-host)',
        ':is(:state/*c*/(foo), x-host)',
        ':is(: /*c*/state (foo), x-host)',
        ':is(\\:state(foo), x-host)',
        ':is(:state("[a]/*c*/"), x-host)',
        ':is(:state(foo/*unclosed), x-host)',
        ':is(:current(a\\)b), x-host)',
        ':is(:current("a)"[x="]"]), x-host)',
        ':is(:current(/*)*/a), x-host)',
        ':is(:current(/*unclosed), x-host)',
        ':is(:current(a(b)), x-host)',
        ':is(:has-slotted(), x-host)',
        ':is(:has-slotted(:has-slotted(.a)), x-host)',
        ':is(:has-slotted(.a, x-host)',
        ':is([data-x="a"/*c*/], x-host)',
        ':is(x-host/*c*/#h, x-host)',
        ':is(x-host/*unclosed, x-host)',
        ':is(x-host\\:foo, x-host)',
      ]
      for (const selector of trickySelectors) {
        assert.ok(Array.isArray(adapter.querySelectorAll(selector, document)))
      }
      assert.throws(
        () => adapter.querySelectorAll(':is(:current(a]), x-host)', document),
        {
          name: 'SyntaxError',
        },
      )
      assert.ok(
        Array.isArray(
          adapter.querySelectorAll(':is(:has-slotted(.a), slot)', shadow),
        ),
      )

      setForceSupported(true)
      try {
        for (const badSelector of [
          ':state(1bad)',
          ':current(a])',
          ':has-slotted ( .a )',
          ':has-slotted()',
        ]) {
          assert.throws(() => adapter.querySelectorAll(badSelector, document), {
            name: 'SyntaxError',
          })
        }
        for (const slottedBad of [
          ':state(foo',
          ':current(a',
          ':has-slotted(.a',
        ]) {
          assert.deepEqual(adapter.querySelectorAll(slottedBad, document), [])
        }
      } finally {
        setForceSupported(false)
      }
    } finally {
      window.close()
    }
  },
)
