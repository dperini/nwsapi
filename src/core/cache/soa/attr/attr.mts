import { HTML_NS as XHTML_NS } from '../../../unicode/constants.generated.mts'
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
  /**
   * Unified 1-bit-per-node dense presence bitset (`Uint32Array`).
   */
  presenceBits: Uint32Array
  valuesByDense: Array<string | null> | null
  byExact: Map<string, Int32Array> | null
  byExactBitset: Map<string, Uint32Array> | null
}

export function allocInt32WithHeadroom(arr: number[]): Int32Array {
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
  const hadBefore = (idx.presenceBits[d >>> 5]! & (1 << (d & 31))) !== 0
  let changed = hasNow !== hadBefore

  if (changed) {
    setBitsetBit(idx.presenceBits, d, hasNow)
    idx.dense =
      snap.enterKey !== null
        ? patchBucketByEnterKey(idx.dense, snap.enterKey, d, hasNow)
        : patchSortedInt32InPlace(idx.dense, d, hasNow)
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
  const presenceBits = new Uint32Array(
    bitsetWordCount(Math.max(len, snap.capacity)),
  )
  const hasAttrOf = engine.hasAttrOf
  if (snap.isDenseOrdered) {
    for (let d = 0; d < len; d++) {
      const el = nodes[d]!
      if (hasAttrOf ? hasAttrOf(el, name) : el.hasAttribute(name)) {
        denseArr[denseArr.length] = d
        presenceBits[d >>> 5] = (presenceBits[d >>> 5]! | (1 << (d & 31))) >>> 0
      }
    }
  } else {
    const order = collectLivePreorder(snap, 0, false)
    for (let i = 0, oLen = order.length; i < oLen; i++) {
      const d = order[i]!
      const el = nodes[d]!
      if (hasAttrOf ? hasAttrOf(el, name) : el.hasAttribute(name)) {
        denseArr[denseArr.length] = d
        presenceBits[d >>> 5] = (presenceBits[d >>> 5]! | (1 << (d & 31))) >>> 0
      }
    }
  }
  const created: AttrIndex = {
    dense: allocInt32WithHeadroom(denseArr),
    presenceBits,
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
 * Returns the dense 1-bit presence bitset (`Uint32Array`) for `idx`.
 */
export function getAttrPresenceBitset(
  _snap: SoaSnapshot,
  idx: AttrIndex,
): Uint32Array {
  return idx.presenceBits
}

export {
  getAttrExactBitset,
  getAttrExactBucket,
  getAttrIndexWithValues,
  getAttrValues,
} from './value.mts'
import { getAttrIndexWithValues } from './value.mts'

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
    return (attrIdx.presenceBits[idx >>> 5]! & (1 << (idx & 31))) !== 0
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
  if (op === '') {
    const attrIdx = getAttrIndex(engine, snap, name)
    return (attrIdx.presenceBits[idx >>> 5]! & (1 << (idx & 31))) !== 0
  }
  const { attrIdx, valuesByDense: values } = getAttrIndexWithValues(
    engine,
    snap,
    name,
  )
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
