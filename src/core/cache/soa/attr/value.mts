import type { EngineState } from '../../../state/types.mts'
import { bitsetWordCount } from '../bitset/bitset.mts'
import { collectLivePreorder } from '../euler/euler.mts'
import type { SoaSnapshot } from '../types.mts'
import { allocInt32WithHeadroom, getAttrIndex } from './attr.mts'
import type { AttrIndex } from './attr.mts'

/**
 * Lazily populates and returns `idx.valuesByDense` for attribute `name` on
 * `snap`.
 */
export function getAttrValues(
  engine: EngineState,
  snap: SoaSnapshot,
  name: string,
  idx: AttrIndex,
): Array<string | null> {
  let valuesByDense = idx.valuesByDense
  if (valuesByDense !== null) {
    return valuesByDense
  }
  const { nodes } = snap
  const len = nodes.length
  valuesByDense = []
  for (let d = 0; d < len; d++) {
    valuesByDense[d] = null
  }
  const attrOf = engine.attrOf
  const { dense } = idx
  for (let i = 0, dLen = dense.length; i < dLen; i++) {
    const d = dense[i]!
    const el = nodes[d]!
    valuesByDense[d] = attrOf ? attrOf(el, name) : el.getAttribute(name)
  }
  idx.valuesByDense = valuesByDense
  return valuesByDense
}

function scanAttrValuesDense(
  nodes: Element[],
  name: string,
  denseArr: number[],
  presenceBits: Uint32Array,
  valuesByDense: Array<string | null>,
): void {
  for (let d = 0, len = nodes.length; d < len; d++) {
    const el = nodes[d]!
    const val =
      el.hasAttributes && !el.hasAttributes() ? null : el.getAttribute(name)
    valuesByDense[d] = val
    if (val !== null) {
      denseArr[denseArr.length] = d
      presenceBits[d >>> 5] = (presenceBits[d >>> 5]! | (1 << (d & 31))) >>> 0
    }
  }
}

function scanAttrValuesEuler(
  snap: SoaSnapshot,
  name: string,
  denseArr: number[],
  presenceBits: Uint32Array,
  valuesByDense: Array<string | null>,
): void {
  const { nodes } = snap
  for (let d = 0, len = nodes.length; d < len; d++) {
    valuesByDense[d] = null
  }
  const order = collectLivePreorder(snap, 0, false)
  for (let i = 0, oLen = order.length; i < oLen; i++) {
    const d = order[i]!
    const el = nodes[d]!
    const val =
      el.hasAttributes && !el.hasAttributes() ? null : el.getAttribute(name)
    if (val !== null) {
      valuesByDense[d] = val
      denseArr[denseArr.length] = d
      presenceBits[d >>> 5] = (presenceBits[d >>> 5]! | (1 << (d & 31))) >>> 0
    }
  }
}

/**
 * Single-pass builder that populates both presence and `valuesByDense` for
 * attribute `name` on `snap` without doing `hasAttribute` + `getAttribute` in
 * two separate passes.
 */
export function getAttrIndexWithValues(
  engine: EngineState,
  snap: SoaSnapshot,
  name: string,
): { attrIdx: AttrIndex; valuesByDense: Array<string | null> } {
  let map = snap.attrIndex
  const existing = map ? map.get(name) : undefined
  if (existing !== undefined) {
    return {
      attrIdx: existing,
      valuesByDense: getAttrValues(engine, snap, name, existing),
    }
  }
  if (
    engine.hostReaders &&
    (engine.hostReaders.hasAttrOf || engine.hostReaders.attrOf)
  ) {
    const attrIdx = getAttrIndex(engine, snap, name)
    return {
      attrIdx,
      valuesByDense: getAttrValues(engine, snap, name, attrIdx),
    }
  }
  const len = snap.nodes.length
  const denseArr: number[] = []
  const presenceBits = new Uint32Array(
    bitsetWordCount(Math.max(len, snap.capacity)),
  )
  const valuesByDense: Array<string | null> = []
  if (snap.isDenseOrdered) {
    scanAttrValuesDense(snap.nodes, name, denseArr, presenceBits, valuesByDense)
  } else {
    scanAttrValuesEuler(snap, name, denseArr, presenceBits, valuesByDense)
  }
  const created: AttrIndex = {
    dense: allocInt32WithHeadroom(denseArr),
    presenceBits,
    valuesByDense,
    byExact: null,
    byExactBitset: null,
  }
  if (!map) {
    map = new snap.MapCtor<string, AttrIndex>()
    snap.attrIndex = map
  }
  map.set(name, created)
  return { attrIdx: created, valuesByDense }
}

/**
 * Returns the dense-index bucket for exact `[name="value"]` matches.
 */
export function getAttrExactBucket(
  engine: EngineState,
  snap: SoaSnapshot,
  name: string,
  value: string,
): Int32Array | undefined {
  const { attrIdx: idx, valuesByDense } = getAttrIndexWithValues(
    engine,
    snap,
    name,
  )
  let byExact = idx.byExact
  if (byExact === null) {
    const lists = new snap.MapCtor<string, number[]>()
    const { dense } = idx
    for (let i = 0, len = dense.length; i < len; i++) {
      const d = dense[i]!
      const v = valuesByDense[d]
      if (v === null || v === undefined) {
        continue
      }
      let list = lists.get(v)
      if (!list) {
        list = []
        lists.set(v, list)
      }
      list[list.length] = d
    }
    byExact = new snap.MapCtor<string, Int32Array>()
    lists.forEach((arr, key) => {
      byExact!.set(key, allocInt32WithHeadroom(arr))
    })
    idx.byExact = byExact
  }
  return byExact.get(value)
}

/**
 * Returns (lazily building) the dense bitset-of-32 for exact `[name="value"]`.
 */
export function getAttrExactBitset(
  engine: EngineState,
  snap: SoaSnapshot,
  name: string,
  value: string,
): Uint32Array | undefined {
  const bucket = getAttrExactBucket(engine, snap, name, value)
  if (!bucket || bucket.length === 0) {
    return undefined
  }
  const idx = snap.attrIndex!.get(name)!
  let map = idx.byExactBitset
  if (map === null) {
    map = new snap.MapCtor<string, Uint32Array>()
    idx.byExactBitset = map
  }
  let bits = map.get(value)
  if (bits === undefined) {
    bits = new Uint32Array(bitsetWordCount(snap.capacity))
    for (let i = 0, len = bucket.length; i < len; i++) {
      const d = bucket[i]!
      bits[d >>> 5] = (bits[d >>> 5]! | (1 << (d & 31))) >>> 0
    }
    map.set(value, bits)
  }
  return bits
}
