import { collectTailSubtreeDirect, lastTailOverflowLists } from '../collect.mts'
import { registerInsertedNodes } from '../shift.mts'
import { getNodeDense } from '../snapshot.mts'
import type { SoaSnapshot } from '../types.mts'

export interface ShadowSpliceHelpers {
  unlinkSiblingPointers: (
    snap: SoaSnapshot,
    parent: number,
    prevSib: number,
    nextSib: number,
  ) => void
  shrinkTailRemove: (
    snap: SoaSnapshot,
    d: number,
    end: number,
    oldLen: number,
    newLen: number,
    removed: number,
    parent: number,
    nextSib: number,
  ) => void
  findSiblingDense: (
    snap: SoaSnapshot,
    el: Element,
    backward: boolean,
  ) => number
  spliceInsertSingleLeaf: (
    snap: SoaSnapshot,
    parentIdx: number,
    el: Element,
    prevSib: number,
    nextSib: number,
    insertPos: number,
    pBloomLo: number,
    pBloomHi: number,
  ) => number
  linkInsertedNode: (
    snap: SoaSnapshot,
    adjParent: number,
    adjPrev: number,
    adjNext: number,
    insertPos: number,
  ) => void
  finalizeSubtreeBuckets: (
    snap: SoaSnapshot,
    insertPos: number,
    k: number,
    oldLen: number,
    isTail: boolean,
    overflowLists: Map<number, number[]> | null,
    newTagInterned: boolean,
    newClassInterned: boolean,
  ) => void
}

export function removeShadowRootTail(
  snap: SoaSnapshot,
  d: number,
  oldLen: number,
  maxAllowed: number,
  h: ShadowSpliceHelpers,
): number {
  if (
    !snap.isShadowRoot ||
    !snap.isDenseOrdered ||
    snap.rootChildCount <= 1 ||
    d === 0
  ) {
    return -1
  }
  const end = snap.subtreeEnd[d]!
  const removed = end - d
  if (removed <= 0 || removed > maxAllowed || end !== oldLen) {
    return -1
  }
  const newLen = oldLen - removed
  const prevSib = snap.prevSiblingIdx[d]!
  const nextSib = snap.nextSiblingIdx[d]!
  h.unlinkSiblingPointers(snap, -1, prevSib, nextSib)
  snap.rootChildCount--
  const nodeMap = snap.nodeToDense
  const added = snap._spliceNew
  if (nodeMap !== null) {
    for (let i = d; i < end; i++) {
      const el = snap.nodes[i]!
      nodeMap.delete(el)
      added?.delete(el)
    }
  }
  h.shrinkTailRemove(snap, d, end, oldLen, newLen, removed, -1, nextSib)
  return removed
}

export function insertShadowRootTail(
  snap: SoaSnapshot,
  el: Element,
  budget: number,
  isAppend: boolean,
  h: ShadowSpliceHelpers,
): number {
  if (!snap.isShadowRoot || !snap.isDenseOrdered) {
    return -1
  }
  if (getNodeDense(snap, el) !== undefined) {
    return 0
  }
  if (budget <= 0) {
    return -1
  }
  const nextSib =
    isAppend && el.nextElementSibling === null
      ? -1
      : h.findSiblingDense(snap, el, false)
  if (nextSib !== -1) {
    return -1
  }
  const prevSib = h.findSiblingDense(snap, el, true)
  const oldLen = snap.nodes.length
  if (prevSib < 0 || snap.subtreeEnd[prevSib] !== oldLen) {
    return -1
  }
  if (!el.firstElementChild) {
    return h.spliceInsertSingleLeaf(snap, -1, el, prevSib, -1, oldLen, 0, 0)
  }
  const prevTagSize = snap.tagIds.size
  const prevClassSize = snap.classIds.size
  const k = collectTailSubtreeDirect(snap, el, -1, prevSib, -1, 0, 0, budget)
  if (k < 0) {
    return -1
  }
  registerInsertedNodes(snap, oldLen, k, true)
  h.linkInsertedNode(snap, -1, prevSib, -1, oldLen)
  h.finalizeSubtreeBuckets(
    snap,
    oldLen,
    k,
    oldLen,
    true,
    lastTailOverflowLists,
    snap.tagIds.size !== prevTagSize,
    snap.classIds.size !== prevClassSize,
  )
  return k
}
