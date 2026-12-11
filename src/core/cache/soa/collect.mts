import { bloomTmpHi, bloomTmpLo, computeSelfBloomFromParts } from './bloom.mts'
import {
  internClassTokens,
  internName,
  lastInternClassHi,
  readClassString,
} from './buckets.mts'
import type { ClassInternState } from './buckets.mts'
import { lowerNodeName } from './snapshot.mts'
import { ensureBitsetCapacity } from './tail-buckets.mts'
import type { SoaSnapshot } from './types.mts'

export interface SubtreeCollectResult {
  nodes: Element[]
  parentArr: number[]
  prevSibArr: number[]
  firstChildArr: number[]
  nextSibArr: number[]
  subtreeArr: number[]
  tagArr: number[]
  idArr: number[]
  classArr: number[]
  classHiArr: number[]
  childIdxArr: number[]
  childCntArr: number[]
  bloomLoArr: number[] | null
  bloomHiArr: number[] | null
  selfLoArr: number[] | null
  selfHiArr: number[] | null
  overflowLists: Map<number, number[]> | null
}

function growInt32(
  src: Int32Array,
  curLen: number,
  nextCap: number,
): Int32Array {
  const next = new Int32Array(nextCap)
  if (curLen > 0) {
    next.set(src.subarray(0, curLen), 0)
  }
  return next
}

function growUint32(
  src: Uint32Array,
  curLen: number,
  nextCap: number,
): Uint32Array {
  const next = new Uint32Array(nextCap)
  if (curLen > 0) {
    next.set(src.subarray(0, curLen), 0)
  }
  return next
}

/**
 * Ensures the geometric backing TypedArrays of `snap` hold at least `needed`
 * elements, growing by 2× when reallocation is required.
 */
export function ensureSnapCapacity(snap: SoaSnapshot, needed: number): void {
  if (needed <= snap.capacity) {
    return
  }
  const nextCap = Math.max(needed, snap.capacity * 2, 64)
  const curLen = snap.nodes.length
  snap._parentIdx = growInt32(snap._parentIdx, curLen, nextCap)
  snap.parentIdx = snap._parentIdx
  snap._prevSiblingIdx = growInt32(snap._prevSiblingIdx, curLen, nextCap)
  snap.prevSiblingIdx = snap._prevSiblingIdx
  snap._firstChildIdx = growInt32(snap._firstChildIdx, curLen, nextCap)
  snap.firstChildIdx = snap._firstChildIdx
  snap._nextSiblingIdx = growInt32(snap._nextSiblingIdx, curLen, nextCap)
  snap.nextSiblingIdx = snap._nextSiblingIdx
  snap._subtreeEnd = growInt32(snap._subtreeEnd, curLen, nextCap)
  snap.subtreeEnd = snap._subtreeEnd
  snap._tagId = growInt32(snap._tagId, curLen, nextCap)
  snap.tagId = snap._tagId
  snap._idId = growInt32(snap._idId, curLen, nextCap)
  snap.idId = snap._idId
  snap._classBits = growInt32(snap._classBits, curLen, nextCap)
  snap.classBits = snap._classBits
  snap._classBitsHi = growInt32(snap._classBitsHi, curLen, nextCap)
  snap.classBitsHi = snap._classBitsHi
  snap._childIndex = growInt32(snap._childIndex, curLen, nextCap)
  snap.childIndex = snap._childIndex
  snap._childCount = growInt32(snap._childCount, curLen, nextCap)
  snap.childCount = snap._childCount
  if (snap.ancestorBloomReady) {
    snap._bloomLo = growUint32(snap._bloomLo, curLen, nextCap)
    snap._bloomHi = growUint32(snap._bloomHi, curLen, nextCap)
    snap._selfBloomLo = growUint32(snap._selfBloomLo, curLen, nextCap)
    snap._selfBloomHi = growUint32(snap._selfBloomHi, curLen, nextCap)
    snap.ancestorBloomLo = snap._bloomLo
    snap.ancestorBloomHi = snap._bloomHi
  }
  if (!snap.isDenseOrdered) {
    const nextEnter = new Float64Array(nextCap)
    nextEnter.set(snap.enterKey!.subarray(0, curLen), 0)
    snap.enterKey = nextEnter
    const nextExit = new Float64Array(nextCap)
    nextExit.set(snap.exitKey!.subarray(0, curLen), 0)
    snap.exitKey = nextExit
    const nextAlive = new Uint8Array(nextCap)
    nextAlive.set(snap.slotAlive!.subarray(0, curLen), 0)
    snap.slotAlive = nextAlive
  }
  ensureBitsetCapacity(snap, nextCap)
  snap.capacity = nextCap
}

function advanceSubtreeWalk(
  cur: Element,
  openStack: number[],
  sibsAtDepth: number[][],
  depthRef: { depth: number },
  nodes: Element[],
  subtreeArr: number[],
  insertPos: number,
): Element | null {
  let node = cur
  while (openStack.length > 0) {
    const sibling: Element | null = node.nextElementSibling
    if (sibling) {
      return sibling
    }
    sibsAtDepth[depthRef.depth]!.length = 0
    const finished = openStack.pop()!
    depthRef.depth--
    subtreeArr[finished] = insertPos + nodes.length
    node = nodes[finished]!
  }
  sibsAtDepth[0]!.length = 0
  return null
}

function recordNodeBloom(
  tag: string,
  rawId: string,
  rawClass: string,
  localIdx: number,
  pLocal: number,
  parentBloomLo: number,
  parentBloomHi: number,
  bloomLoArr: number[],
  bloomHiArr: number[],
  selfLoArr: number[],
  selfHiArr: number[],
): void {
  computeSelfBloomFromParts(tag, rawId, rawClass)
  selfLoArr[localIdx] = bloomTmpLo
  selfHiArr[localIdx] = bloomTmpHi
  bloomLoArr[localIdx] =
    pLocal >= 0
      ? (bloomLoArr[pLocal]! | selfLoArr[pLocal]!) >>> 0
      : parentBloomLo
  bloomHiArr[localIdx] =
    pLocal >= 0
      ? (bloomHiArr[pLocal]! | selfHiArr[pLocal]!) >>> 0
      : parentBloomHi
}

function linkCollectedSibling(
  sibsAtDepth: number[][],
  depth: number,
  localIdx: number,
  absIdx: number,
  insertPos: number,
  pLocal: number,
  prevSibArr: number[],
  nextSibArr: number[],
  firstChildArr: number[],
  childIdxArr: number[],
): void {
  const sibs = sibsAtDepth[depth] || (sibsAtDepth[depth] = [])
  const prevLocal = sibs.length > 0 ? sibs[sibs.length - 1]! : -1
  prevSibArr[localIdx] = prevLocal >= 0 ? insertPos + prevLocal : -1
  if (prevLocal >= 0) {
    nextSibArr[prevLocal] = absIdx
  } else if (pLocal >= 0) {
    firstChildArr[pLocal] = absIdx
  }
  sibs[sibs.length] = localIdx
  childIdxArr[localIdx] = sibs.length
}

/**
 * Walks the inserted element subtree rooted at `root` in preorder, collecting
 * parallel column arrays for splicing into `snap`.
 */
export function collectSubtreeElements(
  root: Element,
  parentIdx: number,
  insertPos: number,
  parentBloomLo: number,
  parentBloomHi: number,
  snap: SoaSnapshot,
  maxNodes: number,
): SubtreeCollectResult | null {
  const trackBloom = snap.ancestorBloomReady
  const nodes: Element[] = []
  const parentArr: number[] = []
  const prevSibArr: number[] = []
  const firstChildArr: number[] = []
  const nextSibArr: number[] = []
  const subtreeArr: number[] = []
  const tagArr: number[] = []
  const idArr: number[] = []
  const classArr: number[] = []
  const classHiArr: number[] = []
  const childIdxArr: number[] = []
  const childCntArr: number[] = []
  const bloomLoArr: number[] | null = trackBloom ? [] : null
  const bloomHiArr: number[] | null = trackBloom ? [] : null
  const selfLoArr: number[] | null = trackBloom ? [] : null
  const selfHiArr: number[] | null = trackBloom ? [] : null
  const classState: ClassInternState = {
    classIds: snap.classIds,
    overflowLists: null,
    MapCtor: snap.MapCtor,
    hasOverflow: false,
  }
  const openStack: number[] = []
  const sibsAtDepth: number[][] = [[]]
  const depthRef = { depth: 0 }
  let cur: Element | null = root

  while (cur) {
    if (nodes.length >= maxNodes) {
      return null
    }
    const localIdx = nodes.length
    const absIdx = insertPos + localIdx
    nodes[localIdx] = cur
    const pLocal = openStack.length > 0 ? openStack[openStack.length - 1]! : -1
    parentArr[localIdx] = pLocal >= 0 ? insertPos + pLocal : parentIdx
    firstChildArr[localIdx] = -1
    nextSibArr[localIdx] = -1
    childCntArr[localIdx] = 0
    if (pLocal >= 0) {
      childCntArr[pLocal] = childCntArr[pLocal]! + 1
    }
    const tag = lowerNodeName(cur.nodeName)
    tagArr[localIdx] = internName(snap.tagIds, tag)
    const rawId =
      typeof cur.id === 'string' ? cur.id : cur.getAttribute('id') || ''
    idArr[localIdx] = rawId ? internName(snap.idIds, rawId) : 0
    const rawClass = readClassString(cur)
    classArr[localIdx] = internClassTokens(classState, rawClass, absIdx)
    classHiArr[localIdx] = lastInternClassHi
    if (trackBloom) {
      recordNodeBloom(
        tag,
        rawId,
        rawClass,
        localIdx,
        pLocal,
        parentBloomLo,
        parentBloomHi,
        bloomLoArr!,
        bloomHiArr!,
        selfLoArr!,
        selfHiArr!,
      )
    }
    linkCollectedSibling(
      sibsAtDepth,
      depthRef.depth,
      localIdx,
      absIdx,
      insertPos,
      pLocal,
      prevSibArr,
      nextSibArr,
      firstChildArr,
      childIdxArr,
    )
    const firstChild: Element | null = cur.firstElementChild
    if (firstChild) {
      openStack[openStack.length] = localIdx
      depthRef.depth++
      cur = firstChild
      continue
    }
    subtreeArr[localIdx] = insertPos + nodes.length
    cur = advanceSubtreeWalk(
      cur,
      openStack,
      sibsAtDepth,
      depthRef,
      nodes,
      subtreeArr,
      insertPos,
    )
  }

  return {
    nodes,
    parentArr,
    prevSibArr,
    firstChildArr,
    nextSibArr,
    subtreeArr,
    tagArr,
    idArr,
    classArr,
    classHiArr,
    childIdxArr,
    childCntArr,
    bloomLoArr,
    bloomHiArr,
    selfLoArr,
    selfHiArr,
    overflowLists: classState.overflowLists,
  }
}
