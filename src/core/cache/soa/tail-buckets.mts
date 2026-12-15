import {
  patchAttrIndexMidSplice,
  patchAttrIndexTailInsert,
  patchAttrIndexTailRemove,
} from './patch/attr.mts'
import {
  bitsetWordCount,
  setBitsetBit,
  shiftBitsetInsert,
  shiftBitsetRemove,
} from './bitset/bitset.mts'
import { MAX_CLASS_BITS, OVERFLOW_CLASS_FLAG } from './buckets.mts'
import { clearPlanCaches } from './evict/evict.mts'
import { evictBitsetPlans, evictPlansForTailSplice } from './evict/splice.mts'
import {
  clearFormFlagsIfLegendRemoved,
  patchFormFlagsOnInsertRange,
} from './form.mts'
import type { SoaSnapshot } from './types.mts'

function lowerBoundInt32(arr: Int32Array, target: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid]! < target) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

function insertDenseSortedInBucket(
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
  const pos = lowerBoundInt32(existing, d)
  const totalSlots = existing.buffer.byteLength >>> 2
  const offsetSlots = existing.byteOffset >>> 2
  if (offsetSlots + len < totalSlots) {
    const full = new Int32Array(existing.buffer, existing.byteOffset, len + 1)
    if (pos < len) {
      full.copyWithin(pos + 1, pos, len)
    }
    full[pos] = d
    buckets[id] = full
    return
  }
  const nextCap = Math.max(len + 8, len * 2)
  const backing = new Int32Array(nextCap)
  if (pos > 0) {
    backing.set(existing.subarray(0, pos), 0)
  }
  backing[pos] = d
  if (pos < len) {
    backing.set(existing.subarray(pos), pos + 1)
  }
  buckets[id] = backing.subarray(0, len + 1)
}

function shiftBucketsMidInsert(
  buckets: Array<Int32Array | undefined> | null,
  insertPos: number,
  k: number,
): void {
  if (buckets === null) {
    return
  }
  for (let id = 0, len = buckets.length; id < len; id++) {
    const b = buckets[id]
    if (b === undefined || b.length === 0) {
      continue
    }
    const lo = lowerBoundInt32(b, insertPos)
    for (let i = lo, bLen = b.length; i < bLen; i++) {
      b[i] = b[i]! + k
    }
  }
}

function shiftBucketsMidRemove(
  buckets: Array<Int32Array | undefined> | null,
  remStart: number,
  remEnd: number,
): void {
  if (buckets === null) {
    return
  }
  const removed = remEnd - remStart
  for (let id = 0, len = buckets.length; id < len; id++) {
    const b = buckets[id]
    if (b === undefined || b.length === 0) {
      continue
    }
    const lo = lowerBoundInt32(b, remStart)
    const bLen = b.length
    if (lo >= bLen) {
      continue
    }
    let write = lo
    for (let i = lo; i < bLen; i++) {
      const v = b[i]!
      if (v >= remEnd) {
        b[write++] = v - removed
      }
    }
    if (write !== bLen) {
      buckets[id] = b.subarray(0, write)
    }
  }
}

function patchClassBitsMidInsert(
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
      insertDenseSortedInBucket(snap.classBuckets, bit, d)
    }
    lo ^= lsb
  }
  let hi = bitsHi & ~OVERFLOW_CLASS_FLAG
  while (hi !== 0) {
    const lsb = hi & -hi
    const bit = MAX_CLASS_BITS + (31 - Math.clz32(lsb))
    if (snap.classBuckets[bit] !== undefined) {
      insertDenseSortedInBucket(snap.classBuckets, bit, d)
    }
    hi ^= lsb
  }
}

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
  let grew = false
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
        grew = true
      }
    }
  }
  grow(snap.tagBitsets)
  grow(snap.classBitsets)
  if (grew) {
    evictBitsetPlans(snap)
  }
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
  newTagInterned = true,
  newClassInterned = true,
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
  patchAttrIndexTailInsert(snap, startIdx, k)
  patchFormFlagsOnInsertRange(snap, startIdx, end)
  evictPlansForTailSplice(
    snap,
    startIdx,
    end,
    true,
    newTagInterned,
    newClassInterned,
  )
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
  patchAttrIndexTailRemove(snap, removeStart, removeEnd)
  clearFormFlagsIfLegendRemoved(snap, removeStart, removeEnd)
  evictPlansForTailSplice(snap, removeStart, removeEnd, false, false, false)
}

function shiftBitsetList(
  arr: Array<Uint32Array | undefined> | null,
  pos: number,
  kOrEnd: number,
  oldLen: number,
  isInsert: boolean,
): void {
  if (arr === null) {
    return
  }
  for (let i = 0, len = arr.length; i < len; i++) {
    const bs = arr[i]
    if (bs !== undefined) {
      if (isInsert) {
        shiftBitsetInsert(bs, pos, kOrEnd, oldLen)
      } else {
        shiftBitsetRemove(bs, pos, kOrEnd, oldLen)
      }
    }
  }
}

function setClassBitsetsForNode(
  snap: SoaSnapshot,
  d: number,
  bitsLo: number,
  bitsHi: number,
): void {
  for (let lo = bitsLo; lo !== 0;) {
    const lsb = lo & -lo
    const bs = snap.classBitsets[31 - Math.clz32(lsb)]
    if (bs !== undefined) {
      setBitsetBit(bs, d, true)
    }
    lo ^= lsb
  }
  for (let hi = bitsHi & ~OVERFLOW_CLASS_FLAG; hi !== 0;) {
    const lsb = hi & -hi
    const bs = snap.classBitsets[MAX_CLASS_BITS + (31 - Math.clz32(lsb))]
    if (bs !== undefined) {
      setBitsetBit(bs, d, true)
    }
    hi ^= lsb
  }
}

/**
 * Incrementally shifts & updates materialized posting-list buckets and
 * `attrIndex` in place for a small mid-tree insert of `[insertPos, insertPos +
 * k)`.
 */
export function patchMidBucketsInsert(
  snap: SoaSnapshot,
  insertPos: number,
  k: number,
  oldLen: number,
): void {
  const { tagBuckets, idBuckets, classBuckets, tagBitsets, tagId, idId } = snap
  const { classBits, classBitsHi } = snap
  shiftBucketsMidInsert(tagBuckets, insertPos, k)
  shiftBucketsMidInsert(idBuckets, insertPos, k)
  shiftBucketsMidInsert(classBuckets, insertPos, k)
  shiftBitsetList(tagBitsets, insertPos, k, oldLen, true)
  shiftBitsetList(snap.classBitsets, insertPos, k, oldLen, true)
  const end = insertPos + k
  for (let d = insertPos; d < end; d++) {
    const tid = tagId[d]!
    if (tagBuckets !== null && tid > 0) {
      insertDenseSortedInBucket(tagBuckets, tid, d)
    }
    if (tagBitsets !== null && tid > 0) {
      const bs = tagBitsets[tid]
      if (bs !== undefined) {
        setBitsetBit(bs, d, true)
      }
    }
    const iid = idId[d]!
    if (idBuckets !== null && iid > 0) {
      insertDenseSortedInBucket(idBuckets, iid, d)
    }
    patchClassBitsMidInsert(snap, d, classBits[d]!, classBitsHi[d]!)
    setClassBitsetsForNode(snap, d, classBits[d]!, classBitsHi[d]!)
  }
  snap.overflowMembership = null
  patchAttrIndexMidSplice(snap, insertPos, k, oldLen)
  snap.formFlags = null
  snap.formEditableReady = false
  clearPlanCaches(snap)
}

/**
 * Incrementally shifts & filters materialized posting-list buckets and
 * `attrIndex` in place for a small mid-tree remove of `[remStart, remEnd)`.
 */
export function patchMidBucketsRemove(
  snap: SoaSnapshot,
  remStart: number,
  remEnd: number,
  oldLen: number,
): void {
  shiftBucketsMidRemove(snap.tagBuckets, remStart, remEnd)
  shiftBucketsMidRemove(snap.idBuckets, remStart, remEnd)
  shiftBucketsMidRemove(snap.classBuckets, remStart, remEnd)
  shiftBitsetList(snap.tagBitsets, remStart, remEnd, oldLen, false)
  shiftBitsetList(snap.classBitsets, remStart, remEnd, oldLen, false)
  snap.overflowMembership = null
  patchAttrIndexMidSplice(snap, remStart, remStart - remEnd, oldLen)
  snap.formFlags = null
  snap.formEditableReady = false
  clearPlanCaches(snap)
}
