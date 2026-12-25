import type { EngineState } from '../../../state/types.mts'
import { bitsetWordCount } from '../bitset/bitset.mts'
import type { AttrIndex } from './attr.mts'
import { collectLivePreorder } from '../euler/euler.mts'
import { getNodeDense } from '../snapshot.mts'
import type { SoaSnapshot } from '../snapshot.mts'

let inAttrBulkQsa = false

function allocInt32WithHeadroom(arr: number[]): Int32Array {
  const len = arr.length
  if (len === 0) {
    return new Int32Array(0)
  }
  const cap = len + Math.max(8, len >>> 2)
  const view = new Int32Array(new ArrayBuffer(cap * 4), 0, len)
  for (let i = 0; i < len; i++) {
    view[i] = arr[i]!
  }
  return view
}

function recordAttrMatches(
  el: Element,
  d: number,
  missingNames: string[],
  denseArrs: number[][],
  presences: Uint32Array[],
  hasAttrOf: EngineState['hasAttrOf'] | null | undefined,
): void {
  const word = d >>> 5
  const bit = 1 << (d & 31)
  for (let m = 0, mLen = missingNames.length; m < mLen; m++) {
    const name = missingNames[m]!
    if (hasAttrOf ? hasAttrOf(el, name) : el.hasAttribute(name)) {
      denseArrs[m]![denseArrs[m]!.length] = d
      presences[m]![word] = (presences[m]![word]! | bit) >>> 0
    }
  }
}

function collectViaQuerySelectorAll(
  snap: SoaSnapshot,
  root: {
    nodeType?: number
    querySelectorAll: (sel: string) => ArrayLike<Element>
  },
  missingNames: string[],
  denseArrs: number[][],
  presences: Uint32Array[],
): void {
  let sel = ''
  for (let m = 0, mLen = missingNames.length; m < mLen; m++) {
    sel += (m > 0 ? ',[' : '[') + missingNames[m]! + ']'
  }
  if (root.nodeType === 1) {
    const rootEl = root as unknown as Element
    const d = getNodeDense(snap, rootEl)
    if (d !== undefined) {
      recordAttrMatches(rootEl, d, missingNames, denseArrs, presences, null)
    }
  }
  const matched = root.querySelectorAll(sel)
  for (let i = 0, qLen = matched.length; i < qLen; i++) {
    const el = matched[i]!
    const d = getNodeDense(snap, el)
    if (d !== undefined) {
      recordAttrMatches(el, d, missingNames, denseArrs, presences, null)
    }
  }
}

function collectDenseOrdered(
  nodes: SoaSnapshot['nodes'],
  missingNames: string[],
  denseArrs: number[][],
  presences: Uint32Array[],
  hasAttrOf: EngineState['hasAttrOf'] | null | undefined,
): void {
  for (let d = 0, len = nodes.length; d < len; d++) {
    recordAttrMatches(
      nodes[d]!,
      d,
      missingNames,
      denseArrs,
      presences,
      hasAttrOf,
    )
  }
}

function collectPreorder(
  snap: SoaSnapshot,
  missingNames: string[],
  denseArrs: number[][],
  presences: Uint32Array[],
  hasAttrOf: EngineState['hasAttrOf'] | null | undefined,
): void {
  const { nodes } = snap
  const order = collectLivePreorder(snap, 0, false)
  for (let i = 0, oLen = order.length; i < oLen; i++) {
    const d = order[i]!
    recordAttrMatches(
      nodes[d]!,
      d,
      missingNames,
      denseArrs,
      presences,
      hasAttrOf,
    )
  }
}

/**
 * Bulk-builds and caches `AttrIndex` entries for multiple attribute names in a
 * single pass (using native `querySelectorAll` when available to skip elements
 * that lack all requested attributes).
 */
export function getAttrIndices(
  engine: EngineState,
  snap: SoaSnapshot,
  names: readonly string[],
): AttrIndex[] {
  const count = names.length
  const out: AttrIndex[] = []
  let map = snap.attrIndex
  const missingIdx: number[] = []
  for (let k = 0; k < count; k++) {
    const existing = map ? map.get(names[k]!) : undefined
    if (existing !== undefined) {
      out[k] = existing
    } else {
      out[k] = undefined as unknown as AttrIndex
      missingIdx[missingIdx.length] = k
    }
  }
  const mLen = missingIdx.length
  if (mLen === 0) {
    return out
  }
  const { nodes } = snap
  const cap = Math.max(nodes.length, snap.capacity)
  const words = bitsetWordCount(cap)
  const denseArrs: number[][] = []
  const presences: Uint32Array[] = []
  const missingNames: string[] = []
  for (let m = 0; m < mLen; m++) {
    denseArrs[m] = []
    presences[m] = new Uint32Array(words)
    missingNames[m] = names[missingIdx[m]!]!
  }
  const hasAttrOf = engine.hasAttrOf
  const root = snap.root
  if (
    !inAttrBulkQsa &&
    !hasAttrOf &&
    !engine._querySelectorAllDoc &&
    root &&
    typeof root.querySelectorAll === 'function' &&
    snap.isDenseOrdered
  ) {
    inAttrBulkQsa = true
    try {
      collectViaQuerySelectorAll(snap, root, missingNames, denseArrs, presences)
    } finally {
      inAttrBulkQsa = false
    }
  } else if (snap.isDenseOrdered) {
    collectDenseOrdered(nodes, missingNames, denseArrs, presences, hasAttrOf)
  } else {
    collectPreorder(snap, missingNames, denseArrs, presences, hasAttrOf)
  }
  if (!map) {
    map = new snap.MapCtor<string, AttrIndex>()
    snap.attrIndex = map
  }
  for (let m = 0; m < mLen; m++) {
    const created: AttrIndex = {
      dense: allocInt32WithHeadroom(denseArrs[m]!),
      presenceBits: presences[m]!,
      valuesByDense: null,
      byExact: null,
      byExactBitset: null,
    }
    map.set(missingNames[m]!, created)
    out[missingIdx[m]!] = created
  }
  return out
}
