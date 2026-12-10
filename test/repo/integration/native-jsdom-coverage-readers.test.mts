import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import type * as Jsdom from 'jsdom'
import { test } from 'vitest'
import type { DOMSelectorAdapter } from '../../../src/adapter/dom-selector.mts'

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom') as typeof Jsdom
const idlUtils = require('jsdom/lib/generated/idl/utils.js') as {
  implForWrapper(node: Node): object
  wrapperForImpl(node: unknown): Node
}

type HostWindow = Window & typeof globalThis

test('jsdom tree readers, attribute readers, and direct fallback branches work across fresh documents', () => {
  const DOMSelector =
    require('../../../dist/adapter/dom-selector.js') as DOMSelectorAdapter

  const treeDom = new JSDOM('<!doctype html><main><i></i>text<b></b></main>')
  try {
    const doc = treeDom.window.document
    const host = treeDom.window as unknown as HostWindow
    const b = doc.querySelector('b')!
    const i = doc.querySelector('i')!
    let allowUnwrap = true
    const impls = new WeakMap<Node, object>()
    const rev = new WeakMap<object, Node>()
    const getImpl = (node: Node): object => {
      let impl = impls.get(node)
      if (!impl) {
        impl = { node }
        impls.set(node, impl)
        rev.set(impl, node)
      }
      return impl
    }
    const readNode = (impl: Node): Node =>
      (impl as unknown as { node: Node }).node
    const treeAdapter = new DOMSelector(host, doc, {
      idlUtils: {
        implForWrapper: (node: Node) =>
          allowUnwrap || node.nodeType !== 1 ? getImpl(node) : undefined,
        wrapperForImpl: (impl: unknown) => rev.get(impl as object)!,
      },
      domSymbolTree: {
        parent: (impl: Node) => {
          const parent = readNode(impl).parentNode
          return parent ? (getImpl(parent) as Node) : null
        },
        nextSibling: (impl: Node) => {
          const next = readNode(impl).nextSibling
          return next ? (getImpl(next) as Node) : null
        },
        previousSibling: (impl: Node) => {
          const prev = readNode(impl).previousSibling
          return prev ? (getImpl(prev) as Node) : null
        },
      },
    })
    assert.deepEqual(treeAdapter.querySelectorAll('main > i + b', doc), [b])
    assert.deepEqual(treeAdapter.querySelectorAll('i:has(+ b)', doc), [i])
    assert.deepEqual(treeAdapter.querySelectorAll('b:has(+ span)', doc), [])
    allowUnwrap = false
    assert.deepEqual(treeAdapter.querySelectorAll('main > i + b', doc), [b])
    assert.deepEqual(treeAdapter.querySelectorAll('i:has(+ b)', doc), [i])
    allowUnwrap = true
  } finally {
    treeDom.window.close()
  }

  const treeCatchDom = new JSDOM(
    '<!doctype html><main><i></i>text<b></b></main>',
  )
  try {
    const doc = treeCatchDom.window.document
    const host = treeCatchDom.window as unknown as HostWindow
    const b = doc.querySelector('b')!
    const i = doc.querySelector('i')!
    let throwTreeSibling = false
    const impls = new WeakMap<Node, object>()
    const rev = new WeakMap<object, Node>()
    const getImpl = (node: Node): object => {
      let impl = impls.get(node)
      if (!impl) {
        impl = { node }
        impls.set(node, impl)
        rev.set(impl, node)
      }
      return impl
    }
    const readNode = (impl: Node): Node =>
      (impl as unknown as { node: Node }).node
    const treeCatchAdapter = new DOMSelector(host, doc, {
      idlUtils: {
        implForWrapper: (node: Node) => getImpl(node),
        wrapperForImpl: (impl: unknown) => rev.get(impl as object)!,
      },
      domSymbolTree: {
        parent: (impl: Node) => {
          const parent = readNode(impl).parentNode
          return parent ? (getImpl(parent) as Node) : null
        },
        nextSibling: (impl: Node) => {
          if (throwTreeSibling) {
            throw new Error('sibling boom')
          }
          const next = readNode(impl).nextSibling
          return next ? (getImpl(next) as Node) : null
        },
        previousSibling: (impl: Node) => {
          if (throwTreeSibling) {
            throw new Error('sibling boom')
          }
          const prev = readNode(impl).previousSibling
          return prev ? (getImpl(prev) as Node) : null
        },
      },
    })
    assert.deepEqual(treeCatchAdapter.querySelectorAll('main > i + b', doc), [
      b,
    ])
    throwTreeSibling = true
    assert.deepEqual(treeCatchAdapter.querySelectorAll('main > i + b', doc), [
      b,
    ])
    assert.deepEqual(treeCatchAdapter.querySelectorAll('i:has(+ b)', doc), [i])
  } finally {
    treeCatchDom.window.close()
  }

  const probeDom = new JSDOM('<!doctype html><main><i></i><b></b></main>')
  try {
    const doc = probeDom.window.document
    const host = probeDom.window as unknown as HostWindow
    const failProbeAdapter = new DOMSelector(host, doc, {
      idlUtils: {
        implForWrapper: (node: Node) => idlUtils.implForWrapper(node),
        wrapperForImpl: (impl: unknown) => idlUtils.wrapperForImpl(impl),
      },
      domSymbolTree: {
        parent: () => {
          throw new Error('probe fail')
        },
        nextSibling: () => {
          throw new Error('probe fail')
        },
        previousSibling: () => {
          throw new Error('probe fail')
        },
      },
    })
    assert.deepEqual(failProbeAdapter.querySelectorAll('main > i + b', doc), [
      doc.querySelector('b')!,
    ])

    const probeCatchDom = new JSDOM('<!doctype html><main><p></p></main>')
    try {
      const pDoc = probeCatchDom.window.document
      const pHost = probeCatchDom.window as unknown as HostWindow
      let seenB = 0
      const origCreate = pDoc.createElement.bind(pDoc)
      pDoc.createElement = ((tag: string) => {
        if (tag === 'b' && ++seenB >= 1) {
          throw new Error('createElement boom')
        }
        return origCreate(tag)
      }) as typeof pDoc.createElement
      const catchAdapter = new DOMSelector(pHost, pDoc, {
        idlUtils: {
          implForWrapper: (node: Node) => idlUtils.implForWrapper(node),
          wrapperForImpl: (impl: unknown) => idlUtils.wrapperForImpl(impl),
        },
        domSymbolTree: {
          parent: () => null,
          nextSibling: () => null,
          previousSibling: () => null,
        },
      })
      assert.equal(catchAdapter.querySelector('p', pDoc)?.localName, 'p')
    } finally {
      probeCatchDom.window.close()
    }
  } finally {
    probeDom.window.close()
  }

  const attrDom = new JSDOM(
    '<!doctype html><main><i data-hit="a"></i>text<b></b></main>' +
      '<fieldset disabled><legend><input id=l1></legend><legend><input id=l2></legend></fieldset>',
  )
  try {
    const doc = attrDom.window.document
    const host = attrDom.window as unknown as HostWindow
    const i = doc.querySelector('i')!
    const b = doc.querySelector('b')!
    const badObj = {}
    let throwOnEl = false
    let hideProps = false
    const attrImpls = new WeakMap<Node, object>()
    const attrRev = new WeakMap<object, Node>()
    const wrapImpl = (node: Node): object => {
      let impl = attrImpls.get(node)
      if (!impl) {
        impl = {
          get parentNode() {
            return hideProps
              ? undefined
              : node.parentNode
                ? wrapImpl(node.parentNode)
                : null
          },
          get nextSibling() {
            return hideProps
              ? undefined
              : node.nextSibling
                ? wrapImpl(node.nextSibling)
                : null
          },
          get previousSibling() {
            return hideProps
              ? undefined
              : node.previousSibling
                ? wrapImpl(node.previousSibling)
                : null
          },
        }
        if (node.nodeType === 1) {
          Object.assign(impl, {
            getAttribute: (name: string) =>
              (node as Element).getAttribute(name),
            hasAttribute: (name: string) =>
              (node as Element).hasAttribute(name),
          })
        }
        attrImpls.set(node, impl)
        attrRev.set(impl, node)
      }
      return impl
    }
    const directAdapter = new DOMSelector(host, doc, {
      idlUtils: {
        implForWrapper(node: Node) {
          if (node === badObj || (throwOnEl && node.nodeType === 1)) {
            throw new Error('unwrap boom')
          }
          return wrapImpl(node)
        },
        wrapperForImpl(impl: unknown) {
          const wrapped = attrRev.get(impl as object)
          if (!wrapped) {
            throw new Error('bad impl')
          }
          return wrapped
        },
      },
    })
    assert.deepEqual(directAdapter.querySelectorAll('[data-hit="a"]', doc), [i])
    assert.deepEqual(directAdapter.querySelectorAll('[data-hit]', doc), [i])
    assert.deepEqual(directAdapter.querySelectorAll('main > i + b', doc), [b])
    assert.deepEqual(directAdapter.querySelectorAll('i:has(+ b)', doc), [i])
    assert.deepEqual(directAdapter.querySelectorAll('b:has(+ span)', doc), [])
    assert.deepEqual(
      directAdapter.querySelectorAll('fieldset :disabled', doc),
      [doc.getElementById('l2')!],
    )
    assert.equal(directAdapter.closest('main', b), doc.querySelector('main'))
    assert.equal(directAdapter.closest('main', doc.createElement('div')), null)
    assert.equal(directAdapter.closest('none', doc.documentElement), null)

    throwOnEl = true
    assert.deepEqual(directAdapter.querySelectorAll('[data-hit="a"]', doc), [i])
    assert.deepEqual(directAdapter.querySelectorAll('[data-hit]', doc), [i])
    assert.deepEqual(directAdapter.querySelectorAll('main > i + b', doc), [b])
    assert.deepEqual(directAdapter.querySelectorAll('i:has(+ b)', doc), [i])
    assert.deepEqual(directAdapter.querySelectorAll('b:has(+ span)', doc), [])
    assert.deepEqual(
      directAdapter.querySelectorAll('fieldset :disabled', doc),
      [doc.getElementById('l2')!],
    )
    assert.equal(
      directAdapter.engine.closest('main', b),
      doc.querySelector('main'),
    )
    assert.equal(
      directAdapter.engine.closest('main', b),
      doc.querySelector('main'),
    )
    assert.throws(() => directAdapter.querySelectorAll('p', badObj), TypeError)
    throwOnEl = false
    hideProps = true
    assert.equal(
      directAdapter.engine.closest('main', b),
      doc.querySelector('main'),
    )
  } finally {
    attrDom.window.close()
  }

  for (const kind of [
    'throw-unwrap',
    'throw-attr',
    'undefined-unwrap',
    'undefined-prop',
    'probe-direct-throw',
    'probe-sibling-mismatch',
  ] as const) {
    const edgeDom = new JSDOM('<!doctype html><main><i></i><b></b></main>')
    try {
      const doc = edgeDom.window.document
      const host = edgeDom.window as unknown as HostWindow
      let returnUndefined = false
      const altNode = doc.createElement('span')
      const edgeAdapter = new DOMSelector(host, doc, {
        idlUtils: {
          implForWrapper(node: Node) {
            if (kind === 'throw-unwrap' && node.nodeType === 1) {
              throw new Error('probe fail')
            }
            if (
              kind === 'undefined-unwrap' &&
              returnUndefined &&
              node.nodeType === 1
            ) {
              return undefined
            }
            const impl = idlUtils.implForWrapper(node)
            if (
              (kind === 'throw-attr' || kind === 'undefined-prop') &&
              node.nodeType === 1
            ) {
              return new Proxy(impl, {
                get(target, key) {
                  if (
                    kind === 'throw-attr' &&
                    (key === 'getAttribute' || key === 'hasAttribute')
                  ) {
                    return () => {
                      throw new Error('attr boom')
                    }
                  }
                  if (key === 'parentNode' || key === 'nextSibling') {
                    return returnUndefined
                      ? undefined
                      : Reflect.get(target, key, target)
                  }
                  return Reflect.get(target, key, target)
                },
              })
            }
            if (kind === 'probe-direct-throw' && node.nodeType === 1) {
              return new Proxy(impl, {
                get() {
                  throw new Error('direct probe boom')
                },
              })
            }
            return impl
          },
          wrapperForImpl: (impl: unknown) => {
            if (kind === 'probe-sibling-mismatch') {
              const wrapped = idlUtils.wrapperForImpl(impl)
              return (wrapped as Element).tagName === 'B' ? altNode : wrapped
            }
            return idlUtils.wrapperForImpl(impl)
          },
        },
      })
      assert.ok(edgeAdapter.querySelector('b', doc))
      returnUndefined = true
      assert.equal(
        edgeAdapter.engine.closest('main', doc.querySelector('b')!),
        doc.querySelector('main'),
      )
      assert.equal(
        edgeAdapter.engine.closest('main', doc.querySelector('b')!),
        doc.querySelector('main'),
      )
      assert.ok(edgeAdapter.querySelector('i + b', doc))
      assert.ok(edgeAdapter.querySelector('i + b', doc))
    } finally {
      edgeDom.window.close()
    }
    const missingChildDom = new JSDOM('<!doctype html><main><p></p></main>')
    try {
      const mDoc = missingChildDom.window.document
      const mHost = missingChildDom.window as unknown as HostWindow
      const missingAdapter = new DOMSelector(mHost, mDoc, {
        idlUtils: {
          implForWrapper: (node: Node) =>
            node.nodeType === 9 || (node as Element).tagName === 'I'
              ? idlUtils.implForWrapper(node)
              : undefined,
          wrapperForImpl: (impl: unknown) => idlUtils.wrapperForImpl(impl),
        },
        domSymbolTree: {
          parent: () => null,
          nextSibling: () => null,
          previousSibling: () => null,
        },
      })
      assert.equal(missingAdapter.querySelector('p', mDoc)?.localName, 'p')
    } finally {
      missingChildDom.window.close()
    }

    const hideDom = new JSDOM('<!doctype html><main><i></i><b></b></main>')
    try {
      const hDoc = hideDom.window.document
      const hHost = hideDom.window as unknown as HostWindow
      let hideParentProp = false
      const hImpls = new WeakMap<Node, object>()
      const hRev = new WeakMap<object, Node>()
      const getHImpl = (node: Node): object => {
        let impl = hImpls.get(node)
        if (!impl) {
          impl = {
            get parentNode() {
              return hideParentProp
                ? undefined
                : node.parentNode
                  ? getHImpl(node.parentNode)
                  : null
            },
          }
          hImpls.set(node, impl)
          hRev.set(impl, node)
        }
        return impl
      }
      const hideAdapter = new DOMSelector(hHost, hDoc, {
        idlUtils: {
          implForWrapper: (node: Node) => getHImpl(node),
          wrapperForImpl: (impl: unknown) => hRev.get(impl as object)!,
        },
      })
      const hB = hDoc.querySelector('b')!
      assert.equal(hideAdapter.closest('main', hB), hDoc.querySelector('main'))
      hideParentProp = true
      assert.equal(hideAdapter.closest('main', hB), hDoc.querySelector('main'))
    } finally {
      hideDom.window.close()
    }
  }
})
