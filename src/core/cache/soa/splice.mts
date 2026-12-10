import {
  bloomTmpHi,
  bloomTmpLo,
  computeSelfBloomFromParts,
  recomputeSubtreeBlooms,
} from './bloom.mts'
import {
  internClassTokens,
  internName,
  invalidateDerivedCaches,
  lastInternClassHi,
  mergeOverflowInserts,
  readClassString,
  shiftOverflowNodes,
  updateParentChildrenMeta,
} from './buckets.mts'
import type { ClassInternState } from './buckets.mts'
import { collectSubtreeElements, ensureSnapCapacity } from './collect.mts'
import type { SubtreeCollectResult } from './collect.mts'
import { getNodeDense, lowerNodeName } from './snapshot.mts'
import {
  copySubtreeCols,
  copyWithinAll,
  recordMidSplice,
  refreshViews,
  registerInsertedNodes,
  shiftAllPointerCols,
  shiftSpliceNew,
} from './shift.mts'
import {
  patchMidBucketsInsert,
  patchMidBucketsRemove,
  patchTailBucketsInsert,
  patchTailBucketsRemove,
} from './tail-buckets.mts'
import type { SoaSnapshot } from './types.mts'

export const MAX_INCREMENTAL_RATIO = 0.25
const MAX_MID_BUCKET_PATCH = 32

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
  patchTailBucketsRemove(snap, d, end)
  snap.nodes.length = d
  refreshViews(snap, newLen)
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
  copyWithinAll(snap, d, end, oldLen)
  refreshViews(snap, newLen)
  const delta = -removed
  shiftSpliceNew(snap, end, delta)
  recordMidSplice(snap, d, delta)
  shiftAllPointerCols(snap, end, delta, -1, -1)
  shiftOverflowNodes(snap, end, delta, d, end)
  const adjParent = parent >= end ? parent + delta : parent
  if (adjParent >= 0) {
    updateParentChildrenMeta(snap, adjParent)
  }
  if (removed <= MAX_MID_BUCKET_PATCH) {
    patchMidBucketsRemove(snap, d, end, oldLen)
  } else {
    invalidateDerivedCaches(snap, true)
  }
}

/**
 * Removes the dense subtree rooted at `d` from `snap` in place using the
 * geometric backing buffers (zero TypedArray allocations and O(depth + k) tail
 * fast path preserving posting-list buckets when `end === snap.nodes.length`).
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
  const added = snap._spliceNew
  if (nodeMap !== null) {
    for (let i = d; i < end; i++) {
      const el = snap.nodes[i]!
      nodeMap.delete(el)
      added?.delete(el)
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
    copyWithinAll(snap, subEnd, insertPos, oldLen)
  }
  copySubtreeCols(snap, insertPos, sub, k)
  refreshViews(snap, newLen)
  if (!isTail) {
    shiftAllPointerCols(snap, insertPos, k, insertPos, subEnd)
    shiftSpliceNew(snap, insertPos, k)
    recordMidSplice(snap, insertPos, k)
  }
  registerInsertedNodes(snap, insertPos, k, isTail)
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

function spliceInsertSingleLeaf(
  snap: SoaSnapshot,
  parentIdx: number,
  el: Element,
  prevSib: number,
  nextSib: number,
  insertPos: number,
  pBloomLo: number,
  pBloomHi: number,
): number {
  const oldLen = snap.nodes.length
  const newLen = oldLen + 1
  const isTail = insertPos === oldLen
  const adjPrev = prevSib >= insertPos ? prevSib + 1 : prevSib
  const adjNext = nextSib >= insertPos ? nextSib + 1 : nextSib
  const adjParent =
    !isTail && parentIdx >= insertPos ? parentIdx + 1 : parentIdx

  ensureSnapCapacity(snap, newLen)
  if (isTail) {
    snap.nodes[oldLen] = el
  } else {
    snap.nodes.splice(insertPos, 0, el)
    copyWithinAll(snap, insertPos + 1, insertPos, oldLen)
  }

  const tag = lowerNodeName(el.nodeName)
  const rawId = typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
  const rawClass = readClassString(el)
  const classState: ClassInternState = {
    classIds: snap.classIds,
    overflowLists: null,
    MapCtor: snap.MapCtor,
    hasOverflow: false,
  }
  snap._parentIdx[insertPos] = parentIdx
  snap._prevSiblingIdx[insertPos] = adjPrev
  snap._firstChildIdx[insertPos] = -1
  snap._nextSiblingIdx[insertPos] = adjNext
  snap._subtreeEnd[insertPos] = insertPos + 1
  snap._tagId[insertPos] = internName(snap.tagIds, tag)
  snap._idId[insertPos] = rawId ? internName(snap.idIds, rawId) : 0
  snap._classBits[insertPos] = internClassTokens(
    classState,
    rawClass,
    insertPos,
  )
  snap._classBitsHi[insertPos] = lastInternClassHi
  snap._childIndex[insertPos] = 1
  snap._childCount[insertPos] = 1
  if (snap.ancestorBloomReady) {
    computeSelfBloomFromParts(tag, rawId, rawClass)
    snap._selfBloomLo[insertPos] = bloomTmpLo
    snap._selfBloomHi[insertPos] = bloomTmpHi
    snap._bloomLo[insertPos] = pBloomLo
    snap._bloomHi[insertPos] = pBloomHi
  }
  refreshViews(snap, newLen)

  if (!isTail) {
    shiftAllPointerCols(snap, insertPos, 1, insertPos, insertPos + 1)
    shiftSpliceNew(snap, insertPos, 1)
    recordMidSplice(snap, insertPos, 1)
  }
  registerInsertedNodes(snap, insertPos, 1, isTail)

  if (isTail) {
    extendTailAncestorSubtreeEnds(snap, parentIdx, newLen)
  } else if (prevSib >= 0) {
    fixPrevSiblingSubtreeEnds(snap, prevSib, insertPos, insertPos + 1)
  }
  linkInsertedNode(snap, adjParent, adjPrev, adjNext, insertPos)

  if (!isTail) {
    shiftOverflowNodes(snap, insertPos, 1, -1, -1)
    mergeOverflowInserts(snap, classState.overflowLists)
    patchMidBucketsInsert(snap, insertPos, 1, oldLen)
  } else {
    mergeOverflowInserts(snap, classState.overflowLists)
    patchTailBucketsInsert(snap, insertPos, 1)
  }
  return 1
}

function finalizeSubtreeBuckets(
  snap: SoaSnapshot,
  insertPos: number,
  k: number,
  oldLen: number,
  isTail: boolean,
  overflowLists: Map<number, number[]> | null,
): void {
  if (isTail) {
    mergeOverflowInserts(snap, overflowLists)
    patchTailBucketsInsert(snap, insertPos, k)
    return
  }
  shiftOverflowNodes(snap, insertPos, k, -1, -1)
  mergeOverflowInserts(snap, overflowLists)
  if (k <= MAX_MID_BUCKET_PATCH) {
    patchMidBucketsInsert(snap, insertPos, k, oldLen)
  } else {
    invalidateDerivedCaches(snap, true)
  }
}

/**
 * Inserts `el` and its subtree under `parentIdx` into `snap`, returning the
 * inserted node count or `-1` when `budget` is exceeded.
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
  if (budget <= 0) {
    return -1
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
    pBloomLo =
      (snap.ancestorBloomLo[parentIdx]! | snap._selfBloomLo[parentIdx]!) >>> 0
    pBloomHi =
      (snap.ancestorBloomHi[parentIdx]! | snap._selfBloomHi[parentIdx]!) >>> 0
  }

  if (!el.firstElementChild) {
    return spliceInsertSingleLeaf(
      snap,
      parentIdx,
      el,
      prevSib,
      nextSib,
      insertPos,
      pBloomLo,
      pBloomHi,
    )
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

  finalizeSubtreeBuckets(snap, insertPos, k, oldLen, isTail, sub.overflowLists)
  return k
}

export { recomputeSubtreeBlooms }
