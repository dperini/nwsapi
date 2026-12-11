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
  updateParentChildrenOnInsert,
  updateParentChildrenOnRemove,
} from './buckets.mts'
import type { ClassInternState } from './buckets.mts'
import { collectSubtreeElements, ensureSnapCapacity } from './collect.mts'
import type { SubtreeCollectResult } from './collect.mts'
import {
  eulerInsertLeaf,
  eulerInsertSubtree,
  eulerRemoveSubtree,
} from './euler/ops.mts'
import { getNodeDense, lowerNodeName } from './snapshot.mts'
import {
  copySubtreeCols,
  copyWithinAll,
  recordMidSplice,
  registerInsertedNodes,
  shiftAllPointerCols,
  shiftSpliceNew,
} from './shift.mts'
import {
  patchMidBucketsInsert,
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
  nextSib: number,
): void {
  patchTailBucketsRemove(snap, d, end)
  snap.nodes.length = d
  snap.liveCount = newLen
  let anc = parent
  while (anc >= 0) {
    if (snap.subtreeEnd[anc] === oldLen) {
      snap.subtreeEnd[anc] = newLen
    }
    anc = snap.parentIdx[anc]!
  }
  shiftOverflowNodes(snap, end, -removed, d, end)
  if (parent >= 0) {
    updateParentChildrenOnRemove(snap, parent, nextSib)
  }
}

/**
 * Removes the subtree rooted at `d` from `snap`, returning removed node count
 * (or `-1` if `maxRemove` / ratio budget is exceeded). Uses O(k) tail fast path
 * when `end === nodes.length` and O(k) Stable-Slot Euler mode for mid-tree
 * removes (ZERO memmoves, ZERO pointer shifts, ZERO bucket-wide scans).
 */
export function spliceRemoveNode(
  snap: SoaSnapshot,
  d: number,
  maxRemove = Number.MAX_SAFE_INTEGER,
): number {
  const maxAllowed = Math.min(
    maxRemove,
    Math.max(1, Math.floor(snap.liveCount * MAX_INCREMENTAL_RATIO)),
  )
  if (!snap.isDenseOrdered) {
    return eulerRemoveSubtree(snap, d, maxAllowed)
  }
  const oldLen = snap.nodes.length
  if (d <= 0 || d >= oldLen) {
    return -1
  }
  const end = snap.subtreeEnd[d]!
  const removed = end - d
  if (removed <= 0 || removed > maxAllowed) {
    return -1
  }
  if (end === oldLen) {
    const newLen = oldLen - removed
    const parent = snap.parentIdx[d]!
    const nextSib = snap.nextSiblingIdx[d]!
    unlinkSiblingPointers(snap, parent, snap.prevSiblingIdx[d]!, nextSib)
    const nodeMap = snap.nodeToDense
    const added = snap._spliceNew
    if (nodeMap !== null) {
      for (let i = d; i < end; i++) {
        const el = snap.nodes[i]!
        nodeMap.delete(el)
        added?.delete(el)
      }
    }
    shrinkTailRemove(snap, d, end, oldLen, newLen, removed, parent, nextSib)
    return removed
  }
  return eulerRemoveSubtree(snap, d, maxAllowed)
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
  snap.liveCount = newLen
  copySubtreeCols(snap, insertPos, sub, k)
  if (!isTail) {
    shiftAllPointerCols(
      snap,
      insertPos,
      k,
      insertPos,
      subEnd,
      sub.parentArr[0]!,
    )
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
  updateParentChildrenOnInsert(snap, adjParent, insertPos, adjPrev, adjNext)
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
  snap.liveCount = newLen

  const prevTagSize = snap.tagIds.size
  const prevClassSize = snap.classIds.size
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
  const newTagInterned = snap.tagIds.size !== prevTagSize
  const newClassInterned = snap.classIds.size !== prevClassSize
  snap._childIndex[insertPos] = 1
  snap._childCount[insertPos] = 0
  if (snap.ancestorBloomReady) {
    computeSelfBloomFromParts(tag, rawId, rawClass)
    snap._selfBloomLo[insertPos] = bloomTmpLo
    snap._selfBloomHi[insertPos] = bloomTmpHi
    snap._bloomLo[insertPos] = pBloomLo
    snap._bloomHi[insertPos] = pBloomHi
  }

  if (!isTail) {
    shiftAllPointerCols(snap, insertPos, 1, insertPos, insertPos + 1, parentIdx)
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
    patchTailBucketsInsert(snap, insertPos, 1, newTagInterned, newClassInterned)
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
  newTagInterned: boolean,
  newClassInterned: boolean,
): void {
  if (isTail) {
    mergeOverflowInserts(snap, overflowLists)
    patchTailBucketsInsert(snap, insertPos, k, newTagInterned, newClassInterned)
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

function insertViaEuler(
  snap: SoaSnapshot,
  parentIdx: number,
  el: Element,
  prevSib: number,
  nextSib: number,
  pBloomLo: number,
  pBloomHi: number,
  budget: number,
): number {
  const parentEl = snap.nodes[parentIdx]!
  const res = !el.firstElementChild
    ? eulerInsertLeaf(snap, parentIdx, el, prevSib, nextSib, pBloomLo, pBloomHi)
    : eulerInsertSubtree(
        snap,
        parentIdx,
        el,
        prevSib,
        nextSib,
        pBloomLo,
        pBloomHi,
        budget,
      )
  if (res === -2) {
    const nextParent = getNodeDense(snap, parentEl)
    return nextParent !== undefined
      ? spliceInsertElement(snap, nextParent, el, budget)
      : -1
  }
  return res
}

function computeDenseInsertPos(
  snap: SoaSnapshot,
  parentIdx: number,
  prevSib: number,
  nextSib: number,
): number {
  if (!snap.isDenseOrdered) {
    return -1
  }
  if (prevSib >= 0) {
    return snap.subtreeEnd[prevSib]!
  }
  return nextSib >= 0 ? nextSib : snap.subtreeEnd[parentIdx]!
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
  const pBloomLo = snap.ancestorBloomReady
    ? (snap.ancestorBloomLo[parentIdx]! | snap._selfBloomLo[parentIdx]!) >>> 0
    : 0
  const pBloomHi = snap.ancestorBloomReady
    ? (snap.ancestorBloomHi[parentIdx]! | snap._selfBloomHi[parentIdx]!) >>> 0
    : 0
  const insertPos = computeDenseInsertPos(snap, parentIdx, prevSib, nextSib)
  if (insertPos !== snap.nodes.length) {
    return insertViaEuler(
      snap,
      parentIdx,
      el,
      prevSib,
      nextSib,
      pBloomLo,
      pBloomHi,
      budget,
    )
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
  const prevTagSize = snap.tagIds.size
  const prevClassSize = snap.classIds.size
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
  sub.prevSibArr[0] = prevSib
  sub.nextSibArr[0] = nextSib
  applyInsertedArrays(snap, insertPos, sub, true)
  extendTailAncestorSubtreeEnds(snap, parentIdx, oldLen + k)
  linkInsertedNode(snap, parentIdx, prevSib, nextSib, insertPos)
  finalizeSubtreeBuckets(
    snap,
    insertPos,
    k,
    oldLen,
    true,
    sub.overflowLists,
    snap.tagIds.size !== prevTagSize,
    snap.classIds.size !== prevClassSize,
  )
  return k
}

export { recomputeSubtreeBlooms }
