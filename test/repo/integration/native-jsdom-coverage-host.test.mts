import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import type * as Jsdom from 'jsdom'
import { test } from 'vitest'
import type { DOMSelectorAdapter } from '../../../src/adapter/dom-selector.mts'
import type { NativeQueryBinding } from '../../../src/adapter/native-query.mts'
import { queryNativeHost } from '../../../src/adapter/native-query.mts'
import type { NativeLegacyContext } from '../../../src/adapter/native/types.mts'
import { requireNativeAddon } from '../common/native-env.mts'

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom') as typeof Jsdom
const addon = requireNativeAddon()

type HostWindow = Window & typeof globalThis

test.skipIf(!addon)(
  'native host snapshot covers XML names, shadow roots, form-associated custom elements, and invalid contexts',
  () => {
    const DOMSelector =
      require('../../../dist/adapter/dom-selector.js') as DOMSelectorAdapter
    const binding = require(addon!) as NativeQueryBinding

    const { window } = new JSDOM(
      '<!doctype html><main><div id=host></div><div id=badAttr></div></main>',
    )
    try {
      const document = window.document
      const host = window as unknown as HostWindow
      const adapter = new DOMSelector(host, document, { nativeQuery: binding })

      const svgNs = 'http://www.w3.org/2000/svg'
      const xmlEl = document.createElementNS(svgNs, 'ns:élément\u00b7_1')
      document.querySelector('main')!.append(xmlEl)
      assert.equal(adapter.querySelectorAll('élément\\·_1', document).length, 1)

      const badAttr = document.getElementById('badAttr')!
      badAttr.setAttributeNS('urn:example', 'id', 'ns-id')
      assert.equal(adapter.querySelector('#badAttr', document), badAttr)
      badAttr.removeAttributeNS('urn:example', 'id')

      const ceCtor = class extends window.HTMLElement {
        static formAssociated = true
      }
      window.customElements.define('x-form-el', ceCtor)
      const shadowHost = document.getElementById('host')!
      const shadow = shadowHost.attachShadow({ mode: 'open' })
      const formEl = document.createElement('x-form-el')
      shadow.append(formEl)
      assert.deepEqual(adapter.querySelectorAll('form:valid', document), [])
      assert.deepEqual(adapter.querySelectorAll('x-form-el:valid', shadow), [])

      const formElShadow = formEl.attachShadow({ mode: 'open' })
      const nestedHost = document.createElement('div')
      formElShadow.append(nestedHost)
      const nestedShadow = nestedHost.attachShadow({ mode: 'open' })
      assert.deepEqual(adapter.querySelectorAll('div:valid', nestedShadow), [])

      const plainHost = document.createElement('div')
      document.querySelector('main')!.append(plainHost)
      const plainShadow = plainHost.attachShadow({ mode: 'open' })
      plainShadow.innerHTML = '<input id=ok>'
      assert.equal(
        adapter.querySelectorAll('input:valid', plainShadow).length,
        1,
      )

      const detachedHost = document.createElement('div')
      const detachedShadow = detachedHost.attachShadow({ mode: 'open' })
      detachedShadow.innerHTML = '<p class=det></p>'
      assert.equal(adapter.querySelectorAll('.det', detachedShadow).length, 1)

      const textNode = document.createTextNode('txt')
      const commentNode = document.createComment('cmt')
      for (const bad of [textNode, commentNode]) {
        assert.throws(() => adapter.querySelector('div', bad), TypeError)
        assert.throws(() => adapter.querySelectorAll('div', bad), TypeError)
        assert.throws(() => adapter.matches('div', bad), TypeError)
        assert.throws(() => adapter.closest('div', bad), TypeError)
        assert.equal(adapter.matches('div', bad, { noexcept: true }), false)
        assert.equal(
          adapter.engine.nativeTraversal?.('up', 'div', bad),
          undefined,
        )
      }

      const bareBinding: NativeQueryBinding = {
        supportsHostSelector: binding.supportsHostSelector.bind(binding),
        queryHost: binding.queryHost.bind(binding),
      }
      assert.equal(
        queryNativeHost(bareBinding, document, 'select', ':dir(rtl)', document),
        undefined,
      )
      assert.equal(
        queryNativeHost(
          bareBinding,
          document,
          'select',
          'div',
          textNode as unknown as Element,
        ),
        undefined,
      )
      const disconnectedNode = {
        nodeType: 1,
        ownerDocument: document,
        getRootNode: (): Node => textNode,
      } as unknown as Element
      assert.equal(
        queryNativeHost(
          bareBinding,
          document,
          'select',
          'div',
          disconnectedNode,
        ),
        undefined,
      )
    } finally {
      window.close()
    }
  },
)

test.skipIf(!addon)(
  'native host handles XML shadow roots, legacy snapshots, bad tags, cycles, and planner errors',
  () => {
    const DOMSelector =
      require('../../../dist/adapter/dom-selector.js') as DOMSelectorAdapter
    const binding = require(addon!) as NativeQueryBinding
    const xmlDom = new JSDOM('<root/>', { contentType: 'application/xml' })
    try {
      const xmlDoc = xmlDom.window.document
      const host = xmlDom.window as unknown as HostWindow
      const adapter = new DOMSelector(host, xmlDoc, { nativeQuery: binding })
      const xhtmlHost = xmlDoc.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'div',
      )
      xmlDoc.documentElement.append(xhtmlHost)
      const shadow = xhtmlHost.attachShadow({ mode: 'open' })
      const inner = xmlDoc.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'span',
      )
      shadow.append(inner)
      assert.deepEqual(adapter.querySelectorAll('span', shadow), [inner])

      const detached = xmlDoc.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'div',
      )
      const detShadow = detached.attachShadow({ mode: 'open' })
      const detSpan = xmlDoc.createElementNS(
        'http://www.w3.org/1999/xhtml',
        'span',
      )
      detShadow.append(detSpan)
      assert.deepEqual(adapter.querySelectorAll('span', detShadow), [detSpan])

      const badXml = xmlDoc.createElementNS('urn:x', 'a')
      Object.defineProperty(badXml, 'localName', { value: '1bad' })
      xhtmlHost.append(badXml)
      assert.equal(adapter.querySelectorAll('span', shadow).length, 1)

      Object.defineProperty(xhtmlHost, 'localName', { value: '1bad' })
      Object.defineProperty(detached, 'localName', { value: '1bad' })
      assert.deepEqual(adapter.querySelectorAll('span', shadow), [inner])
      assert.deepEqual(adapter.querySelectorAll('span', detShadow), [detSpan])
    } finally {
      xmlDom.window.close()
    }

    const { window } = new JSDOM('<!doctype html><main><p id=p></p></main>')
    try {
      const document = window.document
      const host = window as unknown as HostWindow
      const p = document.getElementById('p')!
      let allowTag = true
      let nullAttr = false
      DOMSelector.configure(host, { LEGACY: true })
      const adapter = new DOMSelector(host, document, {
        nativeQuery: {
          ...binding,
          queryHost: (...args) => binding.queryHost(...args),
        },
      })
      const engine = adapter.engine
      const readers: NativeLegacyContext['readers'] = {
        tagOf: el => (allowTag ? el.localName : '1bad'),
        attrOf: (el, name) => (nullAttr ? null : el.getAttribute(name)),
        attrNamesOf: el => el.getAttributeNames(),
        upOf: el => el.parentElement,
      }
      const legacyBinding: NativeQueryBinding = {
        ...binding,
        legacyReaders: readers,
        legacyHtmlDocument: true,
      }
      const makeFakeElement = (parentNode: Node | null): Element =>
        ({
          nodeType: 1,
          ownerDocument: document,
          localName: 'p',
          parentElement: null,
          parentNode,
          attributes: p.attributes,
          getAttributeNames: () => [],
          getAttribute: () => null,
          childNodes: p.childNodes,
          firstChild: null,
        }) as unknown as Element
      const noRoot = makeFakeElement(null)
      assert.deepEqual(
        queryNativeHost(legacyBinding, document, 'match', 'p', p),
        [p],
      )
      assert.deepEqual(
        queryNativeHost(legacyBinding, document, 'select', 'p', noRoot),
        [],
      )
      const docParent = makeFakeElement(document)
      assert.equal(
        queryNativeHost(legacyBinding, document, 'select', 'p', docParent),
        undefined,
      )
      allowTag = false
      assert.equal(
        queryNativeHost(legacyBinding, document, 'select', 'p', document),
        undefined,
      )
      allowTag = true
      nullAttr = true
      p.setAttribute('data-k', 'v')
      assert.equal(
        queryNativeHost(
          legacyBinding,
          document,
          'select',
          'p[data-k]',
          document,
        ),
        undefined,
      )
      nullAttr = false

      const badMapAdapter = new DOMSelector(host, document, {
        nativeQuery: {
          supportsHostSelector: binding.supportsHostSelector.bind(binding),
          queryHost: () => new Uint32Array([999_999]),
        },
      })
      assert.deepEqual(badMapAdapter.querySelectorAll('p', document), [p])

      const cycA = document.createElement('div')
      const cycB = document.createElement('div')
      const fakeShadow = cycB.attachShadow({ mode: 'open' })
      let cycStep = 0
      Object.defineProperty(cycB, 'parentElement', {
        get: () => (cycStep++ < 4 ? cycA : null),
      })
      Object.defineProperty(cycA, 'parentElement', {
        get: () => (cycStep < 4 ? cycB : null),
      })
      assert.deepEqual(adapter.querySelectorAll('div', fakeShadow), [])

      engine.registerBulkHasPlanner?.(() => {
        throw new Error('planner boom')
      })
      engine.configure({ ROUTE_PLANNER: true })
      document.body.innerHTML =
        '<div class="a"><span class="b" data-ok="1"></span></div>'.repeat(64)
      assert.equal(
        adapter.querySelectorAll('.a:has(.b[data-ok="1"])', document).length,
        64,
      )
    } finally {
      window.close()
    }
  },
)
