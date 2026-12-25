import type { AttrIndex } from '../attr/attr.mts'
import { bitsetWordCount, setBitsetBit } from '../bitset/bitset.mts'
import { patchBucketByEnterKey } from '../euler/euler.mts'
import type { SoaSnapshot } from '../snapshot.mts'

export function ensureExactBitsetMapCap(
  byExactBits: Map<string, Uint32Array> | null,
  needed: number,
): boolean {
  if (byExactBits === null || byExactBits.size === 0) {
    return false
  }
  const words = bitsetWordCount(needed)
  let grew = false
  byExactBits.forEach((bits, key) => {
    if (bits.length < words) {
      const next = new Uint32Array(words)
      next.set(bits, 0)
      byExactBits.set(key, next)
      grew = true
    }
  })
  return grew
}

export function patchExactBitsetOne(
  byExactBits: Map<string, Uint32Array>,
  capacity: number,
  d: number,
  newVal: string,
): void {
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

function growPresenceBits(idx: AttrIndex, needed: number): Uint32Array {
  const words = bitsetWordCount(needed)
  if (idx.presenceBits.length >= words) {
    return idx.presenceBits
  }
  const next = new Uint32Array(words)
  next.set(idx.presenceBits, 0)
  idx.presenceBits = next
  return next
}

function insertEulerAttrWithVals(
  idx: AttrIndex,
  enterKey: Float64Array,
  presenceBits: Uint32Array,
  vals: Array<string | null>,
  d: number,
  el: Element,
  name: string,
  cap: number,
): void {
  const val = el.getAttribute(name)
  vals[d] = val
  if (val === null) {
    setBitsetBit(presenceBits, d, false)
    return
  }
  setBitsetBit(presenceBits, d, true)
  idx.dense = patchBucketByEnterKey(idx.dense, enterKey, d, true)
  if (idx.byExact !== null) {
    const existing = idx.byExact.get(val)
    if (existing !== undefined) {
      idx.byExact.set(val, patchBucketByEnterKey(existing, enterKey, d, true))
    } else {
      const single = new Int32Array(new ArrayBuffer(8 * 4), 0, 1)
      single[0] = d
      idx.byExact.set(val, single)
    }
  }
  if (idx.byExactBitset !== null) {
    patchExactBitsetOne(idx.byExactBitset, cap, d, val)
  }
}

/**
 * O(k) Euler-mode attribute index update on mid-tree insert (maintains
 * `enterKey`-sorted `dense`/`byExact` and slot-indexed
 * `presenceBits`/`bitsets`).
 */
export function patchAttrIndexEulerInsert(
  snap: SoaSnapshot,
  slots: number[],
): void {
  const map = snap.attrIndex
  if (map === null || map.size === 0) {
    return
  }
  const { nodes } = snap
  const enterKey = snap.enterKey!
  const newLen = nodes.length
  const cap = Math.max(snap.capacity, newLen)
  map.forEach((idx, name) => {
    const presenceBits = growPresenceBits(idx, cap)
    ensureExactBitsetMapCap(idx.byExactBitset, cap)
    const vals = idx.valuesByDense
    if (vals !== null && vals.length < newLen) {
      vals.length = newLen
    }
    for (let i = 0, len = slots.length; i < len; i++) {
      const d = slots[i]!
      const el = nodes[d]!
      if (vals !== null) {
        insertEulerAttrWithVals(
          idx,
          enterKey,
          presenceBits,
          vals,
          d,
          el,
          name,
          cap,
        )
      } else if (el.hasAttribute(name)) {
        setBitsetBit(presenceBits, d, true)
        idx.dense = patchBucketByEnterKey(idx.dense, enterKey, d, true)
      } else {
        setBitsetBit(presenceBits, d, false)
      }
    }
  })
}

function removeEulerExact(
  idx: AttrIndex,
  enterKey: Float64Array,
  d: number,
  oldVal: string,
): void {
  if (idx.byExact !== null) {
    const b = idx.byExact.get(oldVal)
    if (b !== undefined) {
      const next = patchBucketByEnterKey(b, enterKey, d, false)
      if (next.length === 0) {
        idx.byExact.delete(oldVal)
      } else {
        idx.byExact.set(oldVal, next)
      }
    }
  }
  if (idx.byExactBitset !== null) {
    const bits = idx.byExactBitset.get(oldVal)
    if (bits !== undefined) {
      setBitsetBit(bits, d, false)
    }
  }
}

/**
 * O(k) Euler-mode attribute index update on mid-tree remove.
 */
export function patchAttrIndexEulerRemove(
  snap: SoaSnapshot,
  slots: number[],
): void {
  const map = snap.attrIndex
  if (map === null || map.size === 0) {
    return
  }
  const enterKey = snap.enterKey!
  map.forEach(idx => {
    const { presenceBits, valuesByDense: vals } = idx
    for (let i = 0, len = slots.length; i < len; i++) {
      const d = slots[i]!
      if ((presenceBits[d >>> 5]! & (1 << (d & 31))) !== 0) {
        setBitsetBit(presenceBits, d, false)
        idx.dense = patchBucketByEnterKey(idx.dense, enterKey, d, false)
        const oldVal = vals !== null ? vals[d] : null
        if (oldVal !== null && oldVal !== undefined) {
          removeEulerExact(idx, enterKey, d, oldVal)
        }
      }
      if (vals !== null) {
        vals[d] = null
      }
    }
  })
}

export { patchExactBitsetOne as patchExactBitsets }
