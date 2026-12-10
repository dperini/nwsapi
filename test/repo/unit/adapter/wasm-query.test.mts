import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { test } from 'vitest'
import {
  createWasmInstalledQuery,
  type WasmQueryModule,
} from '../../../../src/adapter/wasm-query.mts'

test('WASM adapter converts oversized selectors without argument spreading', () => {
  const { window } = new JSDOM('<!doctype html><html><body></body></html>')
  const selector = `body${' '.repeat(120_000)}`
  let compiledText = ''
  let freed = 0
  const wasm = {
    compile_host_selector(units: Uint16Array) {
      // This would itself throw on old spread-based conversions at this size.
      compiledText = String.fromCharCode(...units.subarray(0, 100))
      return {
        free() {
          freed++
        },
      }
    },
    BrowserSnapshot: class {
      set_ids_dupes() {}
      set_route_planner() {}
      set_route_planner_host() {}
      push_node() {
        return true
      }
      set_attribute() {
        return true
      }
      set_form_property() {
        return true
      }
      set_target() {
        return true
      }
      set_custom_element_defined() {
        return true
      }
      set_directionality() {
        return true
      }
      set_has_child() {
        return true
      }
      set_has_offset_dimensions() {
        return true
      }
      set_host_states() {
        return true
      }
      query() {
        return new Uint32Array()
      }
      free() {}
    },
  } satisfies WasmQueryModule

  const query = createWasmInstalledQuery(
    wasm,
    window.document,
    () => 'ltr',
    undefined,
    false,
    () => false,
    () => true,
    () => true,
    () => true,
    () => undefined,
    () => 4,
    () => 1024 * 1024,
    () => false,
    () => false,
    () => false,
    () => undefined,
    () => undefined,
  )

  assert.deepEqual(query('select', selector, window.document), [])
  assert.equal(compiledText, selector.slice(0, 100))
  assert.equal(freed, 1)
  window.close()
})

test('WASM adapter uses push_nodes_flat when available and matches push_node fallback', () => {
  const { window } = new JSDOM(
    '<!doctype html><html><body><div><span>hi</span></div></body></html>',
  )
  type PushedNode = {
    parent: number | undefined
    tag: string | undefined
    namespace: string | undefined
    text: boolean
    document: boolean
    shadowRoot: boolean
  }
  const flatNodes: PushedNode[] = []
  const seqNodes: PushedNode[] = []
  let pushNodeCalledOnFlat = false
  let pushNodesFlatCalls = 0
  const decoder = new TextDecoder()

  const makeModule = (useFlat: boolean): WasmQueryModule => {
    class BaseSnapshot {
      set_ids_dupes() {}
      set_route_planner() {}
      set_route_planner_host() {}
      push_node(
        parent: number | undefined,
        tag: string | undefined,
        namespace: string | undefined,
        text: boolean,
        document: boolean,
        shadowRoot: boolean,
      ) {
        if (useFlat) {
          pushNodeCalledOnFlat = true
        } else {
          seqNodes.push({ parent, tag, namespace, text, document, shadowRoot })
        }
        return true
      }
      set_attribute() {
        return true
      }
      set_form_property() {
        return true
      }
      set_target() {
        return true
      }
      set_custom_element_defined() {
        return true
      }
      set_directionality() {
        return true
      }
      set_has_child() {
        return true
      }
      set_has_offset_dimensions() {
        return true
      }
      set_host_states() {
        return true
      }
      query() {
        return new Uint32Array()
      }
      free() {}
    }
    return {
      compile_host_selector() {
        return { free() {} }
      },
      BrowserSnapshot: useFlat
        ? class extends BaseSnapshot {
            push_nodes_flat(meta: Uint32Array, stringsUtf8: Uint8Array) {
              pushNodesFlatCalls++
              const count = Math.floor(meta.length / 6)
              for (let i = 0; i < count; i++) {
                const base = i * 6
                const rawParent = meta[base]!
                const tagOff = meta[base + 1]!
                const tagLen = meta[base + 2]!
                const nsOff = meta[base + 3]!
                const nsLen = meta[base + 4]!
                const flags = meta[base + 5]!
                flatNodes.push({
                  parent: rawParent === 0xff_ff_ff_ff ? undefined : rawParent,
                  tag:
                    tagLen === 0
                      ? undefined
                      : decoder.decode(
                          stringsUtf8.subarray(tagOff, tagOff + tagLen),
                        ),
                  namespace:
                    nsLen === 0
                      ? undefined
                      : decoder.decode(
                          stringsUtf8.subarray(nsOff, nsOff + nsLen),
                        ),
                  text: (flags & 1) !== 0,
                  document: (flags & 2) !== 0,
                  shadowRoot: (flags & 4) !== 0,
                })
              }
              return count
            }
          }
        : BaseSnapshot,
    }
  }

  const runWith = (mod: WasmQueryModule) =>
    createWasmInstalledQuery(
      mod,
      window.document,
      () => 'ltr',
      undefined,
      false,
      () => false,
      () => true,
      () => true,
      () => true,
      () => undefined,
      () => 4,
      () => 1024 * 1024,
      () => false,
      () => false,
      () => false,
      () => undefined,
      () => undefined,
    )('select', 'span', window.document)

  runWith(makeModule(true))
  runWith(makeModule(false))

  assert.equal(pushNodesFlatCalls, 1)
  assert.equal(pushNodeCalledOnFlat, false)
  assert.ok(flatNodes.length > 0)
  assert.deepEqual(flatNodes, seqNodes)
  window.close()
})

test('WASM adapter caches persistent snapshots across queries, invalidates on DOM mutation, and gates offset reflow reads', () => {
  const { window } = new JSDOM(
    '<!doctype html><html><body><div id="box"><span>hi</span></div></body></html>',
  )
  let offsetReads = 0
  const span = window.document.querySelector('span')!
  Object.defineProperty(span, 'offsetWidth', {
    configurable: true,
    get() {
      offsetReads++
      return 10
    },
  })

  let constructed = 0
  let freed = 0
  let queried = 0
  let offsetDimCalls = 0

  const wasm = {
    compile_host_selector() {
      return { free() {} }
    },
    BrowserSnapshot: class {
      constructor() {
        constructed++
      }
      set_ids_dupes() {}
      set_route_planner() {}
      set_route_planner_host() {}
      push_node() {
        return true
      }
      set_attribute() {
        return true
      }
      set_form_property() {
        return true
      }
      set_target() {
        return true
      }
      set_custom_element_defined() {
        return true
      }
      set_directionality() {
        return true
      }
      set_has_child() {
        return true
      }
      set_has_offset_dimensions() {
        offsetDimCalls++
        return true
      }
      set_host_states() {
        return true
      }
      query() {
        queried++
        return new Uint32Array()
      }
      free() {
        freed++
      }
    },
  } satisfies WasmQueryModule

  const query = createWasmInstalledQuery(
    wasm,
    window.document,
    () => 'ltr',
    undefined,
    true,
    () => false,
    () => true,
    () => true,
    () => true,
    () => undefined,
    () => 16,
    () => 1024 * 1024,
    () => false,
    () => false,
    () => false,
    () => undefined,
    () => undefined,
  )

  // Two standard queries reuse a single persistent BrowserSnapshot with 0 offsetWidth reads.
  assert.deepEqual(query('select', 'span', window.document), [])
  assert.deepEqual(query('select', 'div > span', window.document), [])
  assert.equal(constructed, 1)
  assert.equal(queried, 2)
  assert.equal(freed, 0)
  assert.equal(offsetReads, 0)
  assert.equal(offsetDimCalls, 0)

  // Synchronous DOM mutation invalidates the cached snapshot before microtasks flush.
  const added = window.document.createElement('p')
  window.document.body.appendChild(added)
  assert.deepEqual(query('select', 'p', window.document), [])
  assert.equal(constructed, 2)
  assert.equal(freed, 1)
  assert.equal(offsetReads, 0)

  // jQuery :visible explicitly samples offsetWidth and bypasses the persistent snapshot.
  assert.deepEqual(query('select', 'span:visible', window.document), [])
  assert.ok(offsetReads > 0)
  assert.ok(offsetDimCalls > 0)

  query.clearCache?.()
  assert.equal(freed, constructed)

  // Querying again after clearCache() evicts the stale entry and rebuilds a
  // reusable persistent snapshot (no zombie fallback on every subsequent query).
  const beforeRebuild = constructed
  assert.deepEqual(query('select', 'span', window.document), [])
  assert.deepEqual(query('select', 'div > span', window.document), [])
  assert.equal(constructed, beforeRebuild + 1)

  query.clearCache?.()
  assert.equal(freed, constructed)
  window.close()
})
