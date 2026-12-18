import type { AttrIndex } from '../attr/attr.mts'
import {
  bitsetWordCount,
  setBitsetBit,
  shiftBitsetInsert,
  shiftBitsetRemove,
} from '../bitset/bitset.mts'
import { evictBitsetPlans } from '../evict/splice.mts'
import { ensureExactBitsetMapCap, patchExactBitsets } from './euler.mts'
import type { SoaSnapshot } from '../snapshot.mts'

function appendAttrDenseTail(idx: AttrIndex, d: number): void {
  const existing = idx.dense
  const len = existing.length
  const totalSlots = existing.buffer.byteLength >>> 2
  const offsetSlots = existing.byteOffset >>> 2
  if (offsetSlots + len < totalSlots) {
    const full = new Int32Array(existing.buffer, existing.byteOffset, len + 1)
    full[len] = d
    idx.dense = full
    return
  }
  const nextCap = Math.max(len + 8, len * 2)
  const backing = new Int32Array(nextCap)
  backing.set(existing, 0)
  backing[len] = d
  idx.dense = backing.subarray(0, len + 1)
}

function appendExactTail(
  byExact: Map<string, Int32Array>,
  val: string,
  d: number,
): void {
  const existing = byExact.get(val)
  if (existing === undefined) {
    const backing = new Int32Array(8)
    backing[0] = d
    byExact.set(val, backing.subarray(0, 1))
    return
  }
  const len = existing.length
  const totalSlots = existing.buffer.byteLength >>> 2
  const offsetSlots = existing.byteOffset >>> 2
  if (offsetSlots + len < totalSlots) {
    const full = new Int32Array(existing.buffer, existing.byteOffset, len + 1)
    full[len] = d
    byExact.set(val, full)
    return
  }
  const nextCap = Math.max(len + 8, len * 2)
  const backing = new Int32Array(nextCap)
  backing.set(existing, 0)
  backing[len] = d
  byExact.set(val, backing.subarray(0, len + 1))
}

function popAttrBucketTail(bucket: Int32Array, minRemoved: number): Int32Array {
  let len = bucket.length
  while (len > 0 && bucket[len - 1]! >= minRemoved) {
    len--
  }
  return len === bucket.length ? bucket : bucket.subarray(0, len)
}

function growAttrPresence(idx: AttrIndex, needed: number): Uint8Array {
  if (idx.presence.length >= needed) {
    return idx.presence
  }
  const next = new Uint8Array(needed)
  next.set(idx.presence, 0)
  idx.presence = next
  return next
}

function ensureAttrBitsetCap(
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

function patchTailInsertEntry(
  snap: SoaSnapshot,
  nodes: Element[],
  idx: AttrIndex,
  name: string,
  startIdx: number,
  end: number,
  newLen: number,
  cap: number,
): void {
  const presence = growAttrPresence(idx, cap)
  const prevPresBits = idx.presenceBitset
  idx.presenceBitset = ensureAttrBitsetCap(prevPresBits, cap)
  const exactGrew = ensureExactBitsetMapCap(idx.byExactBitset, cap)
  if (idx.presenceBitset !== prevPresBits || exactGrew) {
    evictBitsetPlans(snap)
  }
  const vals = idx.valuesByDense
  if (vals !== null && vals.length < newLen) {
    vals.length = newLen
  }
  for (let d = startIdx; d < end; d++) {
    const el = nodes[d]!
    if (vals !== null) {
      const val = el.getAttribute(name)
      vals[d] = val
      if (val !== null) {
        presence[d] = 1
        appendAttrDenseTail(idx, d)
        if (idx.presenceBitset !== null) {
          setBitsetBit(idx.presenceBitset, d, true)
        }
        if (idx.byExact !== null) {
          appendExactTail(idx.byExact, val, d)
        }
        if (idx.byExactBitset !== null) {
          patchExactBitsets(idx.byExactBitset, cap, d, val)
        }
      } else {
        presence[d] = 0
      }
    } else if (el.hasAttribute(name)) {
      presence[d] = 1
      appendAttrDenseTail(idx, d)
      if (idx.presenceBitset !== null) {
        setBitsetBit(idx.presenceBitset, d, true)
      }
    } else {
      presence[d] = 0
    }
  }
}

/**
 * Incrementally patches all materialized `AttrIndex` entries on `snap` for a
 * tail insert of `[startIdx, startIdx + k)` (O(k) DOM reads instead of full
 * N-node rescan!).
 */
export function patchAttrIndexTailInsert(
  snap: SoaSnapshot,
  startIdx: number,
  k: number,
): void {
  const map = snap.attrIndex
  if (map === null || map.size === 0) {
    return
  }
  const { nodes } = snap
  const newLen = nodes.length
  const cap = Math.max(snap.capacity, newLen)
  const end = startIdx + k
  map.forEach((idx, name) => {
    patchTailInsertEntry(snap, nodes, idx, name, startIdx, end, newLen, cap)
  })
}

function removeTailExactEntry(
  idx: AttrIndex,
  d: number,
  removeStart: number,
  oldVal: string,
): void {
  const { byExact, byExactBitset } = idx
  if (byExact !== null) {
    const b = byExact.get(oldVal)
    if (b !== undefined) {
      const next = popAttrBucketTail(b, removeStart)
      if (next.length === 0) {
        byExact.delete(oldVal)
      } else {
        byExact.set(oldVal, next)
      }
    }
  }
  if (byExactBitset !== null) {
    const bits = byExactBitset.get(oldVal)
    if (bits !== undefined) {
      setBitsetBit(bits, d, false)
    }
  }
}

/**
 * Incrementally patches all materialized `AttrIndex` entries on `snap` for a
 * tail remove of `[removeStart, removeEnd)`.
 */
export function patchAttrIndexTailRemove(
  snap: SoaSnapshot,
  removeStart: number,
  removeEnd: number,
): void {
  const map = snap.attrIndex
  if (map === null || map.size === 0) {
    return
  }
  map.forEach(idx => {
    const { presence, presenceBitset: pBits, valuesByDense: vals } = idx
    idx.dense = popAttrBucketTail(idx.dense, removeStart)
    for (let d = removeEnd - 1; d >= removeStart; d--) {
      if (presence[d] === 1) {
        presence[d] = 0
        if (pBits !== null) {
          setBitsetBit(pBits, d, false)
        }
        const oldVal = vals !== null ? vals[d] : null
        if (oldVal !== null && oldVal !== undefined) {
          removeTailExactEntry(idx, d, removeStart, oldVal)
        }
      }
    }
    if (vals !== null && vals.length > removeStart) {
      vals.length = removeStart
    }
  })
}

function shiftBucketNoAddInPlace(
  bucket: Int32Array,
  pos: number,
  delta: number,
  remStart: number,
  remEnd: number,
): Int32Array {
  const bLen = bucket.length
  let lo = 0
  let hi = bLen
  const target = remStart >= 0 ? remStart : pos
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (bucket[mid]! < target) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  if (remStart < 0) {
    for (let i = lo; i < bLen; i++) {
      bucket[i] = bucket[i]! + delta
    }
    return bucket
  }
  let write = lo
  for (let i = lo; i < bLen; i++) {
    const v = bucket[i]!
    if (v >= remEnd) {
      bucket[write++] = v + delta
    }
  }
  return write === bLen ? bucket : bucket.subarray(0, write)
}

function shiftSortedInt32Splice(
  bucket: Int32Array,
  pos: number,
  delta: number,
  remStart: number,
  remEnd: number,
  addList: number[] | null,
): Int32Array {
  const addLen = addList ? addList.length : 0
  if (addLen === 0) {
    return shiftBucketNoAddInPlace(bucket, pos, delta, remStart, remEnd)
  }
  const bLen = bucket.length
  const maxOut = bLen + addLen
  const cap = maxOut + Math.max(8, maxOut >>> 2)
  const out = new Int32Array(new ArrayBuffer(cap * 4), 0, maxOut)
  let write = 0
  let ai = 0
  for (let i = 0; i < bLen; i++) {
    let v = bucket[i]!
    if (v >= remStart && v < remEnd) {
      continue
    }
    if (v >= pos) {
      v += delta
    }
    while (ai < addLen && addList![ai]! < v) {
      out[write++] = addList![ai++]!
    }
    out[write++] = v
  }
  while (ai < addLen) {
    out[write++] = addList![ai++]!
  }
  return write === maxOut ? out : out.subarray(0, write)
}

function recordAddedByVal(
  snap: SoaSnapshot,
  mapRef: { cur: Map<string, number[]> | null },
  v: string,
  d: number,
): void {
  let map = mapRef.cur
  if (map === null) {
    map = new snap.MapCtor<string, number[]>()
    mapRef.cur = map
  }
  let list = map.get(v)
  if (!list) {
    list = []
    map.set(v, list)
  }
  list[list.length] = d
}

function collectMidInsertedAttrs(
  snap: SoaSnapshot,
  idx: AttrIndex,
  name: string,
  presence: Uint8Array,
  vals: Array<string | null> | null,
  pos: number,
  delta: number,
): { addedDense: number[] | null; addedByVal: Map<string, number[]> | null } {
  const { nodes } = snap
  let addedDense: number[] | null = null
  const byValRef: { cur: Map<string, number[]> | null } = { cur: null }
  const end = pos + delta
  for (let d = pos; d < end; d++) {
    const el = nodes[d]!
    if (vals !== null) {
      const v = el.getAttribute(name)
      vals[d] = v
      if (v !== null) {
        presence[d] = 1
        ;(addedDense || (addedDense = []))[addedDense.length] = d
        if (idx.byExact !== null) {
          recordAddedByVal(snap, byValRef, v, d)
        }
      } else {
        presence[d] = 0
      }
    } else if (el.hasAttribute(name)) {
      presence[d] = 1
      ;(addedDense || (addedDense = []))[addedDense.length] = d
    } else {
      presence[d] = 0
    }
  }
  return { addedDense, addedByVal: byValRef.cur }
}

function patchMidExactMap(
  byExact: Map<string, Int32Array>,
  shiftFrom: number,
  delta: number,
  remStart: number,
  remEnd: number,
  addedByVal: Map<string, number[]> | null,
): void {
  byExact.forEach((bucket, key) => {
    const addForVal = addedByVal?.get(key) ?? null
    if (addForVal !== null) {
      addedByVal!.delete(key)
    }
    const next = shiftSortedInt32Splice(
      bucket,
      shiftFrom,
      delta,
      remStart,
      remEnd,
      addForVal,
    )
    if (next.length === 0) {
      byExact.delete(key)
    } else {
      byExact.set(key, next)
    }
  })
  if (addedByVal !== null) {
    addedByVal.forEach((list, key) => {
      byExact.set(key, new Int32Array(list))
    })
  }
}

function spliceNullSlots(
  vals: Array<string | null>,
  pos: number,
  count: number,
): void {
  const oldLen = vals.length
  vals.length = oldLen + count
  for (let i = oldLen - 1; i >= pos; i--) {
    vals[i + count] = vals[i]!
  }
  for (let i = 0; i < count; i++) {
    vals[pos + i] = null
  }
}

/**
 * Incrementally shifts & patches all materialized `AttrIndex` entries in place
 * for a small mid-tree splice (avoids wiping `snap.attrIndex` on mid-tree
 * edits).
 */
export function patchAttrIndexMidSplice(
  snap: SoaSnapshot,
  pos: number,
  delta: number,
  oldLen: number,
): void {
  const map = snap.attrIndex
  if (map === null || map.size === 0) {
    return
  }
  const newLen = snap.nodes.length
  const cap = Math.max(snap.capacity, newLen)
  const isInsert = delta > 0
  const remStart = isInsert ? -1 : pos
  const remEnd = isInsert ? -1 : pos - delta
  const shiftFrom = isInsert ? pos : pos - delta

  map.forEach((idx, name) => {
    const presence = growAttrPresence(idx, cap)
    if (isInsert) {
      presence.copyWithin(pos + delta, pos, oldLen)
    } else {
      presence.copyWithin(pos, remEnd, oldLen)
      presence.fill(0, newLen, oldLen)
    }
    if (idx.presenceBitset !== null) {
      idx.presenceBitset = ensureAttrBitsetCap(idx.presenceBitset, cap)
      if (isInsert) {
        shiftBitsetInsert(idx.presenceBitset!, pos, delta, oldLen)
      } else {
        shiftBitsetRemove(idx.presenceBitset!, remStart, remEnd, oldLen)
      }
    }
    idx.byExactBitset = null
    const vals = idx.valuesByDense
    if (vals !== null) {
      if (isInsert) {
        spliceNullSlots(vals, pos, delta)
      } else {
        vals.splice(pos, -delta)
      }
    }
    const inserted = isInsert
      ? collectMidInsertedAttrs(snap, idx, name, presence, vals, pos, delta)
      : { addedDense: null, addedByVal: null }
    if (isInsert && idx.presenceBitset !== null && inserted.addedDense) {
      for (let i = 0, len = inserted.addedDense.length; i < len; i++) {
        setBitsetBit(idx.presenceBitset, inserted.addedDense[i]!, true)
      }
    }
    idx.dense = shiftSortedInt32Splice(
      idx.dense,
      shiftFrom,
      delta,
      remStart,
      remEnd,
      inserted.addedDense,
    )
    if (idx.byExact !== null) {
      patchMidExactMap(
        idx.byExact,
        shiftFrom,
        delta,
        remStart,
        remEnd,
        inserted.addedByVal,
      )
    }
  })
}
