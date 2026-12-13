import {
  bloomTmpHi,
  bloomTmpLo,
  computeSelfBloomFromParts,
  writeSelfBloomFromTables,
} from './bloom.mts'
import {
  internClassTokens,
  internName,
  lastInternClassHi,
  OVERFLOW_CLASS_FLAG,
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
  if (snap.formFlags !== null && snap.formFlags.length < nextCap) {
    const nextForm = new Uint8Array(nextCap)
    nextForm.set(
      snap.formFlags.subarray(0, Math.min(curLen, snap.formFlags.length)),
      0,
    )
    snap.formFlags = nextForm
  }
  ensureBitsetCapacity(snap, nextCap)
  snap.capacity = nextCap
}

let tailOpenStack = new Int32Array(64)
let tailPrevSibStack = new Int32Array(64)
let tailChildCntStack = new Int32Array(64)

function ensureTailDepthStacks(depth: number): void {
  if (depth < tailOpenStack.length) {
    return
  }
  const nextLen = Math.max(depth + 16, tailOpenStack.length * 2)
  const nextOpen = new Int32Array(nextLen)
  nextOpen.set(tailOpenStack)
  tailOpenStack = nextOpen
  const nextPrev = new Int32Array(nextLen)
  nextPrev.set(tailPrevSibStack)
  tailPrevSibStack = nextPrev
  const nextCnt = new Int32Array(nextLen)
  nextCnt.set(tailChildCntStack)
  tailChildCntStack = nextCnt
}

function internTagFast(ids: Map<string, number>, el: Element): number {
  const tag = lowerNodeName(el.nodeName)
  const hit = ids.get(tag)
  return hit !== undefined ? hit : internName(ids, tag)
}

export let lastTailOverflowLists: Map<number, number[]> | null = null

function writeTailNodeBloom(
  snap: SoaSnapshot,
  cur: Element,
  d: number,
  rawId: string,
  rawClass: string,
  openTop: number,
  pAbs: number,
  parentBloomLo: number,
  parentBloomHi: number,
): void {
  if ((lastInternClassHi & OVERFLOW_CLASS_FLAG) !== 0) {
    computeSelfBloomFromParts(lowerNodeName(cur.nodeName), rawId, rawClass)
    snap._selfBloomLo[d] = bloomTmpLo
    snap._selfBloomHi[d] = bloomTmpHi
  } else {
    writeSelfBloomFromTables(snap, d)
  }
  if (openTop > 0) {
    snap._bloomLo[d] = (snap._bloomLo[pAbs]! | snap._selfBloomLo[pAbs]!) >>> 0
    snap._bloomHi[d] = (snap._bloomHi[pAbs]! | snap._selfBloomHi[pAbs]!) >>> 0
  } else {
    snap._bloomLo[d] = parentBloomLo
    snap._bloomHi[d] = parentBloomHi
  }
}

function linkTailChildSibling(
  snap: SoaSnapshot,
  d: number,
  depth: number,
  pAbs: number,
): void {
  const prev = tailPrevSibStack[depth]!
  snap._prevSiblingIdx[d] = prev
  if (prev >= 0) {
    snap._nextSiblingIdx[prev] = d
  } else {
    snap._firstChildIdx[pAbs] = d
  }
  tailPrevSibStack[depth] = d
  const sibNum = tailChildCntStack[depth]! + 1
  tailChildCntStack[depth] = sibNum
  snap._childIndex[d] = sibNum
}

/**
 * Direct-write tail subtree collector: writes preorder columns straight into
 * `snap`'s backing arrays using flat `Int32Array(64)` depth stacks and cached
 * token Bloom tables (ZERO intermediate JS arrays, ZERO FNV re-hashing).
 * Returns inserted node count `k`, or `-1` if `maxNodes` is exceeded.
 */
export function collectTailSubtreeDirect(
  snap: SoaSnapshot,
  root: Element,
  parentIdx: number,
  prevSib: number,
  nextSib: number,
  parentBloomLo: number,
  parentBloomHi: number,
  maxNodes: number,
): number {
  const oldLen = snap.nodes.length
  const trackBloom = snap.ancestorBloomReady
  const classState: ClassInternState = {
    classIds: snap.classIds,
    overflowLists: null,
    MapCtor: snap.MapCtor,
    hasOverflow: false,
  }
  tailPrevSibStack[0] = -1
  tailChildCntStack[0] = 0
  let openTop = 0
  let depth = 0
  let count = 0
  let cur: Element | null = root

  while (cur) {
    if (count >= maxNodes) {
      snap.nodes.length = oldLen
      lastTailOverflowLists = null
      return -1
    }
    const d = oldLen + count
    if (d >= snap.capacity) {
      ensureSnapCapacity(snap, d + 1)
    }
    count++
    snap.nodes[d] = cur
    const pAbs = openTop > 0 ? tailOpenStack[openTop - 1]! : parentIdx
    snap._parentIdx[d] = pAbs
    snap._firstChildIdx[d] = -1
    snap._nextSiblingIdx[d] = count === 1 ? nextSib : -1
    snap._childCount[d] = 0
    if (openTop > 0) {
      snap._childCount[pAbs] = snap._childCount[pAbs]! + 1
    }
    snap._tagId[d] = internTagFast(snap.tagIds, cur)
    const rawId =
      typeof cur.id === 'string' ? cur.id : cur.getAttribute('id') || ''
    snap._idId[d] = rawId ? internName(snap.idIds, rawId) : 0
    const rawClass = readClassString(cur)
    snap._classBits[d] = internClassTokens(classState, rawClass, d)
    snap._classBitsHi[d] = lastInternClassHi
    if (trackBloom) {
      writeTailNodeBloom(
        snap,
        cur,
        d,
        rawId,
        rawClass,
        openTop,
        pAbs,
        parentBloomLo,
        parentBloomHi,
      )
    }
    if (count === 1) {
      snap._prevSiblingIdx[d] = prevSib
      snap._childIndex[d] = 1
    } else {
      linkTailChildSibling(snap, d, depth, pAbs)
    }
    const firstChild: Element | null = cur.firstElementChild
    if (firstChild) {
      depth++
      ensureTailDepthStacks(depth)
      tailOpenStack[openTop++] = d
      tailPrevSibStack[depth] = -1
      tailChildCntStack[depth] = 0
      cur = firstChild
      continue
    }
    snap._subtreeEnd[d] = oldLen + count
    let next: Element | null = null
    while (openTop > 0) {
      const sibling: Element | null = cur.nextElementSibling
      if (sibling) {
        next = sibling
        break
      }
      const finished = tailOpenStack[--openTop]!
      depth--
      snap._subtreeEnd[finished] = oldLen + count
      cur = snap.nodes[finished]!
    }
    cur = next
  }

  snap.liveCount = oldLen + count
  lastTailOverflowLists = classState.overflowLists
  return count
}
