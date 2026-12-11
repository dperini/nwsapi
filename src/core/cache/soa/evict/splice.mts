import { clearInlineSlotIfMatch, planByteCost } from './evict.mts'
import type { EvictablePlan } from './evict.mts'
import type { SoaSnapshot } from '../types.mts'

const MAX_DELTA_RANGE = 64
const MIN_DELTA_SNAP_NODES = 32

function clearPlanElemCaches(snap: SoaSnapshot, p: EvictablePlan): void {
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

function hasPlanElemCaches(p: EvictablePlan): boolean {
  return (
    p.elemCache !== null ||
    p.lastElemCtx !== null ||
    p.elemFirstCache !== null ||
    p.lastElemFirstCtx !== null
  )
}

function planAlwaysEvictsSplice(
  p: EvictablePlan,
  checkSibComb: boolean,
  newTagInterned: boolean,
  newClassInterned: boolean,
): -1 | 0 | 1 {
  if (
    p.depPos ||
    p.depHasChild ||
    p.depForm ||
    p.subjWildcard ||
    (checkSibComb && p.depSibComb)
  ) {
    return 1
  }
  if (
    (p.subjTagUnknown && newTagInterned) ||
    (p.subjClassUnknown && newClassInterned)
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

function tailRangeCouldMatchPlan(
  snap: SoaSnapshot,
  p: EvictablePlan,
  startIdx: number,
  endIdx: number,
  newTagInterned: boolean,
  newClassInterned: boolean,
): boolean {
  const quick = planAlwaysEvictsSplice(
    p,
    false,
    newTagInterned,
    newClassInterned,
  )
  if (quick !== 0) {
    return quick === 1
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
): boolean {
  const scope = p.combScope
  if (
    snap.nodes.length < MIN_DELTA_SNAP_NODES ||
    scope === undefined ||
    scope === 2
  ) {
    return true
  }
  const prevLo = p.dirtyLo ?? 0
  const prevHi = p.dirtyHi ?? 0
  const nextLo = prevHi > prevLo && prevLo < lo ? prevLo : lo
  const nextHi = prevHi > prevLo && prevHi > hi ? prevHi : hi
  const span = nextHi - nextLo
  if (span <= 0 || span > MAX_DELTA_RANGE || span > snap.nodes.length >>> 1) {
    return true
  }
  p.dirtyLo = nextLo
  p.dirtyHi = nextHi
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
    p.depPos ||
    p.depHasChild ||
    p.depForm ||
    newTagInterned ||
    newClassInterned ||
    p.matchedNodes === null ||
    p.matchedNodes === undefined
  ) {
    return false
  }
  return !markRangeDirtyOrEvict(snap, p, startIdx, endIdx)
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
  const iter = elemPlans.entries()
  for (let step = iter.next(); !step.done; step = iter.next()) {
    const key = step.value[0]
    const val = step.value[1]
    if (!val || typeof val !== 'object') {
      continue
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
      continue
    }
    deletePlanEntry(snap, elemPlans, key, val, true)
  }
}

/**
 * Selectively evicts (or delta-marks on tail insert) ONLY plans that could be
 * affected by a tail append/remove of `[startIdx, endIdx)`.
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
    const iter = resPlans.entries()
    for (let step = iter.next(); !step.done; step = iter.next()) {
      const key = step.value[0]
      const val = step.value[1]
      if (!val || typeof val !== 'object') {
        continue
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
        continue
      }
      if (
        isInsert &&
        canDeltaMarkTailInsert(
          snap,
          p,
          startIdx,
          endIdx,
          newTagInterned,
          newClassInterned,
        )
      ) {
        continue
      }
      deletePlanEntry(snap, resPlans, key, val, false)
    }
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
  const iter = plans.entries()
  for (let step = iter.next(); !step.done; step = iter.next()) {
    const key = step.value[0]
    const val = step.value[1]
    if (!val || typeof val !== 'object') {
      continue
    }
    const kind = (val as EvictablePlan).mode?.kind
    if (
      (includeSpanned && kind === 'spanned') ||
      (includeBitset && (kind === 'bitset' || kind === 'bitsetUnion'))
    ) {
      deletePlanEntry(snap, plans, key, val, isElem)
    }
  }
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
  const iter = elemPlans.entries()
  for (let step = iter.next(); !step.done; step = iter.next()) {
    const key = step.value[0]
    const val = step.value[1]
    if (!val || typeof val !== 'object') {
      continue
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
      continue
    }
    deletePlanEntry(snap, elemPlans, key, val, true)
  }
}

/**
 * Selectively evicts ONLY cached plans that can be affected by an Euler-mode
 * mid-tree insert or remove of `slots`.
 */
export function evictPlansForEulerEdit(
  snap: SoaSnapshot,
  slots: number[],
  isInsert: boolean,
  newTagInterned: boolean,
  newClassInterned: boolean,
): void {
  const resPlans = snap.resolvedPlans
  if (resPlans && resPlans.size > 0) {
    const iter = resPlans.entries()
    for (let step = iter.next(); !step.done; step = iter.next()) {
      const key = step.value[0]
      const val = step.value[1]
      if (!val || typeof val !== 'object') {
        continue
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
        continue
      }
      deletePlanEntry(snap, resPlans, key, val, false)
    }
  }
  evictEulerElemPlans(snap, slots, isInsert, newTagInterned, newClassInterned)
}
