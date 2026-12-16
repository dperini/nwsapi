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

function growPresence(idx: AttrIndex, needed: number): Uint8Array {
  if (idx.presence.length >= needed) {
    return idx.presence
  }
  const next = new Uint8Array(needed)
  next.set(idx.presence, 0)
  idx.presence = next
  return next
}

function ensureBitsetCap(
  bits: Uint32Array | null,
  needed: number,
): Uint32Array | null {
  if (bits === null) {
    return null
  }
  const words = bitsetWordCount(needed)
  if (bits.length >= words) {
    return bits
  }
  const next = new Uint32Array(words)
  next.set(bits, 0)
  return next
}

function insertEulerAttrWithVals(
  idx: AttrIndex,
  enterKey: Float64Array,
  presence: Uint8Array,
  vals: Array<string | null>,
  d: number,
  el: Element,
  name: string,
  cap: number,
): void {
  const val = el.getAttribute(name)
  vals[d] = val
  if (val === null) {
    presence[d] = 0
    return
  }
  presence[d] = 1
  idx.dense = patchBucketByEnterKey(idx.dense, enterKey, d, true)
  if (idx.presenceBitset !== null) {
    setBitsetBit(idx.presenceBitset, d, true)
  }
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
 * `enterKey`-sorted `dense`/`byExact` and slot-indexed `presence`/`bitsets`).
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
    const presence = growPresence(idx, cap)
    idx.presenceBitset = ensureBitsetCap(idx.presenceBitset, cap)
    ensureExactBitsetMapCap(idx.byExactBitset, cap)
    const vals = idx.valuesByDense
    if (vals !== null && vals.length < newLen) {
      vals.length = newLen
    }
    for (let i = 0, len = slots.length; i < len; i++) {
      const d = slots[i]!
      const el = nodes[d]!
      if (vals !== null) {
        insertEulerAttrWithVals(idx, enterKey, presence, vals, d, el, name, cap)
      } else if (el.hasAttribute(name)) {
        presence[d] = 1
        idx.dense = patchBucketByEnterKey(idx.dense, enterKey, d, true)
        if (idx.presenceBitset !== null) {
          setBitsetBit(idx.presenceBitset, d, true)
        }
      } else {
        presence[d] = 0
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
    const { presence, presenceBitset: pBits, valuesByDense: vals } = idx
    for (let i = 0, len = slots.length; i < len; i++) {
      const d = slots[i]!
      if (presence[d] === 1) {
        presence[d] = 0
        idx.dense = patchBucketByEnterKey(idx.dense, enterKey, d, false)
        if (pBits !== null) {
          setBitsetBit(pBits, d, false)
        }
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
