import type { SubtreeCollectResult } from './collect.mts'
import type { SoaSnapshot } from './types.mts'

const MAX_SPLICE_LOG = 8

export function refreshViews(snap: SoaSnapshot, newLen: number): void {
  snap.parentIdx = snap._parentIdx.subarray(0, newLen)
  snap.prevSiblingIdx = snap._prevSiblingIdx.subarray(0, newLen)
  snap.firstChildIdx = snap._firstChildIdx.subarray(0, newLen)
  snap.nextSiblingIdx = snap._nextSiblingIdx.subarray(0, newLen)
  snap.subtreeEnd = snap._subtreeEnd.subarray(0, newLen)
  snap.tagId = snap._tagId.subarray(0, newLen)
  snap.idId = snap._idId.subarray(0, newLen)
  snap.classBits = snap._classBits.subarray(0, newLen)
  snap.classBitsHi = snap._classBitsHi.subarray(0, newLen)
  snap.childIndex = snap._childIndex.subarray(0, newLen)
  snap.childCount = snap._childCount.subarray(0, newLen)
  if (snap.ancestorBloomReady) {
    snap.ancestorBloomLo = snap._bloomLo.subarray(0, newLen)
    snap.ancestorBloomHi = snap._bloomHi.subarray(0, newLen)
  }
}

export function copyWithinAll(
  snap: SoaSnapshot,
  dst: number,
  srcStart: number,
  srcEnd: number,
): void {
  snap._parentIdx.copyWithin(dst, srcStart, srcEnd)
  snap._prevSiblingIdx.copyWithin(dst, srcStart, srcEnd)
  snap._firstChildIdx.copyWithin(dst, srcStart, srcEnd)
  snap._nextSiblingIdx.copyWithin(dst, srcStart, srcEnd)
  snap._subtreeEnd.copyWithin(dst, srcStart, srcEnd)
  snap._tagId.copyWithin(dst, srcStart, srcEnd)
  snap._idId.copyWithin(dst, srcStart, srcEnd)
  snap._classBits.copyWithin(dst, srcStart, srcEnd)
  snap._classBitsHi.copyWithin(dst, srcStart, srcEnd)
  snap._childIndex.copyWithin(dst, srcStart, srcEnd)
  snap._childCount.copyWithin(dst, srcStart, srcEnd)
  if (snap.ancestorBloomReady) {
    snap._bloomLo.copyWithin(dst, srcStart, srcEnd)
    snap._bloomHi.copyWithin(dst, srcStart, srcEnd)
    snap._selfBloomLo.copyWithin(dst, srcStart, srcEnd)
    snap._selfBloomHi.copyWithin(dst, srcStart, srcEnd)
  }
}

export function shiftAllPointerCols(
  snap: SoaSnapshot,
  threshold: number,
  delta: number,
  skipStart: number,
  skipEnd: number,
): void {
  const {
    parentIdx,
    prevSiblingIdx,
    firstChildIdx,
    nextSiblingIdx,
    subtreeEnd,
  } = snap
  const len = parentIdx.length
  const shiftRange = (from: number, to: number): void => {
    for (let i = from; i < to; i++) {
      let v = parentIdx[i]!
      if (v >= threshold) {
        parentIdx[i] = v + delta
      }
      v = prevSiblingIdx[i]!
      if (v >= threshold) {
        prevSiblingIdx[i] = v + delta
      }
      v = firstChildIdx[i]!
      if (v >= threshold) {
        firstChildIdx[i] = v + delta
      }
      v = nextSiblingIdx[i]!
      if (v >= threshold) {
        nextSiblingIdx[i] = v + delta
      }
      v = subtreeEnd[i]!
      if (v >= threshold) {
        subtreeEnd[i] = v + delta
      }
    }
  }
  if (skipStart >= 0 && skipEnd > skipStart) {
    shiftRange(0, skipStart)
    shiftRange(skipEnd, len)
  } else {
    shiftRange(0, len)
  }
}

export function shiftSpliceNew(
  snap: SoaSnapshot,
  threshold: number,
  delta: number,
): void {
  const added = snap._spliceNew
  if (added === null || added.size === 0) {
    return
  }
  added.forEach((idx, el) => {
    if (idx >= threshold) {
      added.set(el, idx + delta)
    }
  })
}

export function recordMidSplice(
  snap: SoaSnapshot,
  pos: number,
  delta: number,
): void {
  if (snap.nodeToDense === null) {
    return
  }
  const count = snap._spliceCount
  if (count >= MAX_SPLICE_LOG) {
    snap.nodeToDense = null
    snap._spliceCount = 0
    snap._spliceNew = null
    return
  }
  snap._splicePos[count] = pos
  snap._spliceDelta[count] = delta
  snap._spliceCount = count + 1
}

export function registerInsertedNodes(
  snap: SoaSnapshot,
  insertPos: number,
  k: number,
  isTail: boolean,
): void {
  const nodeMap = snap.nodeToDense
  if (nodeMap === null) {
    return
  }
  const { nodes } = snap
  if (isTail && snap._spliceCount === 0) {
    for (let j = 0; j < k; j++) {
      nodeMap.set(nodes[insertPos + j]!, insertPos + j)
    }
    return
  }
  let added = snap._spliceNew
  if (added === null) {
    added = new snap.MapCtor<Element, number>()
    snap._spliceNew = added
  }
  for (let j = 0; j < k; j++) {
    added.set(nodes[insertPos + j]!, insertPos + j)
  }
}

export function copySubtreeCols(
  snap: SoaSnapshot,
  insertPos: number,
  sub: SubtreeCollectResult,
  k: number,
): void {
  const {
    _parentIdx,
    _prevSiblingIdx,
    _firstChildIdx,
    _nextSiblingIdx,
    _subtreeEnd,
    _tagId,
    _idId,
    _classBits,
    _classBitsHi,
    _childIndex,
    _childCount,
  } = snap
  for (let j = 0; j < k; j++) {
    const pos = insertPos + j
    _parentIdx[pos] = sub.parentArr[j]!
    _prevSiblingIdx[pos] = sub.prevSibArr[j]!
    _firstChildIdx[pos] = sub.firstChildArr[j]!
    _nextSiblingIdx[pos] = sub.nextSibArr[j]!
    _subtreeEnd[pos] = sub.subtreeArr[j]!
    _tagId[pos] = sub.tagArr[j]!
    _idId[pos] = sub.idArr[j]!
    _classBits[pos] = sub.classArr[j]!
    _classBitsHi[pos] = sub.classHiArr[j]!
    _childIndex[pos] = sub.childIdxArr[j]!
    _childCount[pos] = sub.childCntArr[j]!
  }
  if (snap.ancestorBloomReady) {
    const bLo = snap._bloomLo
    const bHi = snap._bloomHi
    const sLo = snap._selfBloomLo
    const sHi = snap._selfBloomHi
    const loVals = sub.bloomLoArr!
    const hiVals = sub.bloomHiArr!
    const selfLoVals = sub.selfLoArr!
    const selfHiVals = sub.selfHiArr!
    for (let j = 0; j < k; j++) {
      const pos = insertPos + j
      bLo[pos] = loVals[j]!
      bHi[pos] = hiVals[j]!
      sLo[pos] = selfLoVals[j]!
      sHi[pos] = selfHiVals[j]!
    }
  }
}
