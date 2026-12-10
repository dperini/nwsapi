import { elementSelfBloom, recomputeSubtreeBlooms } from './bloom.mts'
import {
  invalidateDerivedCaches,
  mergeOverflowInserts,
  shiftOverflowNodes,
  updateParentChildrenMeta,
} from './buckets.mts'
import { getNodeDense } from './snapshot.mts'
import {
  BACKING_INT32_PAIRS,
  collectSubtreeElements,
  ensureSnapCapacity,
} from './collect.mts'
import type { SubtreeCollectResult } from './collect.mts'
import type { SoaSnapshot } from './types.mts'

export const MAX_INCREMENTAL_RATIO = 0.25

const SHIFT_FIELDS = [
  'parentIdx',
  'prevSiblingIdx',
  'firstChildIdx',
  'nextSiblingIdx',
  'subtreeEnd',
] as const

function shiftIndices(
  arr: Int32Array,
  threshold: number,
  delta: number,
  skipStart: number,
  skipEnd: number,
): void {
  for (let i = 0, len = arr.length; i < len; i++) {
    if (i >= skipStart && i < skipEnd) {
      continue
    }
    const v = arr[i]!
    if (v >= threshold) {
      arr[i] = v + delta
    }
  }
}

function unlinkSiblingPointers(
  snap: SoaSnapshot,
  parent: number,
  prevSib: number,
  nextSib: number,
): void {
  if (prevSib >= 0) {
    snap.nextSiblingIdx[prevSib] = nextSib
  } else if (parent >= 0) {
    snap.firstChildIdx[parent] = nextSib
  }
  if (nextSib >= 0) {
    snap.prevSiblingIdx[nextSib] = prevSib
  }
}

function shrinkTailRemove(
  snap: SoaSnapshot,
  d: number,
  end: number,
  oldLen: number,
  newLen: number,
  removed: number,
  parent: number,
): void {
  snap.nodes.length = d
  for (let i = 0, len = BACKING_INT32_PAIRS.length; i < len; i++) {
    const [backingKey, viewKey] = BACKING_INT32_PAIRS[i]!
    snap[viewKey] = snap[backingKey].subarray(0, newLen)
  }
  if (snap.ancestorBloomReady) {
    snap.ancestorBloomLo = snap._bloomLo.subarray(0, newLen)
    snap.ancestorBloomHi = snap._bloomHi.subarray(0, newLen)
  }
  let anc = parent
  while (anc >= 0) {
    if (snap.subtreeEnd[anc] === oldLen) {
      snap.subtreeEnd[anc] = newLen
    }
    anc = snap.parentIdx[anc]!
  }
  shiftOverflowNodes(snap, end, -removed, d, end)
  if (parent >= 0) {
    updateParentChildrenMeta(snap, parent)
  }
  invalidateDerivedCaches(snap, true)
}

function compactMidRemove(
  snap: SoaSnapshot,
  d: number,
  end: number,
  oldLen: number,
  newLen: number,
  removed: number,
  parent: number,
): void {
  snap.nodes.splice(d, removed)
  for (let i = 0, len = BACKING_INT32_PAIRS.length; i < len; i++) {
    const [backingKey, viewKey] = BACKING_INT32_PAIRS[i]!
    const backing = snap[backingKey]
    backing.copyWithin(d, end, oldLen)
    snap[viewKey] = backing.subarray(0, newLen)
  }
  if (snap.ancestorBloomReady) {
    snap._bloomLo.copyWithin(d, end, oldLen)
    snap._bloomHi.copyWithin(d, end, oldLen)
    snap.ancestorBloomLo = snap._bloomLo.subarray(0, newLen)
    snap.ancestorBloomHi = snap._bloomHi.subarray(0, newLen)
  }
  const nodeMap = snap.nodeToDense
  if (nodeMap !== null) {
    const { nodes } = snap
    for (let i = d; i < newLen; i++) {
      nodeMap.set(nodes[i]!, i)
    }
  }
  const delta = -removed
  for (let i = 0, len = SHIFT_FIELDS.length; i < len; i++) {
    shiftIndices(snap[SHIFT_FIELDS[i]!], end, delta, -1, -1)
  }
  shiftOverflowNodes(snap, end, delta, d, end)
  const adjParent = parent >= end ? parent + delta : parent
  if (adjParent >= 0) {
    updateParentChildrenMeta(snap, adjParent)
  }
  invalidateDerivedCaches(snap, true)
}

/**
 * Removes the dense subtree rooted at `d` from `snap` in place using the
 * geometric backing buffers (zero TypedArray allocations and O(depth) tail
 * fast path when `end === snap.nodes.length`).
 */
export function spliceRemoveNode(snap: SoaSnapshot, d: number): boolean {
  const oldLen = snap.nodes.length
  if (d <= 0 || d >= oldLen) {
    return false
  }
  const end = snap.subtreeEnd[d]!
  const removed = end - d
  if (removed <= 0 || removed > oldLen * MAX_INCREMENTAL_RATIO) {
    return false
  }
  const newLen = oldLen - removed
  const parent = snap.parentIdx[d]!
  unlinkSiblingPointers(
    snap,
    parent,
    snap.prevSiblingIdx[d]!,
    snap.nextSiblingIdx[d]!,
  )
  const nodeMap = snap.nodeToDense
  if (nodeMap !== null) {
    for (let i = d; i < end; i++) {
      nodeMap.delete(snap.nodes[i]!)
    }
  }
  if (end === oldLen) {
    shrinkTailRemove(snap, d, end, oldLen, newLen, removed, parent)
    return true
  }
  compactMidRemove(snap, d, end, oldLen, newLen, removed, parent)
  return true
}

function findSiblingDense(
  snap: SoaSnapshot,
  el: Element,
  backward: boolean,
): number {
  let sib = backward ? el.previousElementSibling : el.nextElementSibling
  while (sib) {
    const idx = getNodeDense(snap, sib)
    if (idx !== undefined) {
      return idx
    }
    sib = backward ? sib.previousElementSibling : sib.nextElementSibling
  }
  return -1
}

function applyInsertedArrays(
  snap: SoaSnapshot,
  insertPos: number,
  sub: SubtreeCollectResult,
  isTail: boolean,
): void {
  const oldLen = snap.nodes.length
  const k = sub.nodes.length
  const newLen = oldLen + k
  const subEnd = insertPos + k

  ensureSnapCapacity(snap, newLen)

  if (isTail) {
    const { nodes } = snap
    for (let i = 0; i < k; i++) {
      nodes[oldLen + i] = sub.nodes[i]!
    }
  } else {
    snap.nodes.splice(insertPos, 0, ...sub.nodes)
  }

  for (let i = 0, len = BACKING_INT32_PAIRS.length; i < len; i++) {
    const [backingKey, viewKey, subField] = BACKING_INT32_PAIRS[i]!
    const backing = snap[backingKey]
    if (!isTail) {
      backing.copyWithin(subEnd, insertPos, oldLen)
    }
    const vals = sub[subField]
    for (let j = 0; j < k; j++) {
      backing[insertPos + j] = vals[j]!
    }
    snap[viewKey] = backing.subarray(0, newLen)
  }

  if (snap.ancestorBloomReady) {
    const bLo = snap._bloomLo
    const bHi = snap._bloomHi
    if (!isTail) {
      bLo.copyWithin(subEnd, insertPos, oldLen)
      bHi.copyWithin(subEnd, insertPos, oldLen)
    }
    const loVals = sub.bloomLoArr!
    const hiVals = sub.bloomHiArr!
    for (let j = 0; j < k; j++) {
      bLo[insertPos + j] = loVals[j]!
      bHi[insertPos + j] = hiVals[j]!
    }
    snap.ancestorBloomLo = bLo.subarray(0, newLen)
    snap.ancestorBloomHi = bHi.subarray(0, newLen)
  }

  if (!isTail) {
    for (let i = 0, len = SHIFT_FIELDS.length; i < len; i++) {
      shiftIndices(snap[SHIFT_FIELDS[i]!], insertPos, k, insertPos, subEnd)
    }
  }

  const nodeMap = snap.nodeToDense
  if (nodeMap !== null) {
    const { nodes } = snap
    for (let i = insertPos; i < newLen; i++) {
      nodeMap.set(nodes[i]!, i)
    }
  }
}

function fixPrevSiblingSubtreeEnds(
  snap: SoaSnapshot,
  prevSib: number,
  insertPos: number,
  subEnd: number,
): void {
  let cur = prevSib
  while (cur >= 0 && snap.subtreeEnd[cur] === subEnd) {
    snap.subtreeEnd[cur] = insertPos
    const fc = snap.firstChildIdx[cur]!
    if (fc < 0) {
      break
    }
    let last = fc
    while (snap.nextSiblingIdx[last]! >= 0) {
      last = snap.nextSiblingIdx[last]!
    }
    cur = last
  }
}

function extendTailAncestorSubtreeEnds(
  snap: SoaSnapshot,
  parentIdx: number,
  newLen: number,
): void {
  let anc = parentIdx
  while (anc >= 0) {
    if (snap.subtreeEnd[anc]! < newLen) {
      snap.subtreeEnd[anc] = newLen
    }
    anc = snap.parentIdx[anc]!
  }
}

function linkInsertedNode(
  snap: SoaSnapshot,
  adjParent: number,
  adjPrev: number,
  adjNext: number,
  insertPos: number,
): void {
  if (adjPrev >= 0) {
    snap.nextSiblingIdx[adjPrev] = insertPos
  } else {
    snap.firstChildIdx[adjParent] = insertPos
  }
  if (adjNext >= 0) {
    snap.prevSiblingIdx[adjNext] = insertPos
  }
  updateParentChildrenMeta(snap, adjParent)
}

/**
 * Inserts `el` and its subtree under `parentIdx` into `snap`, returning the
 * inserted node count or `-1` when `budget` is exceeded. Uses O(depth + k)
 * in-place tail append when inserting at the end of `snap.nodes`.
 */
export function spliceInsertElement(
  snap: SoaSnapshot,
  parentIdx: number,
  el: Element,
  budget: number,
): number {
  if (getNodeDense(snap, el) !== undefined) {
    return 0
  }
  const prevSib = findSiblingDense(snap, el, true)
  const nextSib = findSiblingDense(snap, el, false)
  const insertPos =
    prevSib >= 0
      ? snap.subtreeEnd[prevSib]!
      : nextSib >= 0
        ? nextSib
        : snap.subtreeEnd[parentIdx]!

  let pBloomLo = 0
  let pBloomHi = 0
  if (snap.ancestorBloomReady) {
    const parentSelf = elementSelfBloom(snap.nodes[parentIdx]!)
    pBloomLo = (snap.ancestorBloomLo[parentIdx]! | parentSelf[0]) >>> 0
    pBloomHi = (snap.ancestorBloomHi[parentIdx]! | parentSelf[1]) >>> 0
  }

  const sub = collectSubtreeElements(
    el,
    parentIdx,
    insertPos,
    pBloomLo,
    pBloomHi,
    snap,
    budget,
  )
  if (!sub) {
    return -1
  }
  const oldLen = snap.nodes.length
  const k = sub.nodes.length
  const isTail = insertPos === oldLen
  const adjPrev = prevSib >= insertPos ? prevSib + k : prevSib
  const adjNext = nextSib >= insertPos ? nextSib + k : nextSib

  sub.prevSibArr[0] = adjPrev
  sub.nextSibArr[0] = adjNext
  applyInsertedArrays(snap, insertPos, sub, isTail)

  if (isTail) {
    extendTailAncestorSubtreeEnds(snap, parentIdx, oldLen + k)
  } else if (prevSib >= 0) {
    fixPrevSiblingSubtreeEnds(snap, prevSib, insertPos, insertPos + k)
  }

  const adjParent =
    !isTail && parentIdx >= insertPos ? parentIdx + k : parentIdx
  linkInsertedNode(snap, adjParent, adjPrev, adjNext, insertPos)

  if (!isTail) {
    shiftOverflowNodes(snap, insertPos, k, -1, -1)
  }
  mergeOverflowInserts(snap, sub.overflowLists)
  invalidateDerivedCaches(snap, true)
  return k
}

export { recomputeSubtreeBlooms }
