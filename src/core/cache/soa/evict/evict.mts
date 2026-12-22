import type { SoaSnapshot } from '../types.mts'
import {
  getPlanIndex,
  tombstonePlanEntry,
  visitOwnPlanEntries,
} from './plan-index.mts'
import type { PlanIndexEntry } from './plan-index.mts'
export {
  evictPlansForClassDiff,
  selectivelyClearPlansForAttr,
} from './index-evict.mts'

import {
  PLAN_FLAG_ANC_ALL_CLASSES,
  PLAN_FLAG_ANC_CLASS_OVERFLOW,
  PLAN_FLAG_ANC_UNKNOWN_CLASS,
  PLAN_FLAG_DEP_ALL_CLASSES,
  PLAN_FLAG_DEP_CLASS_OVERFLOW,
  PLAN_FLAG_DEP_FORM,
  PLAN_FLAG_DEP_ID,
  PLAN_FLAG_DEP_UNKNOWN_CLASS,
  PLAN_FLAG_SPANS_NEED_REFRESH,
} from './flags.mts'
export {
  PLAN_FLAG_ANC_ALL_CLASSES,
  PLAN_FLAG_ANC_CLASS_OVERFLOW,
  PLAN_FLAG_ANC_UNKNOWN_CLASS,
  PLAN_FLAG_BUCKET_DIRTY,
  PLAN_FLAG_DEP_ALL_CLASSES,
  PLAN_FLAG_DEP_CLASS_OVERFLOW,
  PLAN_FLAG_DEP_FORM,
  PLAN_FLAG_DEP_HAS_CHILD,
  PLAN_FLAG_DEP_HAS_SIB,
  PLAN_FLAG_DEP_ID,
  PLAN_FLAG_DEP_POS_END,
  PLAN_FLAG_DEP_POS_START,
  PLAN_FLAG_DEP_SIB_COMB,
  PLAN_FLAG_DEP_UNKNOWN_CLASS,
  PLAN_FLAG_DEP_UNKNOWN_TAG,
  PLAN_FLAG_MATCHED_SHARED,
  PLAN_FLAG_SPANS_NEED_REFRESH,
  PLAN_FLAG_SUBJ_CLASS_UNKNOWN,
  PLAN_FLAG_SUBJ_ID,
  PLAN_FLAG_SUBJ_TAG_UNKNOWN,
  PLAN_FLAG_SUBJ_WILDCARD,
  PLAN_FLAG_USES_SCOPE,
} from './flags.mts'

export interface EvictablePlan {
  mode?: { kind: string; spansDirty?: boolean | undefined }
  flags: number
  matchedNodes?: Element[] | null
  matchedDense?: Int32Array | null
  firstNode?: Element | null | undefined
  elemCache?: Map<number, Element[]> | null
  lastElemCtx?: Element | null
  lastElemNodes?: Element[] | null
  elemFirstCache?: Map<number, Element | null> | null
  lastElemFirstCtx?: Element | null
  lastElemFirstNode?: Element | null | undefined
  depClassLo?: number
  depClassHi?: number
  ancDepClassLo?: number
  ancDepClassHi?: number
  ancDepAttrs?: string[] | null
  depAttrs?: string[] | null
  subjTagId?: number
  subjClassLo?: number
  subjClassHi?: number
  combScope?: 0 | 1 | 2
  dirtyLo?: number
  dirtyHi?: number
  dirtyTailCut?: number
  dirtyEulerSlots?: number[] | null
  _idxEntry?: PlanIndexEntry | null
}

const MAX_EULER_DIRTY_SLOTS = 8
const MIN_DELTA_SNAP_NODES = 32

export function decrementBitsetCountIfMatch(
  snap: SoaSnapshot,
  val: unknown,
): void {
  if (!val || typeof val !== 'object') {
    return
  }
  const kind = (val as EvictablePlan).mode?.kind
  if (
    (kind === 'bitset' || kind === 'bitsetUnion') &&
    snap.bitsetPlanCount > 0
  ) {
    snap.bitsetPlanCount--
  }
}

function markEulerSingleDirty(p: EvictablePlan, lo: number): boolean {
  const prevLo = p.dirtyLo ?? 0
  const prevHi = p.dirtyHi ?? 0
  const slots = p.dirtyEulerSlots
  if (slots !== null && slots !== undefined) {
    if (slots.indexOf(lo) !== -1) {
      return false
    }
    if (slots.length >= MAX_EULER_DIRTY_SLOTS) {
      return true
    }
    slots[slots.length] = lo
    return false
  }
  if (prevHi > prevLo) {
    if (prevLo === lo) {
      return false
    }
    p.dirtyEulerSlots = [prevLo, lo]
    p.dirtyLo = 0
    p.dirtyHi = 0
    return false
  }
  p.dirtyLo = lo
  p.dirtyHi = lo + 1
  return false
}

function mergeDenseDirtyRange(
  snap: SoaSnapshot,
  p: EvictablePlan,
  lo: number,
  hi: number,
): boolean {
  const prevLo = p.dirtyLo ?? 0
  const prevHi = p.dirtyHi ?? 0
  const hasPrev = prevHi > prevLo
  const nextLo = hasPrev && prevLo < lo ? prevLo : lo
  const nextHi = hasPrev && prevHi > hi ? prevHi : hi
  const span = nextHi - nextLo
  if (span <= 0 || span > snap.nodes.length >>> 1) {
    return true
  }
  p.dirtyLo = nextLo
  p.dirtyHi = nextHi
  return false
}

function markPlanDirtyOrEvict(
  snap: SoaSnapshot,
  p: EvictablePlan,
  mutatedDense: number,
  ancAffected: boolean,
): boolean {
  const baseScope = p.combScope
  if (
    snap.liveCount < MIN_DELTA_SNAP_NODES ||
    baseScope === undefined ||
    baseScope === 2
  ) {
    return true
  }
  const scope = baseScope === 1 && !ancAffected ? 0 : baseScope
  if (!snap.isDenseOrdered) {
    return scope !== 0 || markEulerSingleDirty(p, mutatedDense)
  }
  const hi = scope === 0 ? mutatedDense + 1 : snap.subtreeEnd[mutatedDense]!
  if (mergeDenseDirtyRange(snap, p, mutatedDense, hi)) {
    return true
  }
  if (ancAffected && p.mode?.kind === 'spanned') {
    p.flags |= PLAN_FLAG_SPANS_NEED_REFRESH
  }
  return false
}

export function planByteCost(plan: unknown): number {
  if (!plan || typeof plan !== 'object') {
    return 0
  }
  const p = plan as EvictablePlan
  let bytes = 0
  if (p.matchedNodes) {
    bytes += p.matchedNodes.length * 8
  }
  if (p.matchedDense) {
    bytes += p.matchedDense.byteLength
  }
  if (p.elemCache) {
    p.elemCache.forEach(list => {
      bytes += list.length * 8
    })
  }
  return bytes
}

export function clearInlineSlotIfMatch(
  snap: SoaSnapshot,
  key: string,
  isElem: boolean,
): void {
  if (isElem) {
    if (snap.lastElemPlanSel === key) {
      snap.lastElemPlanSel = snap.lastElemPlanVal = null
    }
    if (snap.prevElemPlanSel === key) {
      snap.prevElemPlanSel = snap.prevElemPlanVal = null
    }
  } else {
    if (snap.lastPlanSel === key) {
      snap.lastPlanSel = snap.lastPlanVal = null
    }
    if (snap.prevPlanSel === key) {
      snap.prevPlanSel = snap.prevPlanVal = null
    }
  }
}

function ancDependsOnClass(
  p: EvictablePlan,
  diffLo: number,
  diffHi: number,
  overflowChanged: boolean,
  newClassInterned: boolean,
): boolean {
  const f = p.flags
  if ((f & PLAN_FLAG_ANC_ALL_CLASSES) !== 0) {
    return true
  }
  if (((p.ancDepClassLo ?? 0) & diffLo) !== 0) {
    return true
  }
  if (((p.ancDepClassHi ?? 0) & diffHi) !== 0) {
    return true
  }
  if (overflowChanged && (f & PLAN_FLAG_ANC_CLASS_OVERFLOW) !== 0) {
    return true
  }
  return newClassInterned && (f & PLAN_FLAG_ANC_UNKNOWN_CLASS) !== 0
}

function ancDependsOnAttr(p: EvictablePlan, attrLower: string): boolean {
  const attrs = p.ancDepAttrs
  if (!attrs) {
    return false
  }
  for (let i = 0, len = attrs.length; i < len; i++) {
    if (attrs[i] === attrLower) {
      return true
    }
  }
  return false
}

function evictEntryFromSnapshot(
  snap: SoaSnapshot,
  entry: PlanIndexEntry,
): void {
  const { key, plan, isElem, isOwn } = entry
  tombstonePlanEntry(plan)
  if (isOwn) {
    return
  }
  snap.matchedDenseBytes = Math.max(
    0,
    snap.matchedDenseBytes - planByteCost(plan),
  )
  decrementBitsetCountIfMatch(snap, plan)
  const plans = isElem ? snap.elemPlans : snap.resolvedPlans
  plans?.delete(key)
  clearInlineSlotIfMatch(snap, key, isElem)
}

export function handleClassPlanEntry(
  snap: SoaSnapshot,
  entry: PlanIndexEntry,
  diffLo: number,
  diffHi: number,
  overflowChanged: boolean,
  newClassInterned: boolean,
  deltaDense: number,
): void {
  const p = entry.plan
  if (
    !planDependsOnClass(p, diffLo, diffHi, overflowChanged, newClassInterned)
  ) {
    return
  }
  if (
    !entry.isElem &&
    deltaDense >= 0 &&
    !markPlanDirtyOrEvict(
      snap,
      p,
      deltaDense,
      ancDependsOnClass(p, diffLo, diffHi, overflowChanged, newClassInterned),
    )
  ) {
    return
  }
  evictEntryFromSnapshot(snap, entry)
}

export function handleAttrPlanEntry(
  snap: SoaSnapshot,
  entry: PlanIndexEntry,
  attrLower: string,
  affectsForm: boolean,
  deltaDense: number,
): void {
  const p = entry.plan
  if (!planDependsOnAttr(p, entry.key, attrLower, affectsForm)) {
    return
  }
  if (
    !entry.isElem &&
    deltaDense >= 0 &&
    !markPlanDirtyOrEvict(snap, p, deltaDense, ancDependsOnAttr(p, attrLower))
  ) {
    return
  }
  evictEntryFromSnapshot(snap, entry)
}

function planDependsOnClass(
  val: unknown,
  diffLo: number,
  diffHi: number,
  overflowChanged: boolean,
  newClassInterned: boolean,
): boolean {
  if (!val || typeof val !== 'object') {
    return false
  }
  const p = val as EvictablePlan
  const f = p.flags
  if ((f & PLAN_FLAG_DEP_ALL_CLASSES) !== 0) {
    return true
  }
  if (((p.depClassLo ?? 0) & diffLo) !== 0) {
    return true
  }
  if (((p.depClassHi ?? 0) & diffHi) !== 0) {
    return true
  }
  if (overflowChanged && (f & PLAN_FLAG_DEP_CLASS_OVERFLOW) !== 0) {
    return true
  }
  return newClassInterned && (f & PLAN_FLAG_DEP_UNKNOWN_CLASS) !== 0
}

function planDependsOnAttr(
  val: unknown,
  key: string,
  attrLower: string,
  affectsForm: boolean,
): boolean {
  if (!val || typeof val !== 'object') {
    return false
  }
  const p = val as EvictablePlan
  const f = p.flags
  if (attrLower === 'id' && (f & PLAN_FLAG_DEP_ID) !== 0) {
    return true
  }
  if (affectsForm && (f & PLAN_FLAG_DEP_FORM) !== 0) {
    return true
  }
  const attrs = p.depAttrs
  if (attrs !== undefined) {
    if (attrs === null) {
      return false
    }
    for (let i = 0, len = attrs.length; i < len; i++) {
      if (attrs[i] === attrLower) {
        return true
      }
    }
    return false
  }
  return key.includes('[') || key.includes(':')
}

/**
 * Clears cached query plans on `snap` while preserving posting-list buckets.
 */
export function evictUnsafeMap(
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
    const kind =
      val && typeof val === 'object' ? (val as EvictablePlan).mode?.kind : null
    if (
      (includeSpanned && kind === 'spanned') ||
      (includeBitset && (kind === 'bitset' || kind === 'bitsetUnion'))
    ) {
      tombstonePlanEntry(val)
      snap.matchedDenseBytes = Math.max(
        0,
        snap.matchedDenseBytes - planByteCost(val),
      )
      decrementBitsetCountIfMatch(snap, val)
      plans.delete(key)
      clearInlineSlotIfMatch(snap, key, isElem)
    }
  })
}

function evictUnsafeOwnPlans(
  snap: SoaSnapshot,
  includeSpanned: boolean,
  includeBitset: boolean,
): void {
  const idx = getPlanIndex(snap)
  if (idx === null || idx.allOwn.length === 0) {
    return
  }
  visitOwnPlanEntries(idx, entry => {
    const kind = entry.plan.mode?.kind
    if (
      (includeSpanned && kind === 'spanned') ||
      (includeBitset && (kind === 'bitset' || kind === 'bitsetUnion'))
    ) {
      tombstonePlanEntry(entry.plan)
    }
  })
}

export function evictUnsafeEulerModes(
  snap: SoaSnapshot,
  includeBitset: boolean,
): void {
  evictUnsafeMap(snap, snap.resolvedPlans, false, true, includeBitset)
  evictUnsafeMap(snap, snap.elemPlans, true, true, includeBitset)
  evictUnsafeOwnPlans(snap, true, includeBitset)
}

export function evictBitsetPlans(snap: SoaSnapshot): void {
  evictUnsafeMap(snap, snap.resolvedPlans, false, false, true)
  evictUnsafeMap(snap, snap.elemPlans, true, false, true)
  evictUnsafeOwnPlans(snap, false, true)
}

export function clearPlanCaches(snap: SoaSnapshot): void {
  snap.resolvedPlans = null
  snap.elemPlans = null
  snap._planIndex = null
  snap.bitsetPlanCount = 0
  snap.lastPlanSel = null
  snap.lastPlanVal = null
  snap.prevPlanSel = null
  snap.prevPlanVal = null
  snap.lastElemPlanSel = null
  snap.lastElemPlanVal = null
  snap.prevElemPlanSel = null
  snap.prevElemPlanVal = null
  snap.matchedDenseBytes = 0
}
