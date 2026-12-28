import { bitsetWordCount } from './bitset/bitset.mts'
import {
  buildBucketsFromOrder,
  buildClassBucketForOrder,
} from './bucket-ops.mts'
import { collectLivePreorder } from './euler/euler.mts'
import { clearPlanCaches } from './evict/evict.mts'
import type { SoaSnapshot } from './snapshot.mts'

export const MAX_CLASS_BITS = 30
export const MAX_CLASS_BITS_TOTAL = 60
export const OVERFLOW_CLASS_FLAG = 1 << 30

export interface ClassInternState {
  classIds: Map<string, number>
  overflowLists: Map<number, number[]> | null
  MapCtor: MapConstructor
  hasOverflow: boolean
}

export function internName(ids: Map<string, number>, name: string): number {
  let id = ids.get(name)
  if (id === undefined) {
    id = ids.size + 1
    ids.set(name, id)
  }
  return id
}

export function internId(idIds: Map<string, number>, el: Element): number {
  const raw = typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
  return raw ? internName(idIds, raw) : 0
}

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13
}

/**
 * Reads an element's `class` token string across HTML and SVG elements.
 */
export function readClassString(el: Element): string {
  const raw = el.className as string | SVGAnimatedString
  if (typeof raw === 'string') {
    return raw
  }
  if (raw && typeof raw.baseVal === 'string') {
    return raw.baseVal
  }
  return el.getAttribute('class') || ''
}

function recordOverflowNode(
  state: ClassInternState,
  id: number,
  denseIdx: number,
): void {
  state.hasOverflow = true
  if (denseIdx < 0) {
    return
  }
  const lists =
    state.overflowLists ||
    (state.overflowLists = new state.MapCtor<number, number[]>())
  const arr = lists.get(id)
  if (!arr) {
    lists.set(id, [denseIdx])
  } else if (arr[arr.length - 1] !== denseIdx) {
    arr[arr.length] = denseIdx
  }
}

/**
 * Scratch output for the high 30-bit class word + overflow flag (zero alloc).
 */
export let lastInternClassHi = 0

/**
 * Interns whitespace-delimited class tokens into two 30-bit bitmasks (60 fast
 * bitwise classes total) and records any overflow class IDs (`>= 60`). Returns
 * the low 30-bit word and stores the high word (plus bit 30
 * `OVERFLOW_CLASS_FLAG` when any class `>= 60` is present) in
 * `lastInternClassHi`.
 */
export function internClassTokens(
  state: ClassInternState,
  raw: string,
  denseIdx: number,
): number {
  if (!raw) {
    lastInternClassHi = 0
    return 0
  }
  let bitsLo = 0
  let bitsHi = 0
  for (let i = 0, len = raw.length; i < len;) {
    while (i < len && isSpace(raw.charCodeAt(i))) {
      i++
    }
    if (i >= len) {
      break
    }
    let end = i + 1
    while (end < len && !isSpace(raw.charCodeAt(end))) {
      end++
    }
    const token = i === 0 && end === len ? raw : raw.slice(i, end)
    let id = state.classIds.get(token)
    if (id === undefined) {
      id = state.classIds.size
      state.classIds.set(token, id)
    }
    if (id < MAX_CLASS_BITS) {
      bitsLo |= 1 << id
    } else if (id < MAX_CLASS_BITS_TOTAL) {
      bitsHi |= 1 << (id - MAX_CLASS_BITS)
    } else {
      bitsHi |= OVERFLOW_CLASS_FLAG
      recordOverflowNode(state, id, denseIdx)
    }
    i = end + 1
  }
  lastInternClassHi = bitsHi
  return bitsLo
}

/**
 * Computes merged subtree intervals `[lo, hi)` covered by `ancBucket` within
 * `[start, end)`.
 */
export function computeAncestorSpans(
  snap: SoaSnapshot,
  ancBucket: Int32Array,
  start: number,
  end: number,
): { spans: number[]; total: number } {
  const { subtreeEnd } = snap
  const spans: number[] = []
  let curEnd = start
  let total = 0
  for (let i = 0, len = ancBucket.length; i < len; i++) {
    const a = ancBucket[i]!
    const sLo = a + 1 > curEnd ? a + 1 : curEnd
    if (sLo >= end) {
      break
    }
    const subEnd = subtreeEnd[a]!
    const sHi = subEnd < end ? subEnd : end
    if (sLo < sHi) {
      spans[spans.length] = sLo
      spans[spans.length] = sHi
      curEnd = sHi
      total += sHi - sLo
    }
  }
  return { spans, total }
}

function buildBucketsFromDense(
  values: Int32Array,
  maxId: number,
  len: number,
): Array<Int32Array | undefined> {
  const counts = new Int32Array(maxId + 1)
  for (let i = 0; i < len; i++) {
    const id = values[i]!
    if (id > 0) {
      counts[id] = counts[id]! + 1
    }
  }
  const buckets: Array<Int32Array | undefined> = [undefined]
  for (let id = 1; id <= maxId; id++) {
    const c = counts[id]!
    if (c > 0) {
      const cap = c + Math.max(8, c >>> 2)
      buckets[id] = new Int32Array(new ArrayBuffer(cap * 4), 0, c)
    } else {
      buckets[id] = undefined
    }
  }
  counts.fill(0)
  for (let i = 0; i < len; i++) {
    const id = values[i]!
    if (id > 0) {
      const pos = counts[id]!
      buckets[id]![pos] = i
      counts[id] = pos + 1
    }
  }
  return buckets
}

/**
 * Returns the dense-index bucket for `tagId`, lazily building tag buckets.
 */
export function getTagBucket(
  snap: SoaSnapshot,
  tagId: number,
): Int32Array | undefined {
  if (tagId <= 0) {
    return undefined
  }
  let buckets = snap.tagBuckets
  if (buckets === null) {
    buckets = snap.isDenseOrdered
      ? buildBucketsFromDense(snap.tagId, snap.tagIds.size, snap.nodes.length)
      : buildBucketsFromOrder(
          snap.tagId,
          snap.tagIds.size,
          collectLivePreorder(snap, 0, false),
        )
    snap.tagBuckets = buckets
  }
  return buckets[tagId]
}

function buildClassBucketDense(
  col: Int32Array,
  mask: number,
  len: number,
): Int32Array {
  let count = 0
  for (let i = 0; i < len; i++) {
    if ((col[i]! & mask) !== 0) {
      count++
    }
  }
  const cap = count > 0 ? count + Math.max(8, count >>> 2) : 0
  const bucket =
    cap > 0
      ? new Int32Array(new ArrayBuffer(cap * 4), 0, count)
      : new Int32Array(0)
  if (count > 0) {
    for (let i = 0, pos = 0; i < len; i++) {
      if ((col[i]! & mask) !== 0) {
        bucket[pos++] = i
      }
    }
  }
  return bucket
}

/**
 * Returns the dense-index bucket for any interned `classId >= 0`.
 */
export function getClassBucket(
  snap: SoaSnapshot,
  classId: number,
): Int32Array | undefined {
  if (classId < 0) {
    return undefined
  }
  if (classId >= MAX_CLASS_BITS_TOTAL) {
    return snap.overflowClassNodes?.get(classId)
  }
  const existing = snap.classBuckets[classId]
  if (existing !== undefined) {
    return existing
  }
  const isHi = classId >= MAX_CLASS_BITS
  const mask = 1 << (isHi ? classId - MAX_CLASS_BITS : classId)
  const col = isHi ? snap.classBitsHi : snap.classBits
  const bucket = snap.isDenseOrdered
    ? buildClassBucketDense(col, mask, snap.nodes.length)
    : buildClassBucketForOrder(snap, col, mask)
  snap.classBuckets[classId] = bucket
  return bucket
}

/**
 * Returns the dense 1-bit membership bitset (`Uint32Array`) for
 * `classId >= 30` (fast 30..59 bitmask classes or `>= 60` overflow classes),
 * or `undefined` if `classId < 30` or has no matching nodes.
 */
export function getOverflowMembership(
  snap: SoaSnapshot,
  classId: number,
): Uint32Array | undefined {
  if (classId < MAX_CLASS_BITS) {
    return undefined
  }
  let map = snap.overflowMembership
  let mask = map ? map.get(classId) : undefined
  if (mask === undefined) {
    const bucket = getClassBucket(snap, classId)
    if (!bucket || bucket.length === 0) {
      return undefined
    }
    mask = new Uint32Array(
      bitsetWordCount(Math.max(snap.nodes.length, snap.capacity)),
    )
    for (let i = 0, len = bucket.length; i < len; i++) {
      const d = bucket[i]!
      mask[d >>> 5] = (mask[d >>> 5]! | (1 << (d & 31))) >>> 0
    }
    if (!map) {
      map = new snap.MapCtor<number, Uint32Array>()
      snap.overflowMembership = map
    }
    map.set(classId, mask)
  }
  return mask
}

/**
 * Checks whether dense node `idx` has overflow class `classId >= 60`.
 */
export function hasOverflowClass(
  snap: SoaSnapshot,
  idx: number,
  classId: number,
): boolean {
  if ((snap.classBitsHi[idx]! & OVERFLOW_CLASS_FLAG) === 0) {
    return false
  }
  const mask = getOverflowMembership(snap, classId)
  return mask !== undefined && (mask[idx >>> 5]! & (1 << (idx & 31))) !== 0
}

/**
 * Shifts dense indices stored in `snap.overflowClassNodes` after a splice.
 */
export function shiftOverflowNodes(
  snap: SoaSnapshot,
  threshold: number,
  delta: number,
  removeStart: number,
  removeEnd: number,
): void {
  const overflow = snap.overflowClassNodes
  if (!overflow) {
    return
  }
  overflow.forEach((bucket, id) => {
    const next: number[] = []
    for (let i = 0, len = bucket.length; i < len; i++) {
      const idx = bucket[i]!
      if (idx >= removeStart && idx < removeEnd) {
        continue
      }
      next[next.length] = idx >= threshold ? idx + delta : idx
    }
    if (next.length === 0) {
      overflow.delete(id)
    } else {
      overflow.set(id, new Int32Array(next))
    }
  })
  snap.overflowMembership = null
}

function mergeSingleOverflowBucket(
  existing: Int32Array,
  added: number[],
  enterKey: Float64Array | null,
): Int32Array {
  if (enterKey !== null && added.length > 1) {
    added.sort((x, y) => enterKey[x]! - enterKey[y]!)
  }
  const merged = new Int32Array(existing.length + added.length)
  let a = 0
  let b = 0
  let out = 0
  const aLen = existing.length
  const bLen = added.length
  while (a < aLen && b < bLen) {
    const av = existing[a]!
    const bv = added[b]!
    if (av === bv) {
      merged[out++] = av
      a++
      b++
    } else if (enterKey !== null ? enterKey[av]! < enterKey[bv]! : av < bv) {
      merged[out++] = av
      a++
    } else {
      merged[out++] = bv
      b++
    }
  }
  while (a < aLen) {
    merged[out++] = existing[a++]!
  }
  while (b < bLen) {
    merged[out++] = added[b++]!
  }
  return out === merged.length ? merged : merged.subarray(0, out)
}

/**
 * Merges newly interned overflow class node indices into
 * `snap.overflowClassNodes`.
 */
export function mergeOverflowInserts(
  snap: SoaSnapshot,
  overflowLists: Map<number, number[]> | null,
): void {
  if (!overflowLists || overflowLists.size === 0) {
    return
  }
  let overflow = snap.overflowClassNodes
  if (!overflow) {
    overflow = new snap.MapCtor<number, Int32Array>()
    snap.overflowClassNodes = overflow
  }
  const enterKey = snap.enterKey
  overflowLists.forEach((added, id) => {
    const existing = overflow!.get(id)
    if (!existing || existing.length === 0) {
      if (enterKey !== null && added.length > 1) {
        added.sort((x, y) => enterKey[x]! - enterKey[y]!)
      }
      overflow!.set(id, new Int32Array(added))
      return
    }
    overflow!.set(id, mergeSingleOverflowBucket(existing, added, enterKey))
  })
  snap.overflowMembership = null
}

/**
 * Clears all derived lookup caches on `snap` after structural splices.
 */
export function invalidateDerivedCaches(
  snap: SoaSnapshot,
  keepNodeToDense = false,
): void {
  if (!keepNodeToDense) {
    snap.nodeToDense = null
    snap._spliceCount = 0
    snap._spliceNew = null
  }
  snap.tagBuckets = null
  snap.idBuckets = null
  snap.tagBitsets = null
  for (let b = 0; b < MAX_CLASS_BITS_TOTAL; b++) {
    snap.classBuckets[b] = undefined
    snap.classBitsets[b] = undefined
  }
  snap.overflowMembership = null
  snap.attrIndex = null
  snap.formFlags = null
  snap.formEditableReady = false
  clearPlanCaches(snap)
}

export {
  updateParentChildrenOnInsert,
  updateParentChildrenOnRemove,
} from './bucket-ops.mts'

/**
 * Resolves overflow class IDs into pre-resolved membership tables. Returns
 * `undefined` when `requireAll` is true and any class has no matching nodes.
 */
export function resolveOverflowTables(
  snap: SoaSnapshot,
  ids: number[] | null,
  requireAll: boolean,
): Uint32Array[] | null | undefined {
  if (ids === null) {
    return null
  }
  const tables: Uint32Array[] = []
  for (let i = 0, len = ids.length; i < len; i++) {
    const table = getOverflowMembership(snap, ids[i]!)
    if (table) {
      tables[tables.length] = table
    } else if (requireAll) {
      return undefined
    }
  }
  return tables.length > 0 ? tables : null
}

/**
 * Returns the dense-index bucket for `idId`, lazily building ID buckets as a
 * direct dense array (no Map copy).
 */
export function getIdBucket(
  snap: SoaSnapshot,
  idId: number,
): Int32Array | undefined {
  if (idId <= 0) {
    return undefined
  }
  let buckets = snap.idBuckets
  if (buckets === null) {
    buckets = snap.isDenseOrdered
      ? buildBucketsFromDense(snap.idId, snap.idIds.size, snap.nodes.length)
      : buildBucketsFromOrder(
          snap.idId,
          snap.idIds.size,
          collectLivePreorder(snap, 0, false),
        )
    snap.idBuckets = buckets
  }
  return buckets[idId]
}
