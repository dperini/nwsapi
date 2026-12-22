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
import { stampNodeSlot } from './root.mts'
import { asciiLower, lowerNodeName } from './snapshot.mts'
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

function copyColInto(
  dst: Int32Array,
  src: Int32Array,
  curLen: number,
): Int32Array {
  if (curLen > 0) {
    dst.set(src.subarray(0, curLen), 0)
  }
  return dst
}

function copyU32Into(
  dst: Uint32Array,
  src: Uint32Array,
  curLen: number,
): Uint32Array {
  if (curLen > 0) {
    dst.set(src.subarray(0, curLen), 0)
  }
  return dst
}

/**
 * Ensures the geometric backing TypedArrays of `snap` hold at least `needed`
 * elements, growing by 2× into a single contiguous `ArrayBuffer`.
 */
export function ensureSnapCapacity(snap: SoaSnapshot, needed: number): void {
  if (needed <= snap.capacity) {
    return
  }
  const nextCap = Math.max(needed, snap.capacity * 2, 64)
  const curLen = snap.nodes.length
  const stride = nextCap * 4
  const buf = new ArrayBuffer(stride * 11)
  snap._parentIdx = copyColInto(
    new Int32Array(buf, 0, nextCap),
    snap._parentIdx,
    curLen,
  )
  snap.parentIdx = snap._parentIdx
  snap._prevSiblingIdx = copyColInto(
    new Int32Array(buf, stride, nextCap),
    snap._prevSiblingIdx,
    curLen,
  )
  snap.prevSiblingIdx = snap._prevSiblingIdx
  snap._firstChildIdx = copyColInto(
    new Int32Array(buf, stride * 2, nextCap),
    snap._firstChildIdx,
    curLen,
  )
  snap.firstChildIdx = snap._firstChildIdx
  snap._nextSiblingIdx = copyColInto(
    new Int32Array(buf, stride * 3, nextCap),
    snap._nextSiblingIdx,
    curLen,
  )
  snap.nextSiblingIdx = snap._nextSiblingIdx
  snap._subtreeEnd = copyColInto(
    new Int32Array(buf, stride * 4, nextCap),
    snap._subtreeEnd,
    curLen,
  )
  snap.subtreeEnd = snap._subtreeEnd
  snap._tagId = copyColInto(
    new Int32Array(buf, stride * 5, nextCap),
    snap._tagId,
    curLen,
  )
  snap.tagId = snap._tagId
  snap._idId = copyColInto(
    new Int32Array(buf, stride * 6, nextCap),
    snap._idId,
    curLen,
  )
  snap.idId = snap._idId
  snap._classBits = copyColInto(
    new Int32Array(buf, stride * 7, nextCap),
    snap._classBits,
    curLen,
  )
  snap.classBits = snap._classBits
  snap._classBitsHi = copyColInto(
    new Int32Array(buf, stride * 8, nextCap),
    snap._classBitsHi,
    curLen,
  )
  snap.classBitsHi = snap._classBitsHi
  snap._childIndex = copyColInto(
    new Int32Array(buf, stride * 9, nextCap),
    snap._childIndex,
    curLen,
  )
  snap.childIndex = snap._childIndex
  snap._childCount = copyColInto(
    new Int32Array(buf, stride * 10, nextCap),
    snap._childCount,
    curLen,
  )
  snap.childCount = snap._childCount
  if (snap.ancestorBloomReady) {
    const bloomBuf = new ArrayBuffer(stride * 4)
    snap._bloomLo = copyU32Into(
      new Uint32Array(bloomBuf, 0, nextCap),
      snap._bloomLo,
      curLen,
    )
    snap._bloomHi = copyU32Into(
      new Uint32Array(bloomBuf, stride, nextCap),
      snap._bloomHi,
      curLen,
    )
    snap._selfBloomLo = copyU32Into(
      new Uint32Array(bloomBuf, stride * 2, nextCap),
      snap._selfBloomLo,
      curLen,
    )
    snap._selfBloomHi = copyU32Into(
      new Uint32Array(bloomBuf, stride * 3, nextCap),
      snap._selfBloomHi,
      curLen,
    )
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
  const raw = el.localName
  const hit = ids.get(raw)
  return hit !== undefined ? hit : internName(ids, asciiLower(raw))
}

function recordNodeTagAndNs(snap: SoaSnapshot, d: number, cur: Element): void {
  snap._tagId[d] = internTagFast(snap.tagIds, cur)
  if (!snap.hasForeignNs && cur.namespaceURI !== snap.rootNs) {
    snap.hasForeignNs = true
  }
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
    stampNodeSlot(snap, cur, d)
    const pAbs = openTop > 0 ? tailOpenStack[openTop - 1]! : parentIdx
    snap._parentIdx[d] = pAbs
    snap._firstChildIdx[d] = -1
    snap._nextSiblingIdx[d] = count === 1 ? nextSib : -1
    snap._childCount[d] = 0
    if (openTop > 0) {
      snap._childCount[pAbs] = snap._childCount[pAbs]! + 1
    }
    recordNodeTagAndNs(snap, d, cur)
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
