import type { SubtreeCollectResult } from './collect.mts'
import { stampNodeSlot } from './root.mts'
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
  spineStart = -1,
): void {
  const {
    parentIdx,
    prevSiblingIdx,
    firstChildIdx,
    nextSiblingIdx,
    subtreeEnd,
  } = snap
  const len = snap.nodes.length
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
  if (spineStart >= 0) {
    // Only ancestors on the spine (< threshold) can hold pointers >= threshold.
    let anc = spineStart
    while (anc >= 0) {
      if (firstChildIdx[anc]! >= threshold) {
        firstChildIdx[anc] = firstChildIdx[anc]! + delta
      }
      if (nextSiblingIdx[anc]! >= threshold) {
        nextSiblingIdx[anc] = nextSiblingIdx[anc]! + delta
      }
      if (subtreeEnd[anc]! >= threshold) {
        subtreeEnd[anc] = subtreeEnd[anc]! + delta
      }
      anc = parentIdx[anc]!
    }
    const suffixStart = skipEnd > skipStart ? skipEnd : threshold
    shiftRange(suffixStart, len)
    return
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
  // Mid-tree dense array shifts invalidate packed NODE_SLOT_SYM indices on
  // shifted nodes; fall back to lazy WeakMap + splice-log replay.
  snap.useNodeSlot = false
  if (snap.nodeToDense === null) {
    return
  }
  const count = snap._spliceCount
  if (count > 0) {
    const lastIdx = count - 1
    const lastPos = snap._splicePos[lastIdx]!
    const lastDelta = snap._spliceDelta[lastIdx]!
    // Cancel opposing (+k, -k) or (-k, +k) splices at the same dense position
    // so repeated mid-tree insert/remove cycles never overflow the splice log
    // or trigger full WeakMap rebuilds.
    if (lastPos === pos && lastDelta === -delta) {
      snap._spliceCount = lastIdx
      if (lastIdx === 0 && snap._spliceNew !== null) {
        const nodeMap = snap.nodeToDense
        snap._spliceNew.forEach((idx, el) => {
          nodeMap.set(el, idx)
        })
        snap._spliceNew = null
      }
      return
    }
    if (lastPos === pos && lastDelta > 0 && delta > 0) {
      snap._spliceDelta[lastIdx] = lastDelta + delta
      return
    }
  }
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
  _isTail: boolean,
): void {
  const { nodes } = snap
  if (snap.useNodeSlot) {
    for (let j = 0; j < k; j++) {
      stampNodeSlot(snap, nodes[insertPos + j]!, insertPos + j)
    }
  }
  const nodeMap = snap.nodeToDense
  if (nodeMap === null) {
    return
  }
  if (snap._spliceCount === 0) {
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
