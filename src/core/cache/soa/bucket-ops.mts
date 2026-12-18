import { collectLivePreorder } from './euler/euler.mts'
import type { SoaSnapshot } from './types.mts'

/**
 * Inserts or removes sorted dense index `d` in `bucket` using headroom-backed
 * in-place `copyWithin` when the backing `ArrayBuffer` has spare capacity.
 */
export function patchSortedInt32InPlace(
  bucket: Int32Array,
  d: number,
  add: boolean,
): Int32Array {
  const len = bucket.length
  let lo = 0
  let hi = len
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (bucket[mid]! < d) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  const present = lo < len && bucket[lo] === d
  if (add) {
    if (present) {
      return bucket
    }
    const nextLen = len + 1
    if (bucket.byteOffset === 0 && nextLen * 4 <= bucket.buffer.byteLength) {
      const view = new Int32Array(bucket.buffer, 0, nextLen)
      if (lo < len) {
        view.copyWithin(lo + 1, lo, len)
      }
      view[lo] = d
      return view
    }
    const cap = nextLen + Math.max(8, nextLen >>> 2)
    const view = new Int32Array(new ArrayBuffer(cap * 4), 0, nextLen)
    if (lo > 0) {
      view.set(bucket.subarray(0, lo), 0)
    }
    view[lo] = d
    if (lo < len) {
      view.set(bucket.subarray(lo), lo + 1)
    }
    return view
  }
  if (!present) {
    return bucket
  }
  const nextLen = len - 1
  if (nextLen === 0) {
    return bucket.subarray(0, 0)
  }
  if (lo + 1 < len) {
    bucket.copyWithin(lo, lo + 1, len)
  }
  return bucket.subarray(0, nextLen)
}

export function buildBucketsFromOrder(
  values: Int32Array,
  maxId: number,
  order: Int32Array,
): Array<Int32Array | undefined> {
  const counts = new Int32Array(maxId + 1)
  const len = order.length
  for (let i = 0; i < len; i++) {
    const id = values[order[i]!]!
    if (id > 0) {
      counts[id] = counts[id]! + 1
    }
  }
  const buckets: Array<Int32Array | undefined> = []
  buckets.length = maxId + 1
  for (let id = 1; id <= maxId; id++) {
    const c = counts[id]!
    if (c > 0) {
      const cap = c + Math.max(8, c >>> 2)
      buckets[id] = new Int32Array(new ArrayBuffer(cap * 4), 0, c)
    }
  }
  counts.fill(0)
  for (let i = 0; i < len; i++) {
    const slot = order[i]!
    const id = values[slot]!
    if (id > 0) {
      const pos = counts[id]!
      buckets[id]![pos] = slot
      counts[id] = pos + 1
    }
  }
  return buckets
}

export function buildClassBucketForOrder(
  snap: SoaSnapshot,
  col: Int32Array,
  mask: number,
): Int32Array {
  const order = collectLivePreorder(snap, 0, false)
  const oLen = order.length
  let count = 0
  for (let i = 0; i < oLen; i++) {
    if ((col[order[i]!]! & mask) !== 0) {
      count++
    }
  }
  const cap = count > 0 ? count + Math.max(8, count >>> 2) : 0
  const bucket =
    cap > 0
      ? new Int32Array(new ArrayBuffer(cap * 4), 0, count)
      : new Int32Array(0)
  if (count > 0) {
    for (let i = 0, pos = 0; i < oLen; i++) {
      const slot = order[i]!
      if ((col[slot]! & mask) !== 0) {
        bucket[pos++] = slot
      }
    }
  }
  return bucket
}

/**
 * Updates parent-keyed `childCount` and `childIndex` after inserting a single
 * child under `parentIdx` (O(1) on tail append when `nextSib < 0`!).
 */
export function updateParentChildrenOnInsert(
  snap: SoaSnapshot,
  parentIdx: number,
  insertedIdx: number,
  prevSib: number,
  nextSib: number,
): void {
  const nextCount = snap.childCount[parentIdx]! + 1
  snap.childCount[parentIdx] = nextCount
  const { childIndex, nextSiblingIdx } = snap
  if (nextSib < 0) {
    childIndex[insertedIdx] = nextCount
    return
  }
  let idx = prevSib >= 0 ? childIndex[prevSib]! + 1 : 1
  childIndex[insertedIdx] = idx
  for (let cur = nextSib; cur >= 0; cur = nextSiblingIdx[cur]!) {
    childIndex[cur] = ++idx
  }
}

/**
 * Updates parent-keyed `childCount` and `childIndex` after removing a child
 * under `parentIdx` (O(1) on tail remove when `nextSib < 0`!).
 */
export function updateParentChildrenOnRemove(
  snap: SoaSnapshot,
  parentIdx: number,
  nextSib: number,
): void {
  const prevCount = snap.childCount[parentIdx]!
  snap.childCount[parentIdx] = prevCount > 0 ? prevCount - 1 : 0
  if (nextSib < 0) {
    return
  }
  const { childIndex, nextSiblingIdx } = snap
  for (let cur = nextSib; cur >= 0; cur = nextSiblingIdx[cur]!) {
    childIndex[cur] = childIndex[cur]! - 1
  }
}
