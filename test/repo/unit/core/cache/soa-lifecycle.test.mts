import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { JSDOM, type DOMWindow } from 'jsdom'
import DOMSelector from '../../../../../dist/adapter/dom-selector.js'
import {
  getSoaSnapshot,
  resetSoaState,
} from '../../../../../src/core/cache/soa/snapshot.mts'
import { selectSoa } from '../../../../../src/core/select/soa/select.mts'
import type { EngineState } from '../../../../../src/core/state/types.mts'

const windows: DOMWindow[] = []
const ids = (els: Element[] | null | undefined) => els?.map(e => e.id)
const eqIds = (
  engine: EngineState,
  sel: string,
  ctx: Document | Element,
  expected: string[],
) => assert.deepEqual(ids(selectSoa(engine, sel, ctx)), expected, sel)

afterEach(() => {
  for (const window of windows.splice(0)) {
    window.close()
  }
})

function setup(html: string) {
  const { window } = new JSDOM(html)
  windows.push(window)
  return { window, doc: window.document }
}

function makeDirectEngine(doc: Document): EngineState {
  return {
    doc,
    HTML_DOCUMENT: true,
    QUIRKS_MODE: false,
    hasExtensions: false,
    HTML_TABLE: { type: 1 },
    primordials: { MapCtor: Map, WeakMapCtor: WeakMap },
    createWeakMap: () => new WeakMap(),
    Config: {
      CACHE_LIMIT: 4096,
      CACHE_BYTES: 4 * 1024 * 1024,
      IDS_DUPES: true,
      FORGIVING: true,
      LEGACY: false,
      ROUTE_PLANNER: true,
      NODE_LIST: false,
      LOGERRORS: true,
      USR_EVENT: true,
      VERBOSITY: true,
    },
  } as unknown as EngineState
}

test('resetSoaState disconnects observer and clears state on direct call and adapter.clear(true)', () => {
  const { window, doc } = setup(
    '<!doctype html><div id="a"></div><div id="b"></div>',
  )
  const disconnectSpy = vi.spyOn(
    window.MutationObserver.prototype,
    'disconnect',
  )
  const engine = makeDirectEngine(doc)
  selectSoa(engine, 'div', doc)
  assert.ok(getSoaSnapshot(engine, doc))
  assert.equal(engine.soaLastDoc, doc)
  resetSoaState(engine, doc)
  assert.equal(disconnectSpy.mock.calls.length, 1)
  assert.equal(engine.soaLastDoc, null)
  assert.equal(engine.soaLastState, undefined)
  assert.equal(getSoaSnapshot(engine, doc), undefined)

  const adapter = new DOMSelector(window)
  adapter.querySelectorAll('div', doc)
  adapter.querySelectorAll('div', doc)
  adapter.clear(true)
  assert.equal(disconnectSpy.mock.calls.length, 2)
})

test('matchedNodes and matchedDense byte budget caps cached buffers and eviction reclaims bytes', () => {
  const spans = Array.from(
    { length: 2 },
    (_, i) => `<span id="s${i}"></span>`,
  ).join('')
  const paras = Array.from({ length: 5 }, (_, i) => `<p id="p${i}"></p>`).join(
    '',
  )
  const ems = Array.from({ length: 3 }, (_, i) => `<em id="e${i}"></em>`).join(
    '',
  )
  const { doc } = setup(
    `<!doctype html><div id="r">${spans}${paras}${ems}</div>`,
  )
  const engine = makeDirectEngine(doc)
  engine.Config.CACHE_BYTES = 16
  selectSoa(engine, 'div', doc)
  const snap = getSoaSnapshot(engine, doc)!

  eqIds(engine, 'div > span', doc, ['s0', 's1'])
  assert.equal(snap.matchedDenseBytes, 16)
  const spanPlan = snap.lastPlanVal as {
    matchedNodes: Element[] | null
    matchedDense: Int32Array | null
  }
  assert.equal(spanPlan.matchedNodes?.length, 2)
  assert.equal(spanPlan.matchedDense, null)
  eqIds(engine, 'div > p', doc, ['p0', 'p1', 'p2', 'p3', 'p4'])
  assert.equal(snap.matchedDenseBytes, 16)
  const pPlan = snap.lastPlanVal as {
    matchedNodes: Element[] | null
    matchedDense: Int32Array | null
  }
  assert.equal(pPlan.matchedNodes, null)
  assert.equal(pPlan.matchedDense, null)
  eqIds(engine, 'div > em', doc, ['e0', 'e1', 'e2'])
  assert.equal(snap.matchedDenseBytes, 16)
  assert.equal(
    (snap.lastPlanVal as { matchedNodes: Element[] | null }).matchedNodes,
    null,
  )

  // Evicting oldest entry in resolvedPlans subtracts its matchedNodes + matchedDense bytes.
  engine.Config.CACHE_BYTES = 4 * 1024 * 1024
  for (let i = 0; i < 260; i++) {
    selectSoa(engine, `div > span[data-x="${i}"]`, doc)
    selectSoa(engine, `span[data-y="${i}"]`, doc)
  }
  assert.ok(snap.resolvedPlans!.size <= 256)
  assert.equal(snap.matchedDenseBytes, 0)
})
