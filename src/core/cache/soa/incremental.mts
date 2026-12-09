import {
  internClassTokens,
  internId,
  MAX_CLASS_BITS,
  mergeOverflowInserts,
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
  let found = -1
  for (let i = 0, len = bucket.length; i < len; i++) {
    if (bucket[i] === d) {
      found = i
      break
    }
  }
  if (found < 0) {
    return
  }
  const next = new Int32Array(bucket.length - 1)
  if (found > 0) {
    next.set(bucket.subarray(0, found), 0)
  }
  if (found + 1 < bucket.length) {
    next.set(bucket.subarray(found + 1), found)
  }
  if (next.length === 0) {
    overflow.delete(id)
  } else {
    overflow.set(id, next)
  }
}

/**
 * Patches an element's class bitmask AND any overflow class buckets (`>= 30`)
 * in place without invalidating the entire `SoaSnapshot`.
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
  const oldBits = snap.classBits[d]!
  const newBits = internClassTokens(state, readClassString(el), d)
  snap.classBits[d] = newBits
  let diff = oldBits ^ newBits
  for (let b = 0; diff !== 0 && b < MAX_CLASS_BITS; b++, diff >>>= 1) {
    if ((diff & 1) !== 0) {
      const existing = snap.classBuckets[b]
      if (existing !== undefined) {
        snap.classBuckets[b] = patchSortedBucket(
          existing,
          d,
          (newBits & (1 << b)) !== 0,
        )
      }
    }
  }
  if (snap.overflowClassNodes !== null || state.hasOverflow) {
    const overflow =
      snap.overflowClassNodes ||
      (snap.overflowClassNodes = new snap.MapCtor<number, Int32Array>())
    const overflowLists = state.overflowLists
    overflow.forEach((bucket, id) => {
      if (!overflowLists || !overflowLists.has(id)) {
        removeOverflowNodeAt(overflow, id, bucket, d)
      }
    })
    if (overflowLists && overflowLists.size > 0) {
      mergeOverflowInserts(snap, overflowLists)
    } else {
      snap.overflowMembership = null
    }
  }
  recomputeSubtreeBlooms(
    snap.nodes,
    snap.parentIdx,
    snap.subtreeEnd,
    snap.ancestorBloomLo,
    snap.ancestorBloomHi,
    d,
  )
  snap.classGen++
  snap.generation++
  snap.incrementalPatches++
  return true
}

/**
 * Selectively evicts cached `resolvedPlans` entries that could depend on
 * `attrLower`, keeping unrelated tag/class/id query plans hot across mutations.
 */
export function selectivelyClearPlansForAttr(
  snap: SoaSnapshot,
  attrLower: string,
  affectsForm: boolean,
): void {
  if (attrLower === 'class' || attrLower === 'id' || affectsForm) {
    snap.resolvedPlans = null
    snap.lastPlanSel = null
    snap.lastPlanVal = null
    snap.matchedDenseBytes = 0
    return
  }
  const plans = snap.resolvedPlans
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
    plans.delete(k)
    if (snap.lastPlanSel === k) {
      snap.lastPlanSel = null
      snap.lastPlanVal = null
    }
  }
}

/**
 * Incrementally patches an `attributes` mutation record on `target` into
 * `snap`.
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
    snap.resolvedPlans = null
    snap.lastPlanSel = null
    snap.lastPlanVal = null
    snap.matchedDenseBytes = 0
    return false
  }
  const lower = asciiLower(attrName)
  const affectsForm = FORM_ATTR_SET.has(lower)
  selectivelyClearPlansForAttr(snap, lower, affectsForm)
  snap.attrIndex?.delete(lower)
  const prevAttrGen = snap.attrGens.get(lower) ?? 0
  snap.attrGens.set(lower, prevAttrGen + 1)
  if (affectsForm) {
    snap.formFlags = null
  }
  if (lower !== 'class' && lower !== 'id') {
    snap.generation++
    snap.incrementalPatches++
    return true
  }
  const el = target as Element
  const d = getNodeDense(snap, el)
  if (d === undefined) {
    return false
  }
  if (lower === 'class') {
    return patchClassWithOverflow(snap, el, d)
  }
  const newId = internId(snap.idIds, el)
  if (snap.idId[d] !== newId) {
    snap.idId[d] = newId
    snap.idBuckets = null
    recomputeSubtreeBlooms(
      snap.nodes,
      snap.parentIdx,
      snap.subtreeEnd,
      snap.ancestorBloomLo,
      snap.ancestorBloomHi,
      d,
    )
    snap.idGen++
    snap.generation++
    snap.incrementalPatches++
  }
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
  for (let i = 0, len = removedNodes.length; i < len; i++) {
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
  for (let i = 0, len = addedNodes.length; i < len; i++) {
    const node = addedNodes[i]!
    if (node.nodeType !== 1) {
      continue
    }
    const el = node as Element
    if (el.parentNode !== target) {
      // Moved or detached before observation flushed
      continue
    }
    const parentIdx = getNodeDense(snap, target as Element)
    if (parentIdx === undefined) {
      return -1
    }
    const added = spliceInsertElement(snap, parentIdx, el, maxBatch - count)
    if (added < 0) {
      return -1
    }
    count += added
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
    // Document-level childList change (e.g. replacing documentElement)
    return !hasElementNode(rec.addedNodes) && !hasElementNode(rec.removedNodes)
  }
  if (!hasElementNode(rec.removedNodes) && !hasElementNode(rec.addedNodes)) {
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
