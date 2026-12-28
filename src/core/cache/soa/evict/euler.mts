import { lowerBoundByEnterKey } from '../euler/euler.mts'
import { getNodeDense } from '../snapshot.mts'
import type { EvictablePlan } from './evict.mts'
import {
  PLAN_FLAG_BUCKET_DIRTY,
  PLAN_FLAG_DEP_FORM,
  PLAN_FLAG_DEP_HAS_CHILD,
  PLAN_FLAG_DEP_POS_END,
  PLAN_FLAG_DEP_POS_START,
  PLAN_FLAG_DEP_SIB_COMB,
  PLAN_FLAG_MATCHED_SHARED,
} from './flags.mts'
import type { SoaSnapshot } from '../types.mts'

const EULER_SINGLE_DISALLOW_MASK =
  PLAN_FLAG_DEP_POS_START |
  PLAN_FLAG_DEP_POS_END |
  PLAN_FLAG_DEP_HAS_CHILD |
  PLAN_FLAG_DEP_SIB_COMB

const MIN_DELTA_SNAP_NODES = 32
const EMPTY_NODES: Element[] = []
const EMPTY_INT32 = new Int32Array(0)

export function clearPlanElemCaches(snap: SoaSnapshot, p: EvictablePlan): void {
  if (p.elemCache !== null && p.elemCache !== undefined) {
    let freed = 0
    p.elemCache.forEach(list => {
      freed += list.length * 8
    })
    if (freed > 0) {
      snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes - freed)
    }
    p.elemCache = null
  }
  p.lastElemCtx = null
  p.lastElemNodes = null
  p.elemFirstCache = null
  p.lastElemFirstCtx = null
  p.lastElemFirstNode = undefined
}

export function hasPlanElemCaches(p: EvictablePlan): boolean {
  return (
    p.elemCache !== null ||
    p.lastElemCtx !== null ||
    p.elemFirstCache !== null ||
    p.lastElemFirstCtx !== null
  )
}

function canDeltaEulerSingle(
  snap: SoaSnapshot,
  p: EvictablePlan,
  newTagInterned: boolean,
  newClassInterned: boolean,
): boolean {
  if (
    snap.liveCount < MIN_DELTA_SNAP_NODES ||
    p.combScope !== 0 ||
    newTagInterned ||
    newClassInterned ||
    p.mode?.kind === 'empty' ||
    p.dirtyEulerSlots != null
  ) {
    return false
  }
  const f = p.flags
  return (
    (f & EULER_SINGLE_DISALLOW_MASK) === 0 &&
    ((f & PLAN_FLAG_DEP_FORM) === 0 || snap.formFlags !== null)
  )
}

export function tryEulerSingleInsertDelta(
  snap: SoaSnapshot,
  p: EvictablePlan,
  slot: number,
  newTagInterned: boolean,
  newClassInterned: boolean,
): boolean {
  if (
    !canDeltaEulerSingle(snap, p, newTagInterned, newClassInterned) ||
    p.matchedNodes === null ||
    p.matchedNodes === undefined
  ) {
    return false
  }
  const prevLo = p.dirtyLo ?? 0
  const prevHi = p.dirtyHi ?? 0
  if (prevHi > prevLo && prevLo !== slot) {
    return false
  }
  p.dirtyLo = slot
  p.dirtyHi = slot + 1
  p.flags |= PLAN_FLAG_BUCKET_DIRTY
  return true
}

function findEulerNodePos(
  snap: SoaSnapshot,
  matchedNodes: Element[],
  dense: Int32Array | null | undefined,
  enterKey: Float64Array,
  slot: number,
): number {
  const key = enterKey[slot]!
  if (
    dense !== null &&
    dense !== undefined &&
    dense.length === matchedNodes.length
  ) {
    return lowerBoundByEnterKey(dense, enterKey, key, false)
  }
  let lo = 0
  let hi = matchedNodes.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const d = getNodeDense(snap, matchedNodes[mid]!)
    if (d === undefined || enterKey[d]! < key) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

function removeMatchedAtPos(
  snap: SoaSnapshot,
  p: EvictablePlan,
  matchedNodes: Element[],
  dense: Int32Array | null | undefined,
  pos: number,
): void {
  const oldLen = matchedNodes.length
  if (oldLen === 1) {
    p.matchedNodes = EMPTY_NODES
    p.flags &= ~PLAN_FLAG_MATCHED_SHARED
    p.firstNode = null
  } else if ((p.flags & PLAN_FLAG_MATCHED_SHARED) === 0) {
    for (let i = pos + 1; i < oldLen; i++) {
      matchedNodes[i - 1] = matchedNodes[i]!
    }
    matchedNodes.length = oldLen - 1
    p.firstNode = matchedNodes[0]!
  } else {
    const next: Element[] = []
    for (let i = 0; i < pos; i++) {
      next[i] = matchedNodes[i]!
    }
    for (let i = pos + 1; i < oldLen; i++) {
      next[i - 1] = matchedNodes[i]!
    }
    p.matchedNodes = next
    p.flags &= ~PLAN_FLAG_MATCHED_SHARED
    p.firstNode = next[0]!
  }
  snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes - 8)
  if (dense !== null && dense !== undefined && dense.length === oldLen) {
    const nextLen = oldLen - 1
    if (nextLen === 0) {
      p.matchedDense = EMPTY_INT32
    } else {
      if (pos + 1 < oldLen) {
        dense.copyWithin(pos, pos + 1, oldLen)
      }
      p.matchedDense = dense.subarray(0, nextLen)
    }
    snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes - 4)
  }
}

export function tryEulerSingleRemoveDelta(
  snap: SoaSnapshot,
  p: EvictablePlan,
  slot: number,
): boolean {
  if (!canDeltaEulerSingle(snap, p, false, false)) {
    return false
  }
  const prevLo = p.dirtyLo ?? 0
  const prevHi = p.dirtyHi ?? 0
  if (prevHi > prevLo) {
    if (prevLo !== slot || prevHi !== slot + 1) {
      return false
    }
    p.dirtyLo = 0
    p.dirtyHi = 0
    p.flags |= PLAN_FLAG_BUCKET_DIRTY
    if (hasPlanElemCaches(p)) {
      clearPlanElemCaches(snap, p)
    }
    return true
  }
  const matchedNodes = p.matchedNodes
  if (matchedNodes === null || matchedNodes === undefined) {
    p.firstNode = undefined
  } else if (matchedNodes.length > 0) {
    const pos = findEulerNodePos(
      snap,
      matchedNodes,
      p.matchedDense,
      snap.enterKey!,
      slot,
    )
    if (pos < matchedNodes.length && matchedNodes[pos] === snap.nodes[slot]) {
      removeMatchedAtPos(snap, p, matchedNodes, p.matchedDense, pos)
    }
  }
  p.flags |= PLAN_FLAG_BUCKET_DIRTY
  if (hasPlanElemCaches(p)) {
    clearPlanElemCaches(snap, p)
  }
  return true
}
