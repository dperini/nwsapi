import {
  bloomTmpHi,
  bloomTmpLo,
  computeSelfBloomFromParts,
  recomputeSubtreeBlooms,
  writeSelfBloomFromTables,
} from '../bloom.mts'
import {
  internClassTokens,
  internName,
  invalidateDerivedCaches,
  lastInternClassHi,
  mergeOverflowInserts,
  OVERFLOW_CLASS_FLAG,
  readClassString,
  shiftOverflowNodes,
  updateParentChildrenOnInsert,
  updateParentChildrenOnRemove,
} from '../buckets.mts'
import type { ClassInternState } from '../buckets.mts'
import {
  collectTailSubtreeDirect,
  ensureSnapCapacity,
  lastTailOverflowLists,
} from '../collect.mts'
import {
  eulerInsertLeaf,
  eulerInsertSubtree,
  eulerRemoveSubtree,
} from '../euler/ops.mts'
import { stampNodeSlot } from '../root.mts'
import { getNodeDense, lowerNodeName } from '../snapshot.mts'
import { insertShadowRootTail, removeShadowRootTail } from './shadow.mts'
import {
  copyWithinAll,
  recordMidSplice,
  registerInsertedNodes,
  shiftAllPointerCols,
  shiftSpliceNew,
} from '../shift.mts'
import {
  patchMidBucketsInsert,
  patchTailBucketsInsert,
  patchTailBucketsRemove,
} from '../tail-buckets.mts'
import type { SoaSnapshot } from '../types.mts'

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
  const oldLen = snap.nodes.length
  if (d < 0 || d >= oldLen) {
    return -1
  }
  if (snap.parentIdx[d]! < 0) {
    return removeShadowRootTail(snap, d, oldLen, maxAllowed, shadowHelpers)
  }
  if (!snap.isDenseOrdered) {
    return eulerRemoveSubtree(snap, d, maxAllowed)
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
  for (let anc = parentIdx; anc >= 0; anc = snap.parentIdx[anc]!) {
    if (snap.subtreeEnd[anc]! < newLen) {
      snap.subtreeEnd[anc] = newLen
    }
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
  } else if (adjParent >= 0) {
    snap.firstChildIdx[adjParent] = insertPos
  }
  if (adjNext >= 0) {
    snap.prevSiblingIdx[adjNext] = insertPos
  }
  if (adjParent >= 0) {
    updateParentChildrenOnInsert(snap, adjParent, insertPos, adjPrev, adjNext)
  } else {
    snap.rootChildCount++
    snap._childIndex[insertPos] = snap.rootChildCount
  }
}

function writeLeafBloom(
  snap: SoaSnapshot,
  insertPos: number,
  tag: string,
  rawId: string,
  rawClass: string,
  pBloomLo: number,
  pBloomHi: number,
): void {
  if (!snap.ancestorBloomReady) {
    return
  }
  if ((lastInternClassHi & OVERFLOW_CLASS_FLAG) !== 0) {
    computeSelfBloomFromParts(tag, rawId, rawClass)
    snap._selfBloomLo[insertPos] = bloomTmpLo
    snap._selfBloomHi[insertPos] = bloomTmpHi
  } else {
    writeSelfBloomFromTables(snap, insertPos)
  }
  snap._bloomLo[insertPos] = pBloomLo
  snap._bloomHi[insertPos] = pBloomHi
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
    stampNodeSlot(snap, el, oldLen)
  } else {
    snap.nodes.splice(insertPos, 0, el)
    copyWithinAll(snap, insertPos + 1, insertPos, oldLen)
  }
  snap.liveCount = newLen

  const prevTagSize = snap.tagIds.size
  const prevClassSize = snap.classIds.size
  const tag = lowerNodeName(el.nodeName)
  const hitTag = snap.tagIds.get(tag)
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
  snap._tagId[insertPos] =
    hitTag !== undefined ? hitTag : internName(snap.tagIds, tag)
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
  writeLeafBloom(snap, insertPos, tag, rawId, rawClass, pBloomLo, pBloomHi)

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
  return prevSib >= 0
    ? snap.subtreeEnd[prevSib]!
    : nextSib >= 0
      ? nextSib
      : snap.subtreeEnd[parentIdx]!
}

export function spliceInsertElement(
  snap: SoaSnapshot,
  parentIdx: number,
  el: Element,
  budget: number,
  isAppend = false,
): number {
  if (getNodeDense(snap, el) !== undefined) {
    return 0
  }
  if (budget <= 0) {
    return -1
  }
  const hasChildren = snap.firstChildIdx[parentIdx]! >= 0
  const nextSib =
    isAppend && el.nextElementSibling === null
      ? -1
      : findSiblingDense(snap, el, false)
  const prevSib = hasChildren ? findSiblingDense(snap, el, true) : -1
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
  const oldLen = snap.nodes.length
  const k = collectTailSubtreeDirect(
    snap,
    el,
    parentIdx,
    prevSib,
    nextSib,
    pBloomLo,
    pBloomHi,
    budget,
  )
  if (k < 0) {
    return -1
  }
  registerInsertedNodes(snap, insertPos, k, true)
  extendTailAncestorSubtreeEnds(snap, parentIdx, oldLen + k)
  linkInsertedNode(snap, parentIdx, prevSib, nextSib, insertPos)
  finalizeSubtreeBuckets(
    snap,
    insertPos,
    k,
    oldLen,
    true,
    lastTailOverflowLists,
    snap.tagIds.size !== prevTagSize,
    snap.classIds.size !== prevClassSize,
  )
  return k
}

const shadowHelpers = {
  unlinkSiblingPointers,
  shrinkTailRemove,
  findSiblingDense,
  spliceInsertSingleLeaf,
  linkInsertedNode,
  finalizeSubtreeBuckets,
}

export function spliceInsertShadowRootElement(
  snap: SoaSnapshot,
  el: Element,
  budget: number,
  isAppend = false,
): number {
  return insertShadowRootTail(snap, el, budget, isAppend, shadowHelpers)
}

export { recomputeSubtreeBlooms }
