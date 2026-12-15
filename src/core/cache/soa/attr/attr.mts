import type { EngineState } from '../../../state/types.mts'
import { bitsetWordCount, setBitsetBit } from '../bitset/bitset.mts'
import { patchSortedInt32InPlace } from '../bucket-ops.mts'
import { collectLivePreorder, patchBucketByEnterKey } from '../euler/euler.mts'
import { asciiLower } from '../snapshot.mts'
import type { SoaSnapshot } from '../snapshot.mts'

export { patchSortedInt32InPlace }
export { getAttrIndices } from './bulk.mts'

export type AttrOp = '' | '=' | '^=' | '$=' | '*=' | '~=' | '|='

export interface AttrIndex {
  dense: Int32Array
  presence: Uint8Array
  presenceBitset: Uint32Array | null
  valuesByDense: Array<string | null> | null
  byExact: Map<string, Int32Array> | null
  byExactBitset: Map<string, Uint32Array> | null
}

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

const XHTML_NS = 'http://www.w3.org/1999/xhtml'

function isCssSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13
}

function patchExactBuckets(
  snap: SoaSnapshot,
  byExact: Map<string, Int32Array>,
  d: number,
  oldVal: string | null,
  newVal: string | null,
): void {
  const enterKey = snap.enterKey
  if (oldVal !== null) {
    const oldBucket = byExact.get(oldVal)
    if (oldBucket !== undefined) {
      const next =
        enterKey !== null
          ? patchBucketByEnterKey(oldBucket, enterKey, d, false)
          : patchSortedInt32InPlace(oldBucket, d, false)
      if (next.length === 0) {
        byExact.delete(oldVal)
      } else {
        byExact.set(oldVal, next)
      }
    }
  }
  if (newVal !== null) {
    const newBucket = byExact.get(newVal)
    if (newBucket !== undefined) {
      byExact.set(
        newVal,
        enterKey !== null
          ? patchBucketByEnterKey(newBucket, enterKey, d, true)
          : patchSortedInt32InPlace(newBucket, d, true),
      )
    } else {
      const single = new Int32Array(new ArrayBuffer(8 * 4), 0, 1)
      single[0] = d
      byExact.set(newVal, single)
    }
  }
}

function patchExactBitsets(
  byExactBits: Map<string, Uint32Array>,
  capacity: number,
  d: number,
  oldVal: string | null,
  newVal: string | null,
): void {
  if (oldVal !== null) {
    const oldBits = byExactBits.get(oldVal)
    if (oldBits !== undefined) {
      setBitsetBit(oldBits, d, false)
    }
  }
  if (newVal !== null) {
    const words = bitsetWordCount(capacity)
    let newBits = byExactBits.get(newVal)
    if (newBits === undefined) {
      newBits = new Uint32Array(words)
      byExactBits.set(newVal, newBits)
    } else if (newBits.length < words) {
      const grown = new Uint32Array(words)
      grown.set(newBits, 0)
      newBits = grown
      byExactBits.set(newVal, newBits)
    }
    setBitsetBit(newBits, d, true)
  }
}

/**
 * Patches an already-built `AttrIndex` in place for a SINGLE mutated node `d`
 * using a pre-captured `newVal` (ZERO DOM reads).
 */
export function patchAttrIndexEntryWithVal(
  snap: SoaSnapshot,
  lowerName: string,
  d: number,
  newVal: string | null,
): boolean {
  const idx = snap.attrIndex?.get(lowerName)
  if (idx === undefined) {
    return true
  }
  const hasNow = newVal !== null
  const hadBefore = idx.presence[d] === 1
  let changed = hasNow !== hadBefore

  if (changed) {
    idx.presence[d] = hasNow ? 1 : 0
    idx.dense =
      snap.enterKey !== null
        ? patchBucketByEnterKey(idx.dense, snap.enterKey, d, hasNow)
        : patchSortedInt32InPlace(idx.dense, d, hasNow)
    if (idx.presenceBitset !== null) {
      setBitsetBit(idx.presenceBitset, d, hasNow)
    }
  }

  if (idx.valuesByDense === null) {
    return changed
  }
  const oldVal = idx.valuesByDense[d] ?? null
  if (oldVal !== newVal) {
    changed = true
    idx.valuesByDense[d] = newVal
    if (idx.byExact !== null) {
      patchExactBuckets(snap, idx.byExact, d, oldVal, newVal)
    }
    if (idx.byExactBitset !== null) {
      patchExactBitsets(idx.byExactBitset, snap.capacity, d, oldVal, newVal)
    }
  }
  return changed
}

/**
 * Patches an already-built `AttrIndex` in place for a SINGLE mutated node `d`
 * (1 DOM read instead of rebuilding across all N elements). Returns `false`
 * when cached values prove nothing changed, allowing callers to skip plan
 * eviction.
 */
export function patchAttrIndexEntry(
  snap: SoaSnapshot,
  lowerName: string,
  d: number,
  el: Element,
): boolean {
  const idx = snap.attrIndex?.get(lowerName)
  if (idx === undefined) {
    return true
  }
  return patchAttrIndexEntryWithVal(
    snap,
    lowerName,
    d,
    el.getAttribute(lowerName),
  )
}

/**
 * Builds or retrieves the lazy per-attribute presence index for `name` on
 * `snap`.
 */
export function getAttrIndex(
  engine: EngineState,
  snap: SoaSnapshot,
  name: string,
): AttrIndex {
  let map = snap.attrIndex
  const existing = map ? map.get(name) : undefined
  if (existing !== undefined) {
    return existing
  }
  const { nodes } = snap
  const len = nodes.length
  const denseArr: number[] = []
  const presence = new Uint8Array(Math.max(len, snap.capacity))
  const hasAttrOf = engine.hasAttrOf
  if (snap.isDenseOrdered) {
    for (let d = 0; d < len; d++) {
      const el = nodes[d]!
      if (hasAttrOf ? hasAttrOf(el, name) : el.hasAttribute(name)) {
        denseArr[denseArr.length] = d
        presence[d] = 1
      }
    }
  } else {
    const order = collectLivePreorder(snap, 0, false)
    for (let i = 0, oLen = order.length; i < oLen; i++) {
      const d = order[i]!
      const el = nodes[d]!
      if (hasAttrOf ? hasAttrOf(el, name) : el.hasAttribute(name)) {
        denseArr[denseArr.length] = d
        presence[d] = 1
      }
    }
  }
  const created: AttrIndex = {
    dense: allocInt32WithHeadroom(denseArr),
    presence,
    presenceBitset: null,
    valuesByDense: null,
    byExact: null,
    byExactBitset: null,
  }
  if (!map) {
    map = new snap.MapCtor<string, AttrIndex>()
    snap.attrIndex = map
  }
  map.set(name, created)
  return created
}

/**
 * Returns (lazily building) the dense bitset-of-32 for attribute presence.
 */
export function getAttrPresenceBitset(
  snap: SoaSnapshot,
  idx: AttrIndex,
): Uint32Array {
  let bits = idx.presenceBitset
  if (bits !== null) {
    return bits
  }
  bits = new Uint32Array(bitsetWordCount(snap.capacity))
  const { dense } = idx
  for (let i = 0, len = dense.length; i < len; i++) {
    const d = dense[i]!
    bits[d >>> 5] = (bits[d >>> 5]! | (1 << (d & 31))) >>> 0
  }
  idx.presenceBitset = bits
  return bits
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
  valuesByDense.length = len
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

/**
 * Returns the dense-index bucket for exact `[name="value"]` matches.
 */
export function getAttrExactBucket(
  engine: EngineState,
  snap: SoaSnapshot,
  name: string,
  value: string,
): Int32Array | undefined {
  const idx = getAttrIndex(engine, snap, name)
  let byExact = idx.byExact
  if (byExact === null) {
    const valuesByDense = getAttrValues(engine, snap, name, idx)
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

function matchesToken(actual: string, token: string): boolean {
  const tLen = token.length
  const aLen = actual.length
  if (tLen === 0 || aLen < tLen) {
    return false
  }
  for (let i = 0; i < aLen;) {
    while (i < aLen && isCssSpace(actual.charCodeAt(i))) {
      i++
    }
    if (i >= aLen) {
      break
    }
    let end = i + 1
    while (end < aLen && !isCssSpace(actual.charCodeAt(end))) {
      end++
    }
    if (end - i === tLen && actual.indexOf(token, i) === i) {
      return true
    }
    i = end + 1
  }
  return false
}

function matchesAttrOp(actual: string, op: AttrOp, expected: string): boolean {
  const eLen = expected.length
  switch (op) {
    case '=':
      return actual === expected
    case '^=':
      return (
        eLen > 0 &&
        actual.length >= eLen &&
        actual.lastIndexOf(expected, 0) === 0
      )
    case '$=':
      return (
        eLen > 0 &&
        actual.length >= eLen &&
        actual.indexOf(expected, actual.length - eLen) === actual.length - eLen
      )
    case '*=':
      return eLen > 0 && actual.indexOf(expected) >= 0
    case '~=':
      return matchesToken(actual, expected)
    case '|=':
      return (
        actual === expected ||
        (actual.length > eLen &&
          actual.charCodeAt(eLen) === 45 &&
          actual.lastIndexOf(expected, 0) === 0)
      )
    default:
      return true
  }
}

/**
 * Evaluates a pre-resolved attribute predicate with zero per-node Map lookups
 * or repeated `asciiLower(expected)` calls.
 */
export function matchesResolvedAttrPredicate(
  snap: SoaSnapshot,
  idx: number,
  attrIdx: AttrIndex,
  valuesByDense: Array<string | null> | null,
  op: AttrOp,
  expected: string,
  expectedLower: string,
  htmlCI: boolean,
  forceCI = false,
): boolean {
  if (op === '') {
    return attrIdx.presence[idx] === 1
  }
  const actual = valuesByDense![idx]
  if (actual === null || actual === undefined) {
    return false
  }
  if (forceCI || (htmlCI && snap.nodes[idx]!.namespaceURI === XHTML_NS)) {
    return matchesAttrOp(asciiLower(actual), op, expectedLower)
  }
  return matchesAttrOp(actual, op, expected)
}

/**
 * Evaluates a single attribute predicate against dense node `idx`.
 */
export function matchesAttrPredicate(
  engine: EngineState,
  snap: SoaSnapshot,
  idx: number,
  name: string,
  op: AttrOp,
  expected: string,
  htmlCI: boolean,
): boolean {
  const attrIdx = getAttrIndex(engine, snap, name)
  if (op === '') {
    return attrIdx.presence[idx] === 1
  }
  const values = getAttrValues(engine, snap, name, attrIdx)
  return matchesResolvedAttrPredicate(
    snap,
    idx,
    attrIdx,
    values,
    op,
    expected,
    htmlCI ? asciiLower(expected) : expected,
    htmlCI,
  )
}
