import {
  bloomTmpHi,
  bloomTmpLo,
  computeSelfBloomFromParts,
  writeSelfBloomFromTables,
} from '../bloom.mts'
import {
  internClassTokens,
  internName,
  lastInternClassHi,
  mergeOverflowInserts,
  OVERFLOW_CLASS_FLAG,
  readClassString,
  updateParentChildrenOnInsert,
} from '../buckets.mts'
import type { ClassInternState } from '../buckets.mts'
import { ensureSnapCapacity } from '../collect.mts'
import {
  compactEulerToDense,
  enterEulerMode,
  MAX_OUT_OF_ORDER_SLOTS,
} from './euler.mts'
import { patchBucketsForSlot } from './remove.mts'
import {
  evictPlansForEulerEdit,
  evictUnsafeEulerModes,
} from '../evict/splice.mts'
import { patchFormFlagsOnEulerSlots } from '../form.mts'
import { patchAttrIndexEulerInsert } from '../patch/euler.mts'
import { stampNodeSlot } from '../root.mts'
import { lowerNodeName } from '../snapshot.mts'
import type { SoaSnapshot } from '../types.mts'
export { eulerRemoveSubtree } from './remove.mts'

const SINGLE_SLOT_BUF = [0]

function allocStableSlot(snap: SoaSnapshot): number {
  const free = snap.freeSlots
  if (free.length > 0) {
    return free.pop()!
  }
  const slot = snap.nodes.length
  ensureSnapCapacity(snap, slot + 1)
  snap.nodes.length = slot + 1
  return slot
}

function recordOutOfOrderSlot(snap: SoaSnapshot, slot: number): void {
  const list = snap.outOfOrderSlots
  const enterKey = snap.enterKey!
  const key = enterKey[slot]!
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (enterKey[list[mid]!]! < key) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  list.splice(lo, 0, slot)
  if (!snap.hasOutOfOrder) {
    snap.hasOutOfOrder = true
    if (snap.bitsetPlanCount > 0) {
      evictUnsafeEulerModes(snap, true)
    }
  }
}

function linkEulerRoot(
  snap: SoaSnapshot,
  parentIdx: number,
  rootSlot: number,
  prevSib: number,
  nextSib: number,
): void {
  if (prevSib >= 0) {
    snap._nextSiblingIdx[prevSib] = rootSlot
  } else {
    snap._firstChildIdx[parentIdx] = rootSlot
  }
  if (nextSib >= 0) {
    snap._prevSiblingIdx[nextSib] = rootSlot
  }
  updateParentChildrenOnInsert(snap, parentIdx, rootSlot, prevSib, nextSib)
}

/**
 * O(1) mid-tree leaf insert in Stable-Slot Euler mode (ZERO memmoves, ZERO
 * pointer shifts, ZERO bucket-wide scans, ZERO WeakMap rebuilds).
 */
export function eulerInsertLeaf(
  snap: SoaSnapshot,
  parentIdx: number,
  el: Element,
  prevSib: number,
  nextSib: number,
  pBloomLo: number,
  pBloomHi: number,
): number {
  if (snap.isDenseOrdered) {
    enterEulerMode(snap)
  }
  let enterKey = snap.enterKey!
  let exitKey = snap.exitKey!
  const loKey = prevSib >= 0 ? exitKey[prevSib]! : enterKey[parentIdx]!
  const hiKey = nextSib >= 0 ? enterKey[nextSib]! : exitKey[parentIdx]!
  const step = (hiKey - loKey) / 3
  const enter = loKey + step
  const exit = loKey + step * 2
  if (!(loKey < enter && enter < exit && exit < hiKey)) {
    compactEulerToDense(snap)
    return -2
  }

  const slot = allocStableSlot(snap)
  enterKey = snap.enterKey!
  exitKey = snap.exitKey!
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

  snap.nodes[slot] = el
  stampNodeSlot(snap, el, slot)
  snap.slotAlive![slot] = 1
  snap.liveCount++
  enterKey[slot] = enter
  exitKey[slot] = exit
  snap._parentIdx[slot] = parentIdx
  snap._prevSiblingIdx[slot] = prevSib
  snap._firstChildIdx[slot] = -1
  snap._nextSiblingIdx[slot] = nextSib
  snap._subtreeEnd[slot] = slot + 1
  snap._tagId[slot] =
    hitTag !== undefined ? hitTag : internName(snap.tagIds, tag)
  snap._idId[slot] = rawId ? internName(snap.idIds, rawId) : 0
  snap._classBits[slot] = internClassTokens(classState, rawClass, slot)
  snap._classBitsHi[slot] = lastInternClassHi
  snap._childIndex[slot] = 1
  snap._childCount[slot] = 0

  if (snap.ancestorBloomReady) {
    if ((lastInternClassHi & OVERFLOW_CLASS_FLAG) !== 0) {
      computeSelfBloomFromParts(tag, rawId, rawClass)
      snap._selfBloomLo[slot] = bloomTmpLo
      snap._selfBloomHi[slot] = bloomTmpHi
    } else {
      writeSelfBloomFromTables(snap, slot)
    }
    snap._bloomLo[slot] = pBloomLo
    snap._bloomHi[slot] = pBloomHi
  }

  linkEulerRoot(snap, parentIdx, slot, prevSib, nextSib)
  snap.nodeToDense?.set(el, slot)
  mergeOverflowInserts(snap, classState.overflowLists)
  patchBucketsForSlot(snap, slot, true)
  SINGLE_SLOT_BUF[0] = slot
  patchAttrIndexEulerInsert(snap, SINGLE_SLOT_BUF)
  patchFormFlagsOnEulerSlots(snap, SINGLE_SLOT_BUF, true)
  recordOutOfOrderSlot(snap, slot)
  evictPlansForEulerEdit(
    snap,
    SINGLE_SLOT_BUF,
    true,
    snap.tagIds.size !== prevTagSize,
    snap.classIds.size !== prevClassSize,
  )
  if (snap.outOfOrderSlots.length > MAX_OUT_OF_ORDER_SLOTS) {
    compactEulerToDense(snap)
  }
  return 1
}

let eulerOpenStack = new Int32Array(64)
let eulerPrevSibStack = new Int32Array(64)
let eulerChildIdxStack = new Int32Array(64)

let eulerWalkCap = 64
let eulerLocalParent = new Int32Array(eulerWalkCap)
let eulerLocalPrev = new Int32Array(eulerWalkCap)
let eulerLocalFirst = new Int32Array(eulerWalkCap)
let eulerLocalNext = new Int32Array(eulerWalkCap)
let eulerLocalChildIdx = new Int32Array(eulerWalkCap)
let eulerLocalChildCnt = new Int32Array(eulerWalkCap)
let eulerEnterOrder = new Int32Array(eulerWalkCap)
let eulerExitOrder = new Int32Array(eulerWalkCap)
const eulerWalkElems: Element[] = []
let eulerWalkCount = 0
let eulerWalkEventTick = 0

function growEulerBuf(
  buf: ArrayBuffer,
  offset: number,
  cap: number,
  src: Int32Array,
): Int32Array<ArrayBuffer> {
  const next = new Int32Array(buf, offset, cap)
  next.set(src)
  return next
}

function ensureEulerWalkCap(needed: number): void {
  if (needed <= eulerWalkCap) {
    return
  }
  const nextCap = Math.max(needed, eulerWalkCap * 2)
  const s = nextCap * 4
  const buf = new ArrayBuffer(s * 8)
  eulerLocalParent = growEulerBuf(buf, 0, nextCap, eulerLocalParent)
  eulerLocalPrev = growEulerBuf(buf, s, nextCap, eulerLocalPrev)
  eulerLocalFirst = growEulerBuf(buf, s * 2, nextCap, eulerLocalFirst)
  eulerLocalNext = growEulerBuf(buf, s * 3, nextCap, eulerLocalNext)
  eulerLocalChildIdx = growEulerBuf(buf, s * 4, nextCap, eulerLocalChildIdx)
  eulerLocalChildCnt = growEulerBuf(buf, s * 5, nextCap, eulerLocalChildCnt)
  eulerEnterOrder = growEulerBuf(buf, s * 6, nextCap, eulerEnterOrder)
  eulerExitOrder = growEulerBuf(buf, s * 7, nextCap, eulerExitOrder)
  eulerWalkCap = nextCap
}

function ensureEulerDepth(depth: number): void {
  if (depth < eulerOpenStack.length) {
    return
  }
  const nextLen = Math.max(depth + 16, eulerOpenStack.length * 2)
  const nextOpen = new Int32Array(nextLen)
  nextOpen.set(eulerOpenStack)
  eulerOpenStack = nextOpen
  const nextPrev = new Int32Array(nextLen)
  nextPrev.set(eulerPrevSibStack)
  eulerPrevSibStack = nextPrev
  const nextCnt = new Int32Array(nextLen)
  nextCnt.set(eulerChildIdxStack)
  eulerChildIdxStack = nextCnt
}

function walkEulerSubtree(root: Element, budget: number): boolean {
  let count = 0
  let openLen = 0
  let depth = 0
  eulerPrevSibStack[0] = -1
  eulerChildIdxStack[0] = 0
  let cur: Element | null = root
  let eventTick = 0

  while (cur) {
    if (count >= budget) {
      eulerWalkElems.length = 0
      eulerWalkCount = 0
      return false
    }
    if (count >= eulerWalkCap) {
      ensureEulerWalkCap(count + 1)
    }
    const idx = count++
    eulerWalkElems[idx] = cur
    const pLocal = openLen > 0 ? eulerOpenStack[openLen - 1]! : -1
    eulerLocalParent[idx] = pLocal
    eulerLocalFirst[idx] = -1
    eulerLocalNext[idx] = -1
    eulerLocalChildCnt[idx] = 0
    if (pLocal >= 0) {
      eulerLocalChildCnt[pLocal] = eulerLocalChildCnt[pLocal]! + 1
    }
    const pv = eulerPrevSibStack[depth]!
    eulerLocalPrev[idx] = pv
    if (pv >= 0) {
      eulerLocalNext[pv] = idx
    } else if (pLocal >= 0) {
      eulerLocalFirst[pLocal] = idx
    }
    eulerPrevSibStack[depth] = idx
    const cIdx = (eulerChildIdxStack[depth] = eulerChildIdxStack[depth]! + 1)
    eulerLocalChildIdx[idx] = cIdx
    eulerEnterOrder[idx] = ++eventTick

    const fc: Element | null = cur.firstElementChild
    if (fc) {
      ensureEulerDepth(depth + 1)
      eulerOpenStack[openLen++] = idx
      depth++
      eulerPrevSibStack[depth] = -1
      eulerChildIdxStack[depth] = 0
      cur = fc
      continue
    }
    eulerExitOrder[idx] = ++eventTick
    let next: Element | null = null
    while (openLen > 0) {
      const sibling: Element | null = cur.nextElementSibling
      if (sibling) {
        next = sibling
        break
      }
      const fin = eulerOpenStack[--openLen]!
      depth--
      eulerExitOrder[fin] = ++eventTick
      cur = eulerWalkElems[fin]!
    }
    cur = next
  }

  eulerWalkCount = count
  eulerWalkEventTick = eventTick
  return true
}

function hasValidEulerStep(
  loKey: number,
  hiKey: number,
  eventTick: number,
  step: number,
): boolean {
  if (!(step > 0 && loKey + step > loKey && loKey + eventTick * step < hiKey)) {
    return false
  }
  for (let t = 1; t <= eventTick; t++) {
    if (!(loKey + (t - 1) * step < loKey + t * step)) {
      return false
    }
  }
  return true
}

function writeEulerSlotBloom(
  snap: SoaSnapshot,
  slot: number,
  tag: string,
  rawId: string,
  rawClass: string,
  parentSlot: number,
  pBloomLo: number,
  pBloomHi: number,
): void {
  computeSelfBloomFromParts(tag, rawId, rawClass)
  snap._selfBloomLo[slot] = bloomTmpLo
  snap._selfBloomHi[slot] = bloomTmpHi
  snap._bloomLo[slot] =
    parentSlot >= 0
      ? (snap._bloomLo[parentSlot]! | snap._selfBloomLo[parentSlot]!) >>> 0
      : pBloomLo
  snap._bloomHi[slot] =
    parentSlot >= 0
      ? (snap._bloomHi[parentSlot]! | snap._selfBloomHi[parentSlot]!) >>> 0
      : pBloomHi
}

function populateEulerSubtreeSlots(
  snap: SoaSnapshot,
  k: number,
  slots: number[],
  parentIdx: number,
  prevSib: number,
  nextSib: number,
  loKey: number,
  step: number,
  pBloomLo: number,
  pBloomHi: number,
  classState: ClassInternState,
): void {
  const enterKey = snap.enterKey!
  const exitKey = snap.exitKey!
  const slotAlive = snap.slotAlive!
  const trackBloom = snap.ancestorBloomReady
  for (let i = 0; i < k; i++) {
    const slot = slots[i]!
    const el = eulerWalkElems[i]!
    const pLocal = eulerLocalParent[i]!
    const tag = lowerNodeName(el.nodeName)
    const rawId =
      typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
    const rawClass = readClassString(el)

    snap.nodes[slot] = el
    stampNodeSlot(snap, el, slot)
    slotAlive[slot] = 1
    snap.liveCount++
    enterKey[slot] = loKey + eulerEnterOrder[i]! * step
    exitKey[slot] = loKey + eulerExitOrder[i]! * step
    const pSlot = pLocal >= 0 ? slots[pLocal]! : -1
    snap._parentIdx[slot] = pSlot >= 0 ? pSlot : parentIdx
    const lp = eulerLocalPrev[i]!
    const lf = eulerLocalFirst[i]!
    const ln = eulerLocalNext[i]!
    snap._prevSiblingIdx[slot] = i === 0 ? prevSib : lp >= 0 ? slots[lp]! : -1
    snap._firstChildIdx[slot] = lf >= 0 ? slots[lf]! : -1
    snap._nextSiblingIdx[slot] = i === 0 ? nextSib : ln >= 0 ? slots[ln]! : -1
    snap._subtreeEnd[slot] = slot + 1
    snap._tagId[slot] = internName(snap.tagIds, tag)
    snap._idId[slot] = rawId ? internName(snap.idIds, rawId) : 0
    snap._classBits[slot] = internClassTokens(classState, rawClass, slot)
    snap._classBitsHi[slot] = lastInternClassHi
    snap._childIndex[slot] = eulerLocalChildIdx[i]!
    snap._childCount[slot] = eulerLocalChildCnt[i]!
    if (trackBloom) {
      writeEulerSlotBloom(
        snap,
        slot,
        tag,
        rawId,
        rawClass,
        pSlot,
        pBloomLo,
        pBloomHi,
      )
    }
    snap.nodeToDense?.set(el, slot)
  }
  eulerWalkElems.length = 0
}

/**
 * Multi-node mid-tree subtree insert in Stable-Slot Euler mode.
 */
export function eulerInsertSubtree(
  snap: SoaSnapshot,
  parentIdx: number,
  root: Element,
  prevSib: number,
  nextSib: number,
  pBloomLo: number,
  pBloomHi: number,
  budget: number,
): number {
  if (snap.isDenseOrdered) {
    enterEulerMode(snap)
  }
  if (!walkEulerSubtree(root, budget)) {
    return -1
  }
  const k = eulerWalkCount
  const eventTick = eulerWalkEventTick
  const loKey =
    prevSib >= 0 ? snap.exitKey![prevSib]! : snap.enterKey![parentIdx]!
  const hiKey =
    nextSib >= 0 ? snap.enterKey![nextSib]! : snap.exitKey![parentIdx]!
  const step = (hiKey - loKey) / (eventTick + 1)
  if (!hasValidEulerStep(loKey, hiKey, eventTick, step)) {
    eulerWalkElems.length = 0
    compactEulerToDense(snap)
    return -2
  }
  const slots: number[] = []
  for (let i = 0; i < k; i++) {
    slots[i] = allocStableSlot(snap)
  }
  const prevTagSize = snap.tagIds.size
  const prevClassSize = snap.classIds.size
  const classState: ClassInternState = {
    classIds: snap.classIds,
    overflowLists: null,
    MapCtor: snap.MapCtor,
    hasOverflow: false,
  }
  populateEulerSubtreeSlots(
    snap,
    k,
    slots,
    parentIdx,
    prevSib,
    nextSib,
    loKey,
    step,
    pBloomLo,
    pBloomHi,
    classState,
  )
  linkEulerRoot(snap, parentIdx, slots[0]!, prevSib, nextSib)
  mergeOverflowInserts(snap, classState.overflowLists)
  for (let i = 0; i < k; i++) {
    patchBucketsForSlot(snap, slots[i]!, true)
    recordOutOfOrderSlot(snap, slots[i]!)
  }
  patchAttrIndexEulerInsert(snap, slots)
  patchFormFlagsOnEulerSlots(snap, slots, true)
  evictPlansForEulerEdit(
    snap,
    slots,
    true,
    snap.tagIds.size !== prevTagSize,
    snap.classIds.size !== prevClassSize,
  )
  if (snap.outOfOrderSlots.length > MAX_OUT_OF_ORDER_SLOTS) {
    compactEulerToDense(snap)
  }
  return k
}
