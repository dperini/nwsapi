import { patchAttrIndexEntry, patchSortedInt32InPlace } from './attr/attr.mts'
import { setBitsetBit } from './bitset/bitset.mts'
import {
  internClassTokens,
  internId,
  lastInternClassHi,
  MAX_CLASS_BITS,
  MAX_CLASS_BITS_TOTAL,
  mergeOverflowInserts,
  OVERFLOW_CLASS_FLAG,
  readClassString,
} from './buckets.mts'
import type { ClassInternState } from './buckets.mts'
import { patchBucketByEnterKey } from './euler/euler.mts'
import {
  clearPlanCaches,
  evictPlansForClassDiff,
  selectivelyClearPlansForAttr,
} from './evict/evict.mts'
import { asciiLower, getNodeDense } from './snapshot.mts'
import type { SoaSnapshot } from './snapshot.mts'
import {
  MAX_INCREMENTAL_RATIO,
  recomputeSubtreeBlooms,
  spliceInsertElement,
  spliceInsertShadowRootElement,
  spliceRemoveNode,
} from './splice/splice.mts'

export { selectivelyClearPlansForAttr }

const MAX_INCREMENTAL_BATCH_NODES = 256
const FORM_ATTR_SET = new Set([
  'disabled',
  'readonly',
  'required',
  'type',
  'contenteditable',
])

export let lastPatchClassDiffLo = 0
export let lastPatchClassDiffHi = 0
export let lastPatchClassOverflowChanged = false

export function resetLastPatchClassDiff(): void {
  lastPatchClassDiffLo = 0
  lastPatchClassDiffHi = 0
  lastPatchClassOverflowChanged = false
}

export function setLastPatchClassDiff(
  lo: number,
  hi: number,
  overflow: boolean,
): void {
  lastPatchClassDiffLo = lo
  lastPatchClassDiffHi = hi
  lastPatchClassOverflowChanged = overflow
}

function removeOverflowNodeAt(
  snap: SoaSnapshot,
  overflow: Map<number, Int32Array>,
  id: number,
  bucket: Int32Array,
  d: number,
): boolean {
  const prevLen = bucket.length
  const next =
    snap.enterKey !== null
      ? patchBucketByEnterKey(bucket, snap.enterKey, d, false)
      : patchSortedInt32InPlace(bucket, d, false)
  if (next.length === prevLen) {
    return false
  }
  if (next.length === 0) {
    overflow.delete(id)
  } else {
    overflow.set(id, next)
  }
  return true
}

function patchClassWordBuckets(
  snap: SoaSnapshot,
  d: number,
  diffWord: number,
  newWord: number,
  baseCid: number,
): void {
  const enterKey = snap.enterKey
  let diff = diffWord
  while (diff !== 0) {
    const lsb = diff & -diff
    const b = 31 - Math.clz32(lsb)
    const cid = baseCid + b
    const present = (newWord & lsb) !== 0
    const existing = snap.classBuckets[cid]
    if (existing !== undefined) {
      snap.classBuckets[cid] =
        enterKey !== null
          ? patchBucketByEnterKey(existing, enterKey, d, present)
          : patchSortedInt32InPlace(existing, d, present)
    }
    const bs = snap.classBitsets[cid]
    if (bs !== undefined) {
      setBitsetBit(bs, d, present)
    }
    diff ^= lsb
  }
}

function hasAttrClassPlan(snap: SoaSnapshot): boolean {
  return snap.attrIndex !== null && snap.attrIndex.has('class')
}

function bumpClassGens(
  snap: SoaSnapshot,
  diffLo: number,
  diffHi: number,
  overflowChanged: boolean,
): void {
  if (diffLo !== 0 || diffHi !== 0) {
    let cg = snap.classGens
    if (cg === null) {
      cg = new Uint32Array(MAX_CLASS_BITS_TOTAL)
      snap.classGens = cg
    }
    for (let lo = diffLo; lo !== 0;) {
      const lsb = lo & -lo
      const bit = 31 - Math.clz32(lsb)
      cg[bit] = cg[bit]! + 1
      lo ^= lsb
    }
    for (let hi = diffHi; hi !== 0;) {
      const lsb = hi & -hi
      const bit = MAX_CLASS_BITS + (31 - Math.clz32(lsb))
      cg[bit] = cg[bit]! + 1
      hi ^= lsb
    }
  }
  if (overflowChanged) {
    snap.classOverflowGen++
  }
}

function finalizeClassDiff(
  snap: SoaSnapshot,
  d: number,
  diffLo: number,
  diffHi: number,
  overflowChanged: boolean,
  newClassInterned: boolean,
): void {
  lastPatchClassDiffLo = diffLo
  lastPatchClassDiffHi = diffHi
  lastPatchClassOverflowChanged = overflowChanged
  if (diffLo !== 0 || diffHi !== 0 || overflowChanged) {
    bumpClassGens(snap, diffLo, diffHi, overflowChanged)
    evictPlansForClassDiff(
      snap,
      diffLo,
      diffHi,
      overflowChanged,
      newClassInterned,
      d,
    )
    recomputeSubtreeBlooms(snap, d)
  } else if (hasAttrClassPlan(snap)) {
    evictPlansForClassDiff(snap, 0, 0, false, false, d)
  }
}

function patchOverflowClassNodes(
  snap: SoaSnapshot,
  state: ClassInternState,
  d: number,
  hadOverflow: boolean,
): boolean {
  if (!hadOverflow && !state.hasOverflow) {
    return false
  }
  const overflow =
    snap.overflowClassNodes ||
    (snap.overflowClassNodes = new snap.MapCtor<number, Int32Array>())
  const overflowLists = state.overflowLists
  let overflowChanged = false
  if (hadOverflow) {
    overflow.forEach((bucket, id) => {
      if (!overflowLists || !overflowLists.has(id)) {
        if (removeOverflowNodeAt(snap, overflow, id, bucket, d)) {
          overflowChanged = true
        }
      }
    })
  }
  if (overflowLists && overflowLists.size > 0) {
    mergeOverflowInserts(snap, overflowLists)
    return true
  }
  if (overflowChanged) {
    snap.overflowMembership = null
  }
  return overflowChanged
}

/**
 * Patches an element's 60-bit class bitmask AND any overflow class buckets
 * (`>= 60`) in place without invalidating unrelated cached plans or rebuilding
 * document-wide token Bloom tables.
 */
export function patchClassWithOverflow(
  snap: SoaSnapshot,
  el: Element,
  d: number,
  preReadClass?: string,
): boolean {
  const prevClassSize = snap.classIds.size
  const state: ClassInternState = {
    classIds: snap.classIds,
    overflowLists: null,
    MapCtor: snap.MapCtor,
    hasOverflow: false,
  }
  const oldLo = snap.classBits[d]!
  const oldHi = snap.classBitsHi[d]!
  const hadOverflow = (oldHi & OVERFLOW_CLASS_FLAG) !== 0
  const newLo = internClassTokens(
    state,
    preReadClass !== undefined ? preReadClass : readClassString(el),
    d,
  )
  const newHi = lastInternClassHi
  const diffLo = oldLo ^ newLo
  const diffHi = (oldHi ^ newHi) & ~OVERFLOW_CLASS_FLAG
  const newClassInterned = snap.classIds.size !== prevClassSize

  snap.classBits[d] = newLo
  snap.classBitsHi[d] = newHi

  if (diffLo !== 0) {
    patchClassWordBuckets(snap, d, diffLo, newLo, 0)
  }
  if (diffHi !== 0) {
    snap.overflowMembership = null
    patchClassWordBuckets(snap, d, diffHi, newHi, MAX_CLASS_BITS)
  }

  const overflowChanged = patchOverflowClassNodes(snap, state, d, hadOverflow)
  finalizeClassDiff(snap, d, diffLo, diffHi, overflowChanged, newClassInterned)
  snap.classGen++
  snap.generation++
  snap.incrementalPatches++
  return true
}

function patchAttrClassOrId(
  snap: SoaSnapshot,
  el: Element,
  lower: string,
  hasAttrIdx: boolean,
): boolean {
  const d = getNodeDense(snap, el)
  if (d === undefined) {
    return false
  }
  snap.attrGens.set(lower, (snap.attrGens.get(lower) ?? 0) + 1)
  const attrChanged = hasAttrIdx
    ? patchAttrIndexEntry(snap, lower, d, el)
    : false
  if (lower === 'class') {
    return patchClassWithOverflow(snap, el, d)
  }
  const newId = internId(snap.idIds, el)
  if (snap.idId[d] !== newId) {
    snap.idId[d] = newId
    snap.idBuckets = null
    selectivelyClearPlansForAttr(snap, lower, false)
    recomputeSubtreeBlooms(snap, d)
  } else if (attrChanged) {
    selectivelyClearPlansForAttr(snap, lower, false)
  }
  snap.idGen++
  snap.generation++
  snap.incrementalPatches++
  return true
}

/**
 * Incrementally patches an `attributes` mutation record on `target` into
 * `snap`, updating any cached `AttrIndex` in place for node `d` only and
 * evicting ONLY plans whose dependencies intersect the mutated attribute/class.
 */
export function patchAttr(
  snap: SoaSnapshot,
  target: Node,
  attrName: string | null,
): boolean {
  lastPatchClassDiffLo = 0
  lastPatchClassDiffHi = 0
  lastPatchClassOverflowChanged = false
  if (target.nodeType !== 1) {
    return true
  }
  if (!attrName) {
    snap.attrIndex = null
    snap.formFlags = null
    snap.formEditableReady = false
    clearPlanCaches(snap)
    return false
  }
  const lower = asciiLower(attrName)
  const el = target as Element
  const hasAttrIdx = snap.attrIndex !== null && snap.attrIndex.has(lower)
  if (lower === 'class' || lower === 'id') {
    return patchAttrClassOrId(snap, el, lower, hasAttrIdx)
  }
  const affectsForm = FORM_ATTR_SET.has(lower)
  let changed = true
  let mutatedDense = -1
  if (hasAttrIdx) {
    const d = getNodeDense(snap, el)
    if (d !== undefined) {
      changed = patchAttrIndexEntry(snap, lower, d, el)
      mutatedDense = d
    } else {
      snap.attrIndex!.delete(lower)
    }
  }
  if (changed) {
    if (affectsForm) {
      snap.formFlags = null
      snap.formEditableReady = false
      selectivelyClearPlansForAttr(snap, lower, true, mutatedDense)
    } else {
      selectivelyClearPlansForAttr(snap, lower, false, mutatedDense)
    }
  }
  snap.attrGens.set(lower, (snap.attrGens.get(lower) ?? 0) + 1)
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
  for (let i = removedNodes.length - 1; i >= 0; i--) {
    const node = removedNodes[i]!
    if (node.nodeType !== 1) {
      continue
    }
    const d = getNodeDense(snap, node as Element)
    if (d === undefined) {
      continue
    }
    const removed = spliceRemoveNode(snap, d, maxBatch - count)
    if (removed < 0) {
      return -1
    }
    count += removed
  }
  return count
}

function applyAddedNodes(
  snap: SoaSnapshot,
  target: Node,
  addedNodes: NodeList,
  maxBatch: number,
  touched: number,
  isShadowRootTarget = false,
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
    if (isShadowRootTarget) {
      const added = spliceInsertShadowRootElement(
        snap,
        el,
        maxBatch - count,
        false,
      )
      if (added < 0) {
        return -1
      }
      count += added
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
  const isShadowRootTarget =
    target.nodeType === 11 && snap.isShadowRoot && target === snap.root
  if (target.nodeType !== 1 && !isShadowRootTarget) {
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
  touched = applyAddedNodes(
    snap,
    target,
    rec.addedNodes,
    maxBatch,
    touched,
    isShadowRootTarget,
  )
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
