import {
  clearInlineSlotIfMatch,
  decrementBitsetCountIfMatch,
  planByteCost,
} from './evict.mts'
import type { EvictablePlan } from './evict.mts'
import {
  clearPlanElemCaches,
  hasPlanElemCaches,
  tryEulerSingleInsertDelta,
  tryEulerSingleRemoveDelta,
} from './euler.mts'
import type { SoaSnapshot } from '../types.mts'

const MAX_DELTA_RANGE = 64
const MIN_DELTA_SNAP_NODES = 32

function planHasStructuralEvictDep(
  snap: SoaSnapshot,
  p: EvictablePlan,
  isEuler: boolean,
): boolean {
  if (p.depPosEnd || p.subjWildcard || (p.depForm && snap.formFlags === null)) {
    return true
  }
  if (isEuler && (p.depPosStart || p.depSibComb)) {
    return true
  }
  return Boolean(p.depHasChild && (isEuler || p.mode?.kind !== 'hasChild'))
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
  if (
    (newTagInterned && (p.subjTagUnknown || p.depUnknownTag)) ||
    (newClassInterned && (p.subjClassUnknown || p.depUnknownClass))
  ) {
    return 1
  }
  return p.subjTagUnknown || p.subjClassUnknown ? -1 : 0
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
  if (p.subjId && snap._idId[d] === 0) {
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
  let anc = snap._parentIdx[rootIdx]!
  while (anc >= 0) {
    if (nodeMatchesSubjectFilter(snap, p, anc)) {
      return true
    }
    anc = snap._parentIdx[anc]!
  }
  return false
}

function canHasTailDelta(
  snap: SoaSnapshot,
  p: EvictablePlan,
  rootIdx: number,
): boolean {
  if (
    p.mode?.kind !== 'hasChild' ||
    p.depHasSib ||
    p.subjWildcard ||
    p.subjTagUnknown ||
    p.subjClassUnknown
  ) {
    return false
  }
  return !hasTailAncestorsMatch(snap, p, rootIdx)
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
  if (
    p.depHasChild &&
    (p.depHasSib || hasTailAncestorsMatch(snap, p, startIdx))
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

function eulerSlotsCouldMatchPlan(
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
  if (span <= 0 || span > MAX_DELTA_RANGE || span > snap.nodes.length >>> 1) {
    return true
  }
  p.dirtyLo = nextLo
  p.dirtyHi = nextHi
  if (p.mode?.kind === 'spanned') {
    p.spansNeedRefresh = true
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
  if (
    p.depPosEnd ||
    newTagInterned ||
    newClassInterned ||
    !p.matchedNodes ||
    (p.depForm && snap.formFlags === null)
  ) {
    return false
  }
  const allowHasTail = Boolean(p.depHasChild)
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
  if (
    p.depPosEnd ||
    p.mode?.kind === 'empty' ||
    (p.depForm && snap.formFlags === null)
  ) {
    return false
  }
  if (p.depHasChild && !canHasTailDelta(snap, p, removeStart)) {
    return false
  }
  clampDirtyRangeAtCut(p, removeStart)
  const prevCut = p.dirtyTailCut ?? -1
  p.dirtyTailCut = prevCut < 0 || removeStart < prevCut ? removeStart : prevCut
  p.bucketDirty = true
  if (p.mode?.kind === 'spanned') {
    p.spansNeedRefresh = true
  }
  return true
}

function deletePlanEntry(
  snap: SoaSnapshot,
  plans: Map<string, unknown>,
  key: string,
  val: unknown,
  isElem: boolean,
): void {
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
  evictTailElemPlans(
    snap,
    startIdx,
    endIdx,
    isInsert,
    newTagInterned,
    newClassInterned,
  )
}

function evictUnsafeMap(
  snap: SoaSnapshot,
  plans: Map<string, unknown> | null,
  isElem: boolean,
  includeSpanned: boolean,
  includeBitset: boolean,
): void {
  if (!plans || plans.size === 0) {
    return
  }
  plans.forEach((val, key) => {
    if (!val || typeof val !== 'object') {
      return
    }
    const kind = (val as EvictablePlan).mode?.kind
    if (
      (includeSpanned && kind === 'spanned') ||
      (includeBitset && (kind === 'bitset' || kind === 'bitsetUnion'))
    ) {
      deletePlanEntry(snap, plans, key, val, isElem)
    }
  })
}

/**
 * Evicts plans whose execution mode assumes dense preorder (`spanned` on
 * entering Euler mode, `bitset`/`bitsetUnion` once out-of-order slots exist).
 */
export function evictUnsafeEulerModes(
  snap: SoaSnapshot,
  includeBitset: boolean,
): void {
  evictUnsafeMap(snap, snap.resolvedPlans, false, true, includeBitset)
  evictUnsafeMap(snap, snap.elemPlans, true, true, includeBitset)
}

/**
 * Evicts `bitset` and `bitsetUnion` plans whose cached `Uint32Array` slices
 * were replaced when backing bitset buffers grew.
 */
export function evictBitsetPlans(snap: SoaSnapshot): void {
  evictUnsafeMap(snap, snap.resolvedPlans, false, false, true)
  evictUnsafeMap(snap, snap.elemPlans, true, false, true)
}

function evictEulerElemPlans(
  snap: SoaSnapshot,
  slots: number[],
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
      !eulerSlotsCouldMatchPlan(
        snap,
        val as EvictablePlan,
        slots,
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
 * Selectively evicts (or delta-patches single-slot leaf edits) ONLY cached
 * plans that can be affected by an Euler-mode mid-tree insert or remove of
 * `slots`.
 */
export function evictPlansForEulerEdit(
  snap: SoaSnapshot,
  slots: number[],
  isInsert: boolean,
  newTagInterned: boolean,
  newClassInterned: boolean,
): void {
  const resPlans = snap.resolvedPlans
  const singleSlot = slots.length === 1 ? slots[0]! : -1
  if (resPlans && resPlans.size > 0) {
    resPlans.forEach((val, key) => {
      if (!val || typeof val !== 'object') {
        return
      }
      const p = val as EvictablePlan
      if (
        !eulerSlotsCouldMatchPlan(
          snap,
          p,
          slots,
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
        singleSlot >= 0 &&
        (isInsert
          ? tryEulerSingleInsertDelta(
              snap,
              p,
              singleSlot,
              newTagInterned,
              newClassInterned,
            )
          : tryEulerSingleRemoveDelta(snap, p, singleSlot))
      ) {
        return
      }
      deletePlanEntry(snap, resPlans, key, val, false)
    })
  }
  evictEulerElemPlans(snap, slots, isInsert, newTagInterned, newClassInterned)
}
