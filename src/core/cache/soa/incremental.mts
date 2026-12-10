import { patchAttrIndexEntry } from './attr.mts'
import {
  internClassTokens,
  internId,
  lastInternClassHi,
  MAX_CLASS_BITS,
  mergeOverflowInserts,
  OVERFLOW_CLASS_FLAG,
  readClassString,
} from './buckets.mts'
import type { ClassInternState } from './buckets.mts'
import { asciiLower, getNodeDense } from './snapshot.mts'
import type { SoaSnapshot } from './snapshot.mts'
import {
  MAX_INCREMENTAL_RATIO,
  recomputeSubtreeBlooms,
  spliceInsertElement,
  spliceRemoveNode,
} from './splice.mts'

const MAX_INCREMENTAL_BATCH_NODES = 256
const FORM_ATTR_SET = new Set([
  'disabled',
  'readonly',
  'required',
  'type',
  'contenteditable',
])

interface EvictablePlan {
  matchedNodes?: Element[] | null
  matchedDense?: Int32Array | null
  elemCache?: Map<number, Element[]> | null
}

function planByteCost(plan: unknown): number {
  if (!plan || typeof plan !== 'object') {
    return 0
  }
  const p = plan as EvictablePlan
  let bytes = 0
  if (p.matchedNodes) {
    bytes += p.matchedNodes.length * 8
  }
  if (p.matchedDense) {
    bytes += p.matchedDense.byteLength
  }
  if (p.elemCache) {
    p.elemCache.forEach(list => {
      bytes += list.length * 8
    })
  }
  return bytes
}

function patchSortedBucket(
  bucket: Int32Array,
  d: number,
  add: boolean,
): Int32Array {
  let lo = 0
  let hi = bucket.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (bucket[mid]! < d) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  const present = lo < bucket.length && bucket[lo] === d
  if (add) {
    if (present) {
      return bucket
    }
    const next = new Int32Array(bucket.length + 1)
    if (lo > 0) {
      next.set(bucket.subarray(0, lo), 0)
    }
    next[lo] = d
    if (lo < bucket.length) {
      next.set(bucket.subarray(lo), lo + 1)
    }
    return next
  }
  if (!present) {
    return bucket
  }
  const next = new Int32Array(bucket.length - 1)
  if (lo > 0) {
    next.set(bucket.subarray(0, lo), 0)
  }
  if (lo + 1 < bucket.length) {
    next.set(bucket.subarray(lo + 1), lo)
  }
  return next
}

function removeOverflowNodeAt(
  overflow: Map<number, Int32Array>,
  id: number,
  bucket: Int32Array,
  d: number,
): void {
  let lo = 0
  let hi = bucket.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (bucket[mid]! < d) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  if (lo >= bucket.length || bucket[lo] !== d) {
    return
  }
  const next = new Int32Array(bucket.length - 1)
  if (lo > 0) {
    next.set(bucket.subarray(0, lo), 0)
  }
  if (lo + 1 < bucket.length) {
    next.set(bucket.subarray(lo + 1), lo)
  }
  if (next.length === 0) {
    overflow.delete(id)
  } else {
    overflow.set(id, next)
  }
}

function patchClassWordBuckets(
  snap: SoaSnapshot,
  d: number,
  diffWord: number,
  newWord: number,
  baseCid: number,
): void {
  for (
    let b = 0, diff = diffWord;
    diff !== 0 && b < MAX_CLASS_BITS;
    b++, diff >>>= 1
  ) {
    if ((diff & 1) !== 0) {
      const cid = baseCid + b
      const existing = snap.classBuckets[cid]
      if (existing !== undefined) {
        snap.classBuckets[cid] = patchSortedBucket(
          existing,
          d,
          (newWord & (1 << b)) !== 0,
        )
      }
    }
  }
}

/**
 * Patches an element's 60-bit class bitmask AND any overflow class buckets
 * (`>= 60`) in place without invalidating the entire `SoaSnapshot`.
 */
export function patchClassWithOverflow(
  snap: SoaSnapshot,
  el: Element,
  d: number,
): boolean {
  const state: ClassInternState = {
    classIds: snap.classIds,
    overflowLists: null,
    MapCtor: snap.MapCtor,
    hasOverflow: false,
  }
  const oldLo = snap.classBits[d]!
  const oldHi = snap.classBitsHi[d]!
  const hadOverflow = (oldHi & OVERFLOW_CLASS_FLAG) !== 0
  const newLo = internClassTokens(state, readClassString(el), d)
  const newHi = lastInternClassHi
  snap.classBits[d] = newLo
  snap.classBitsHi[d] = newHi

  patchClassWordBuckets(snap, d, oldLo ^ newLo, newLo, 0)
  const diffHi = (oldHi ^ newHi) & ~OVERFLOW_CLASS_FLAG
  if (diffHi !== 0) {
    snap.overflowMembership = null
    patchClassWordBuckets(snap, d, diffHi, newHi, MAX_CLASS_BITS)
  }

  if (hadOverflow || state.hasOverflow) {
    const overflow =
      snap.overflowClassNodes ||
      (snap.overflowClassNodes = new snap.MapCtor<number, Int32Array>())
    const overflowLists = state.overflowLists
    if (hadOverflow) {
      overflow.forEach((bucket, id) => {
        if (!overflowLists || !overflowLists.has(id)) {
          removeOverflowNodeAt(overflow, id, bucket, d)
        }
      })
    }
    if (overflowLists && overflowLists.size > 0) {
      mergeOverflowInserts(snap, overflowLists)
    } else {
      snap.overflowMembership = null
    }
  }

  recomputeSubtreeBlooms(snap, d)
  snap.classGen++
  snap.generation++
  snap.incrementalPatches++
  return true
}

function evictMatchingPlans(
  snap: SoaSnapshot,
  plans: Map<string, unknown> | null,
  isElem: boolean,
): void {
  if (!plans || plans.size === 0) {
    return
  }
  let keysToDelete: string[] | null = null
  plans.forEach((_val, key) => {
    if (key.includes('[') || key.includes(':')) {
      if (keysToDelete === null) {
        keysToDelete = [key]
      } else {
        keysToDelete[keysToDelete.length] = key
      }
    }
  })
  if (keysToDelete === null) {
    return
  }
  const list = keysToDelete as string[]
  for (let i = 0, len = list.length; i < len; i++) {
    const k = list[i]!
    const evicted = plans.get(k)
    if (evicted !== undefined) {
      snap.matchedDenseBytes = Math.max(
        0,
        snap.matchedDenseBytes - planByteCost(evicted),
      )
    }
    plans.delete(k)
    if (isElem) {
      if (snap.lastElemPlanSel === k) {
        snap.lastElemPlanSel = null
        snap.lastElemPlanVal = null
      }
    } else if (snap.lastPlanSel === k) {
      snap.lastPlanSel = null
      snap.lastPlanVal = null
    }
  }
}

/**
 * Selectively evicts cached `resolvedPlans`/`elemPlans` entries that could
 * depend on `attrLower`, keeping unrelated tag/class/id query plans hot across
 * mutations and accurately accounting for evicted `matchedDenseBytes`.
 */
export function selectivelyClearPlansForAttr(
  snap: SoaSnapshot,
  attrLower: string,
  affectsForm: boolean,
): void {
  if (attrLower === 'class' || attrLower === 'id' || affectsForm) {
    snap.resolvedPlans = null
    snap.elemPlans = null
    snap.lastPlanSel = null
    snap.lastPlanVal = null
    snap.lastElemPlanSel = null
    snap.lastElemPlanVal = null
    snap.matchedDenseBytes = 0
    return
  }
  evictMatchingPlans(snap, snap.resolvedPlans, false)
  evictMatchingPlans(snap, snap.elemPlans, true)
}

/**
 * Incrementally patches an `attributes` mutation record on `target` into
 * `snap`, updating any cached `AttrIndex` in place for node `d` only.
 */
export function patchAttr(
  snap: SoaSnapshot,
  target: Node,
  attrName: string | null,
): boolean {
  if (target.nodeType !== 1) {
    return true
  }
  if (!attrName) {
    snap.attrIndex = null
    snap.formFlags = null
    snap.formEditableReady = false
    snap.resolvedPlans = null
    snap.elemPlans = null
    snap.lastPlanSel = null
    snap.lastPlanVal = null
    snap.lastElemPlanSel = null
    snap.lastElemPlanVal = null
    snap.matchedDenseBytes = 0
    return false
  }
  const lower = asciiLower(attrName)
  const affectsForm = FORM_ATTR_SET.has(lower)
  selectivelyClearPlansForAttr(snap, lower, affectsForm)
  const prevAttrGen = snap.attrGens.get(lower) ?? 0
  snap.attrGens.set(lower, prevAttrGen + 1)
  if (affectsForm) {
    snap.formFlags = null
    snap.formEditableReady = false
  }
  const el = target as Element
  const hasAttrIdx = snap.attrIndex !== null && snap.attrIndex.has(lower)
  if (lower !== 'class' && lower !== 'id') {
    if (hasAttrIdx) {
      const d = getNodeDense(snap, el)
      if (d !== undefined) {
        patchAttrIndexEntry(snap, lower, d, el)
      } else {
        snap.attrIndex!.delete(lower)
      }
    }
    snap.generation++
    snap.incrementalPatches++
    return true
  }
  const d = getNodeDense(snap, el)
  if (d === undefined) {
    return false
  }
  if (hasAttrIdx) {
    patchAttrIndexEntry(snap, lower, d, el)
  }
  if (lower === 'class') {
    return patchClassWithOverflow(snap, el, d)
  }
  const newId = internId(snap.idIds, el)
  if (snap.idId[d] !== newId) {
    snap.idId[d] = newId
    snap.idBuckets = null
    recomputeSubtreeBlooms(snap, d)
  }
  snap.idGen++
  snap.generation++
  snap.incrementalPatches++
  return true
}

function hasElementNode(nodes: NodeList): boolean {
  for (let i = 0, len = nodes.length; i < len; i++) {
    if (nodes[i]!.nodeType === 1) {
      return true
    }
  }
  return false
}

function applyRemovedNodes(
  snap: SoaSnapshot,
  removedNodes: NodeList,
  maxBatch: number,
  touched: number,
): number {
  let count = touched
  // Iterate in reverse so removing tail siblings hits the O(1) tail fast path!
  for (let i = removedNodes.length - 1; i >= 0; i--) {
    const node = removedNodes[i]!
    if (node.nodeType !== 1) {
      continue
    }
    const d = getNodeDense(snap, node as Element)
    if (d === undefined) {
      continue
    }
    count += snap.subtreeEnd[d]! - d
    if (count > maxBatch || !spliceRemoveNode(snap, d)) {
      return -1
    }
  }
  return count
}

function applyAddedNodes(
  snap: SoaSnapshot,
  target: Node,
  addedNodes: NodeList,
  maxBatch: number,
  touched: number,
): number {
  let count = touched
  let parentIdx: number | undefined
  for (let i = 0, len = addedNodes.length; i < len; i++) {
    const node = addedNodes[i]!
    if (node.nodeType !== 1) {
      continue
    }
    const el = node as Element
    if (el.parentNode !== target) {
      continue
    }
    if (parentIdx === undefined) {
      parentIdx = getNodeDense(snap, target as Element)
      if (parentIdx === undefined) {
        return -1
      }
    }
    const added = spliceInsertElement(snap, parentIdx, el, maxBatch - count)
    if (added < 0) {
      return -1
    }
    count += added
    // Re-lookup parentIdx only if an insertion shifted indices before it
    if (snap.nodes[parentIdx] !== target) {
      parentIdx = getNodeDense(snap, target as Element)
      if (parentIdx === undefined) {
        return -1
      }
    }
  }
  return count
}

/**
 * Incrementally patches a `childList` mutation record directly into `snap`
 * without discarding the SoA snapshot. Returns `false` when the batch is too
 * large or touches the document root, triggering a clean rebuild fallback.
 */
export function patchChildListRecord(
  snap: SoaSnapshot,
  rec: MutationRecord,
): boolean {
  const target = rec.target
  if (target.nodeType !== 1) {
    return !hasElementNode(rec.addedNodes) && !hasElementNode(rec.removedNodes)
  }
  if (!hasElementNode(rec.removedNodes) && !hasElementNode(rec.addedNodes)) {
    if (rec.removedNodes.length > 0 || rec.addedNodes.length > 0) {
      snap.structureGen++
      snap.generation++
    }
    return true
  }

  const maxBatch = Math.max(
    16,
    Math.min(
      MAX_INCREMENTAL_BATCH_NODES,
      Math.floor(snap.nodes.length * MAX_INCREMENTAL_RATIO),
    ),
  )
  let touched = applyRemovedNodes(snap, rec.removedNodes, maxBatch, 0)
  if (touched < 0) {
    return false
  }
  touched = applyAddedNodes(snap, target, rec.addedNodes, maxBatch, touched)
  if (touched < 0) {
    return false
  }

  if (touched > 0) {
    snap.structureGen++
    snap.generation++
    snap.incrementalPatches++
  }
  return true
}
