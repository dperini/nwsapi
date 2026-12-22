import {
  clearInlineSlotIfMatch,
  decrementBitsetCountIfMatch,
  planByteCost,
  type EvictablePlan,
} from './evict.mts'
import {
  PLAN_FLAG_BUCKET_DIRTY,
  PLAN_FLAG_DEP_FORM,
  PLAN_FLAG_DEP_HAS_CHILD,
  PLAN_FLAG_DEP_HAS_SIB,
  PLAN_FLAG_DEP_POS_END,
  PLAN_FLAG_DEP_POS_START,
  PLAN_FLAG_DEP_SIB_COMB,
  PLAN_FLAG_DEP_UNKNOWN_CLASS,
  PLAN_FLAG_DEP_UNKNOWN_TAG,
  PLAN_FLAG_SPANS_NEED_REFRESH,
  PLAN_FLAG_SUBJ_CLASS_UNKNOWN,
  PLAN_FLAG_SUBJ_ID,
  PLAN_FLAG_SUBJ_TAG_UNKNOWN,
  PLAN_FLAG_SUBJ_WILDCARD,
} from './flags.mts'
import { clearPlanElemCaches, hasPlanElemCaches } from './euler.mts'
import {
  getPlanIndex,
  tombstonePlanEntry,
  visitOwnPlanEntries,
  visitSubjRangeEntries,
} from './plan-index.mts'
import type { PlanIndexEntry } from './plan-index.mts'
import type { SoaSnapshot } from '../types.mts'

const MIN_DELTA_SNAP_NODES = 32

function planHasStructuralEvictDep(
  snap: SoaSnapshot,
  p: EvictablePlan,
  isEuler: boolean,
): boolean {
  const f = p.flags
  if (
    (f & (PLAN_FLAG_DEP_POS_END | PLAN_FLAG_SUBJ_WILDCARD)) !== 0 ||
    ((f & PLAN_FLAG_DEP_FORM) !== 0 && snap.formFlags === null)
  ) {
    return true
  }
  if (
    isEuler &&
    (f & (PLAN_FLAG_DEP_POS_START | PLAN_FLAG_DEP_SIB_COMB)) !== 0
  ) {
    return true
  }
  return (
    (f & PLAN_FLAG_DEP_HAS_CHILD) !== 0 &&
    (isEuler || p.mode?.kind !== 'hasChild')
  )
}

function planAlwaysEvictsSplice(
  snap: SoaSnapshot,
  p: EvictablePlan,
  isEuler: boolean,
  newTagInterned: boolean,
  newClassInterned: boolean,
): -1 | 0 | 1 {
  if (planHasStructuralEvictDep(snap, p, isEuler)) {
    return 1
  }
  const f = p.flags
  if (
    (newTagInterned &&
      (f & (PLAN_FLAG_SUBJ_TAG_UNKNOWN | PLAN_FLAG_DEP_UNKNOWN_TAG)) !== 0) ||
    (newClassInterned &&
      (f & (PLAN_FLAG_SUBJ_CLASS_UNKNOWN | PLAN_FLAG_DEP_UNKNOWN_CLASS)) !== 0)
  ) {
    return 1
  }
  return (f & (PLAN_FLAG_SUBJ_TAG_UNKNOWN | PLAN_FLAG_SUBJ_CLASS_UNKNOWN)) !== 0
    ? -1
    : 0
}

function nodeMatchesSubjectFilter(
  snap: SoaSnapshot,
  p: EvictablePlan,
  d: number,
): boolean {
  const sTag = p.subjTagId ?? 0
  if (sTag > 0 && snap._tagId[d] !== sTag) {
    return false
  }
  if ((p.flags & PLAN_FLAG_SUBJ_ID) !== 0 && snap._idId[d] === 0) {
    return false
  }
  const sLo = p.subjClassLo ?? 0
  if (sLo !== 0 && (snap._classBits[d]! & sLo) !== sLo) {
    return false
  }
  const sHi = p.subjClassHi ?? 0
  return sHi === 0 || (snap._classBitsHi[d]! & sHi) === sHi
}

function hasTailAncestorsMatch(
  snap: SoaSnapshot,
  p: EvictablePlan,
  rootIdx: number,
): boolean {
  for (
    let anc = snap._parentIdx[rootIdx]!;
    anc >= 0;
    anc = snap._parentIdx[anc]!
  ) {
    if (nodeMatchesSubjectFilter(snap, p, anc)) {
      return true
    }
  }
  return false
}

const HAS_TAIL_DISALLOW_MASK =
  PLAN_FLAG_DEP_HAS_SIB |
  PLAN_FLAG_SUBJ_WILDCARD |
  PLAN_FLAG_SUBJ_TAG_UNKNOWN |
  PLAN_FLAG_SUBJ_CLASS_UNKNOWN

function canHasTailDelta(
  snap: SoaSnapshot,
  p: EvictablePlan,
  rootIdx: number,
): boolean {
  return (
    p.mode?.kind === 'hasChild' &&
    (p.flags & HAS_TAIL_DISALLOW_MASK) === 0 &&
    !hasTailAncestorsMatch(snap, p, rootIdx)
  )
}

function tailRangeCouldMatchPlan(
  snap: SoaSnapshot,
  p: EvictablePlan,
  startIdx: number,
  endIdx: number,
  newTagInterned: boolean,
  newClassInterned: boolean,
): boolean {
  const quick = planAlwaysEvictsSplice(
    snap,
    p,
    false,
    newTagInterned,
    newClassInterned,
  )
  if (quick !== 0) {
    return quick === 1
  }
  const f = p.flags
  if (
    (f & PLAN_FLAG_DEP_HAS_CHILD) !== 0 &&
    ((f & PLAN_FLAG_DEP_HAS_SIB) !== 0 ||
      hasTailAncestorsMatch(snap, p, startIdx))
  ) {
    return true
  }
  for (let d = startIdx; d < endIdx; d++) {
    if (nodeMatchesSubjectFilter(snap, p, d)) {
      return true
    }
  }
  return false
}

export function eulerSlotsCouldMatchPlan(
  snap: SoaSnapshot,
  p: EvictablePlan,
  slots: number[],
  newTagInterned: boolean,
  newClassInterned: boolean,
): boolean {
  const quick = planAlwaysEvictsSplice(
    snap,
    p,
    true,
    newTagInterned,
    newClassInterned,
  )
  if (quick !== 0) {
    return quick === 1
  }
  for (let i = 0, len = slots.length; i < len; i++) {
    if (nodeMatchesSubjectFilter(snap, p, slots[i]!)) {
      return true
    }
  }
  return false
}

function markRangeDirtyOrEvict(
  snap: SoaSnapshot,
  p: EvictablePlan,
  lo: number,
  hi: number,
  allowHasTail: boolean,
): boolean {
  const scope = p.combScope
  if (
    snap.nodes.length < MIN_DELTA_SNAP_NODES ||
    scope === undefined ||
    (scope === 2 && !allowHasTail)
  ) {
    return true
  }
  const prevLo = p.dirtyLo ?? 0
  const prevHi = p.dirtyHi ?? 0
  const nextLo = prevHi > prevLo ? Math.min(prevLo, lo) : lo
  const nextHi = prevHi > prevLo ? Math.max(prevHi, hi) : hi
  const span = nextHi - nextLo
  if (span <= 0 || span > snap.nodes.length >>> 1) {
    return true
  }
  p.dirtyLo = nextLo
  p.dirtyHi = nextHi
  if (p.mode?.kind === 'spanned') {
    p.flags |= PLAN_FLAG_SPANS_NEED_REFRESH
  }
  return false
}

function canDeltaMarkTailInsert(
  snap: SoaSnapshot,
  p: EvictablePlan,
  startIdx: number,
  endIdx: number,
  newTagInterned: boolean,
  newClassInterned: boolean,
): boolean {
  const f = p.flags
  if (
    (f & PLAN_FLAG_DEP_POS_END) !== 0 ||
    newTagInterned ||
    newClassInterned ||
    !p.matchedNodes ||
    ((f & PLAN_FLAG_DEP_FORM) !== 0 && snap.formFlags === null)
  ) {
    return false
  }
  const allowHasTail = (f & PLAN_FLAG_DEP_HAS_CHILD) !== 0
  if (allowHasTail && !canHasTailDelta(snap, p, startIdx)) {
    return false
  }
  return !markRangeDirtyOrEvict(snap, p, startIdx, endIdx, allowHasTail)
}

function clampDirtyRangeAtCut(p: EvictablePlan, removeStart: number): void {
  if ((p.dirtyHi ?? 0) <= removeStart) {
    return
  }
  if ((p.dirtyLo ?? 0) >= removeStart) {
    p.dirtyLo = 0
    p.dirtyHi = 0
  } else {
    p.dirtyHi = removeStart
  }
}

function canDeltaMarkTailRemove(
  snap: SoaSnapshot,
  p: EvictablePlan,
  removeStart: number,
): boolean {
  const f = p.flags
  if (
    (f & PLAN_FLAG_DEP_POS_END) !== 0 ||
    p.mode?.kind === 'empty' ||
    ((f & PLAN_FLAG_DEP_FORM) !== 0 && snap.formFlags === null)
  ) {
    return false
  }
  if (
    (f & PLAN_FLAG_DEP_HAS_CHILD) !== 0 &&
    !canHasTailDelta(snap, p, removeStart)
  ) {
    return false
  }
  clampDirtyRangeAtCut(p, removeStart)
  const prevCut = p.dirtyTailCut ?? -1
  p.dirtyTailCut = prevCut < 0 || removeStart < prevCut ? removeStart : prevCut
  p.flags |= PLAN_FLAG_BUCKET_DIRTY
  if (p.mode?.kind === 'spanned') {
    p.flags |= PLAN_FLAG_SPANS_NEED_REFRESH
  }
  return true
}

export function deletePlanEntry(
  snap: SoaSnapshot,
  plans: Map<string, unknown>,
  key: string,
  val: unknown,
  isElem: boolean,
): void {
  tombstonePlanEntry(val)
  snap.matchedDenseBytes = Math.max(
    0,
    snap.matchedDenseBytes - planByteCost(val),
  )
  decrementBitsetCountIfMatch(snap, val)
  plans.delete(key)
  clearInlineSlotIfMatch(snap, key, isElem)
}

function evictTailElemPlans(
  snap: SoaSnapshot,
  startIdx: number,
  endIdx: number,
  isInsert: boolean,
  newTagInterned: boolean,
  newClassInterned: boolean,
): void {
  const elemPlans = snap.elemPlans
  if (!elemPlans || elemPlans.size === 0) {
    return
  }
  elemPlans.forEach((val, key) => {
    if (!val || typeof val !== 'object') {
      return
    }
    if (
      isInsert &&
      !tailRangeCouldMatchPlan(
        snap,
        val as EvictablePlan,
        startIdx,
        endIdx,
        newTagInterned,
        newClassInterned,
      )
    ) {
      return
    }
    deletePlanEntry(snap, elemPlans, key, val, true)
  })
}

/**
 * Selectively evicts (or delta-marks on tail insert / tail-cuts on tail
 * remove) ONLY plans that could be affected by a tail append/remove of
 * `[startIdx, endIdx)`.
 */
export function evictPlansForTailSplice(
  snap: SoaSnapshot,
  startIdx: number,
  endIdx: number,
  isInsert: boolean,
  newTagInterned: boolean,
  newClassInterned: boolean,
): void {
  const idx = getPlanIndex(snap)
  if (
    idx !== null &&
    !newTagInterned &&
    !newClassInterned &&
    endIdx - startIdx <= 8
  ) {
    visitSubjRangeEntries(
      snap,
      idx,
      startIdx,
      endIdx,
      (entry: PlanIndexEntry) => {
        if (!isInsert && entry.isElem) {
          return
        }
        const p = entry.plan
        if (!tailRangeCouldMatchPlan(snap, p, startIdx, endIdx, false, false)) {
          if (!isInsert && hasPlanElemCaches(p)) {
            clearPlanElemCaches(snap, p)
          }
          return
        }
        if (
          !entry.isElem &&
          (isInsert
            ? canDeltaMarkTailInsert(snap, p, startIdx, endIdx, false, false)
            : canDeltaMarkTailRemove(snap, p, startIdx))
        ) {
          return
        }
        if (entry.isOwn) {
          tombstonePlanEntry(p)
          return
        }
        const plans = entry.isElem ? snap.elemPlans : snap.resolvedPlans
        if (plans) {
          deletePlanEntry(snap, plans, entry.key, p, entry.isElem)
        }
      },
      !isInsert,
    )
    if (!isInsert) {
      evictTailElemPlans(snap, startIdx, endIdx, false, false, false)
    }
    return
  }
  const resPlans = snap.resolvedPlans
  if (resPlans && resPlans.size > 0) {
    resPlans.forEach((val, key) => {
      if (!val || typeof val !== 'object') {
        return
      }
      const p = val as EvictablePlan
      if (
        !tailRangeCouldMatchPlan(
          snap,
          p,
          startIdx,
          endIdx,
          newTagInterned,
          newClassInterned,
        )
      ) {
        if (!isInsert && hasPlanElemCaches(p)) {
          clearPlanElemCaches(snap, p)
        }
        return
      }
      if (
        isInsert
          ? canDeltaMarkTailInsert(
              snap,
              p,
              startIdx,
              endIdx,
              newTagInterned,
              newClassInterned,
            )
          : canDeltaMarkTailRemove(snap, p, startIdx)
      ) {
        return
      }
      deletePlanEntry(snap, resPlans, key, val, false)
    })
  }
  if (idx !== null && idx.allOwn.length > 0) {
    visitOwnPlanEntries(idx, entry => {
      const p = entry.plan
      if (
        !tailRangeCouldMatchPlan(
          snap,
          p,
          startIdx,
          endIdx,
          newTagInterned,
          newClassInterned,
        )
      ) {
        if (!isInsert && hasPlanElemCaches(p)) {
          clearPlanElemCaches(snap, p)
        }
        return
      }
      if (
        !entry.isElem &&
        (isInsert
          ? canDeltaMarkTailInsert(
              snap,
              p,
              startIdx,
              endIdx,
              newTagInterned,
              newClassInterned,
            )
          : canDeltaMarkTailRemove(snap, p, startIdx))
      ) {
        return
      }
      tombstonePlanEntry(p)
    })
  }
  evictTailElemPlans(
    snap,
    startIdx,
    endIdx,
    isInsert,
    newTagInterned,
    newClassInterned,
  )
}

export { evictBitsetPlans, evictUnsafeEulerModes } from './evict.mts'
export { evictPlansForEulerEdit } from './slot-edit.mts'
