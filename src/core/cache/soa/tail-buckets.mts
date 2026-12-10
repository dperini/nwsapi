import { bitsetWordCount, setBitsetBit } from './bitset.mts'
import { MAX_CLASS_BITS, OVERFLOW_CLASS_FLAG } from './buckets.mts'
import { clearPlanCaches } from './evict.mts'
import type { SoaSnapshot } from './types.mts'

function appendDenseToBucket(
  buckets: Array<Int32Array | undefined>,
  id: number,
  d: number,
): void {
  const existing = buckets[id]
  if (existing === undefined) {
    const backing = new Int32Array(8)
    backing[0] = d
    buckets[id] = backing.subarray(0, 1)
    return
  }
  const len = existing.length
  const totalSlots = existing.buffer.byteLength >>> 2
  const offsetSlots = existing.byteOffset >>> 2
  if (offsetSlots + len < totalSlots) {
    const full = new Int32Array(existing.buffer, existing.byteOffset, len + 1)
    full[len] = d
    buckets[id] = full
    return
  }
  const nextCap = Math.max(len + 8, len * 2)
  const backing = new Int32Array(nextCap)
  backing.set(existing, 0)
  backing[len] = d
  buckets[id] = backing.subarray(0, len + 1)
}

function popTailFromBucket(
  buckets: Array<Int32Array | undefined>,
  id: number,
  minRemoved: number,
): void {
  const existing = buckets[id]
  if (existing === undefined || existing.length === 0) {
    return
  }
  let len = existing.length
  while (len > 0 && existing[len - 1]! >= minRemoved) {
    len--
  }
  if (len !== existing.length) {
    buckets[id] = existing.subarray(0, len)
  }
}

function patchClassBitsTailInsert(
  snap: SoaSnapshot,
  d: number,
  bitsLo: number,
  bitsHi: number,
): void {
  let lo = bitsLo
  while (lo !== 0) {
    const lsb = lo & -lo
    const bit = 31 - Math.clz32(lsb)
    if (snap.classBuckets[bit] !== undefined) {
      appendDenseToBucket(snap.classBuckets, bit, d)
    }
    const bs = snap.classBitsets[bit]
    if (bs !== undefined) {
      setBitsetBit(bs, d, true)
    }
    lo ^= lsb
  }
  let hi = bitsHi & ~OVERFLOW_CLASS_FLAG
  while (hi !== 0) {
    const lsb = hi & -hi
    const bit = MAX_CLASS_BITS + (31 - Math.clz32(lsb))
    if (snap.classBuckets[bit] !== undefined) {
      appendDenseToBucket(snap.classBuckets, bit, d)
    }
    const bs = snap.classBitsets[bit]
    if (bs !== undefined) {
      setBitsetBit(bs, d, true)
    }
    hi ^= lsb
  }
}

function patchClassBitsTailRemove(
  snap: SoaSnapshot,
  d: number,
  minRemoved: number,
  bitsLo: number,
  bitsHi: number,
): void {
  let lo = bitsLo
  while (lo !== 0) {
    const lsb = lo & -lo
    const bit = 31 - Math.clz32(lsb)
    if (snap.classBuckets[bit] !== undefined) {
      popTailFromBucket(snap.classBuckets, bit, minRemoved)
    }
    const bs = snap.classBitsets[bit]
    if (bs !== undefined) {
      setBitsetBit(bs, d, false)
    }
    lo ^= lsb
  }
  let hi = bitsHi & ~OVERFLOW_CLASS_FLAG
  while (hi !== 0) {
    const lsb = hi & -hi
    const bit = MAX_CLASS_BITS + (31 - Math.clz32(lsb))
    if (snap.classBuckets[bit] !== undefined) {
      popTailFromBucket(snap.classBuckets, bit, minRemoved)
    }
    const bs = snap.classBitsets[bit]
    if (bs !== undefined) {
      setBitsetBit(bs, d, false)
    }
    hi ^= lsb
  }
}

/**
 * Ensures all materialized bitsets on `snap` have at least
 * `bitsetWordCount(neededLen)` words when capacity grows.
 */
export function ensureBitsetCapacity(snap: SoaSnapshot, needed: number): void {
  const words = bitsetWordCount(needed)
  const grow = (arr: Array<Uint32Array | undefined> | null): void => {
    if (!arr) {
      return
    }
    for (let i = 0, len = arr.length; i < len; i++) {
      const bs = arr[i]
      if (bs !== undefined && bs.length < words) {
        const next = new Uint32Array(words)
        next.set(bs, 0)
        arr[i] = next
      }
    }
  }
  grow(snap.tagBitsets)
  grow(snap.classBitsets)
}

/**
 * Incrementally appends dense range `[startIdx, startIdx + k)` to existing
 * posting-list buckets and dense bitsets without wiping `tagBuckets`,
 * `classBuckets`, `idBuckets`, or bitsets (O(k) tail append!).
 */
export function patchTailBucketsInsert(
  snap: SoaSnapshot,
  startIdx: number,
  k: number,
): void {
  const { tagId, idId, classBits, classBitsHi } = snap
  const tagBuckets = snap.tagBuckets
  const idBuckets = snap.idBuckets
  const tagBitsets = snap.tagBitsets
  const end = startIdx + k
  for (let d = startIdx; d < end; d++) {
    const tid = tagId[d]!
    if (tagBuckets !== null && tid > 0) {
      appendDenseToBucket(tagBuckets, tid, d)
    }
    if (tagBitsets !== null && tid > 0) {
      const bs = tagBitsets[tid]
      if (bs !== undefined) {
        setBitsetBit(bs, d, true)
      }
    }
    const iid = idId[d]!
    if (idBuckets !== null && iid > 0) {
      appendDenseToBucket(idBuckets, iid, d)
    }
    patchClassBitsTailInsert(snap, d, classBits[d]!, classBitsHi[d]!)
  }
  snap.overflowMembership = null
  snap.attrIndex = null
  snap.formFlags = null
  snap.formEditableReady = false
  clearPlanCaches(snap)
}

/**
 * Incrementally pops dense range `[removeStart, removeEnd)` from existing
 * posting-list buckets and dense bitsets (O(k) tail remove, preserving all
 * existing buckets!).
 */
export function patchTailBucketsRemove(
  snap: SoaSnapshot,
  removeStart: number,
  removeEnd: number,
): void {
  const tagId = snap._tagId
  const idId = snap._idId
  const classBits = snap._classBits
  const classBitsHi = snap._classBitsHi
  const tagBuckets = snap.tagBuckets
  const idBuckets = snap.idBuckets
  const tagBitsets = snap.tagBitsets
  for (let d = removeEnd - 1; d >= removeStart; d--) {
    const tid = tagId[d]!
    if (tagBuckets !== null && tid > 0) {
      popTailFromBucket(tagBuckets, tid, removeStart)
    }
    if (tagBitsets !== null && tid > 0) {
      const bs = tagBitsets[tid]
      if (bs !== undefined) {
        setBitsetBit(bs, d, false)
      }
    }
    const iid = idId[d]!
    if (idBuckets !== null && iid > 0) {
      popTailFromBucket(idBuckets, iid, removeStart)
    }
    patchClassBitsTailRemove(
      snap,
      d,
      removeStart,
      classBits[d]!,
      classBitsHi[d]!,
    )
  }
  snap.overflowMembership = null
  snap.attrIndex = null
  snap.formFlags = null
  snap.formEditableReady = false
  clearPlanCaches(snap)
}
