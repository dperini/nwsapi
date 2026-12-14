import { MAX_CLASS_BITS } from '../buckets.mts'
import type { SoaSnapshot } from '../types.mts'
import {
  getPlanIndex,
  nextPlanEvictStamp,
  tombstonePlanEntry,
  visitPlanBucket,
} from './plan-index.mts'
import type { PlanIndexEntry } from './plan-index.mts'

export interface EvictablePlan {
  mode?: { kind: string; spansDirty?: boolean | undefined }
  matchedNodes?: Element[] | null
  matchedNodesShared?: boolean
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
  depClassOverflow?: boolean
  depUnknownClass?: boolean
  depUnknownTag?: boolean
  depAllClasses?: boolean
  ancDepClassLo?: number
  ancDepClassHi?: number
  ancDepClassOverflow?: boolean
  ancDepUnknownClass?: boolean
  ancDepAllClasses?: boolean
  ancDepAttrs?: string[] | null
  depId?: boolean
  depForm?: boolean
  depPosStart?: boolean
  depPosEnd?: boolean
  depHasChild?: boolean
  depHasSib?: boolean
  depSibComb?: boolean
  depAttrs?: string[] | null
  subjTagId?: number
  subjTagUnknown?: boolean
  subjClassLo?: number
  subjClassHi?: number
  subjClassUnknown?: boolean
  subjId?: boolean
  subjWildcard?: boolean
  combScope?: 0 | 1 | 2
  dirtyLo?: number
  dirtyHi?: number
  dirtyTailCut?: number
  dirtyEulerSlots?: number[] | null
  bucketDirty?: boolean
  spansNeedRefresh?: boolean
  _idxEntry?: PlanIndexEntry | null
}

const MAX_DELTA_RANGE = 64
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
  if (span <= 0 || span > MAX_DELTA_RANGE || span > snap.nodes.length >>> 1) {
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
    p.spansNeedRefresh = true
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
  if (p.ancDepAllClasses) {
    return true
  }
  if (((p.ancDepClassLo ?? 0) & diffLo) !== 0) {
    return true
  }
  if (((p.ancDepClassHi ?? 0) & diffHi) !== 0) {
    return true
  }
  if (overflowChanged && p.ancDepClassOverflow) {
    return true
  }
  return Boolean(newClassInterned && p.ancDepUnknownClass)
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
  const { key, plan, isElem } = entry
  tombstonePlanEntry(plan)
  snap.matchedDenseBytes = Math.max(
    0,
    snap.matchedDenseBytes - planByteCost(plan),
  )
  decrementBitsetCountIfMatch(snap, plan)
  const plans = isElem ? snap.elemPlans : snap.resolvedPlans
  plans?.delete(key)
  clearInlineSlotIfMatch(snap, key, isElem)
}

function handleClassPlanEntry(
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

function handleAttrPlanEntry(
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
  if (p.depAllClasses) {
    return true
  }
  if (((p.depClassLo ?? 0) & diffLo) !== 0) {
    return true
  }
  if (((p.depClassHi ?? 0) & diffHi) !== 0) {
    return true
  }
  if (overflowChanged && p.depClassOverflow) {
    return true
  }
  return Boolean(newClassInterned && p.depUnknownClass)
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
  if (attrLower === 'id' && p.depId) {
    return true
  }
  if (affectsForm && p.depForm) {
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

export function evictUnsafeEulerModes(
  snap: SoaSnapshot,
  includeBitset: boolean,
): void {
  evictUnsafeMap(snap, snap.resolvedPlans, false, true, includeBitset)
  evictUnsafeMap(snap, snap.elemPlans, true, true, includeBitset)
}

export function evictBitsetPlans(snap: SoaSnapshot): void {
  evictUnsafeMap(snap, snap.resolvedPlans, false, false, true)
  evictUnsafeMap(snap, snap.elemPlans, true, false, true)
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

/**
 * Selectively evicts (or marks dirty for subtree delta-patching) cached plans
 * whose class dependency bitmasks intersect `(diffLo, diffHi)` or
 * overflow/new-class flags using the O(1) inverted dependency index.
 */
export function evictPlansForClassDiff(
  snap: SoaSnapshot,
  diffLo: number,
  diffHi: number,
  overflowChanged: boolean,
  newClassInterned: boolean,
  mutatedDense = -1,
): void {
  const idx = getPlanIndex(snap)
  if (idx === null) {
    return
  }
  const deltaDense = overflowChanged || newClassInterned ? -1 : mutatedDense
  const stamp = nextPlanEvictStamp(idx)
  const onEntry = (entry: PlanIndexEntry) => {
    handleClassPlanEntry(
      snap,
      entry,
      diffLo,
      diffHi,
      overflowChanged,
      newClassInterned,
      deltaDense,
    )
  }
  const byBit = idx.byClassBit
  let lo = diffLo
  while (lo !== 0) {
    const lsb = lo & -lo
    visitPlanBucket(byBit[31 - Math.clz32(lsb)], stamp, onEntry)
    lo ^= lsb
  }
  let hi = diffHi
  while (hi !== 0) {
    const lsb = hi & -hi
    visitPlanBucket(
      byBit[MAX_CLASS_BITS + (31 - Math.clz32(lsb))],
      stamp,
      onEntry,
    )
    hi ^= lsb
  }
  if (idx.byClassWild.length > 0) {
    visitPlanBucket(idx.byClassWild, stamp, onEntry)
  }
}

/**
 * Selectively evicts (or marks dirty for subtree delta-patching) cached
 * `resolvedPlans`/`elemPlans` entries that depend on `attrLower` (or form
 * state when `affectsForm` is true) using the O(1) inverted dependency index.
 */
export function selectivelyClearPlansForAttr(
  snap: SoaSnapshot,
  attrLower: string,
  affectsForm: boolean,
  mutatedDense = -1,
): void {
  const idx = getPlanIndex(snap)
  if (idx === null) {
    return
  }
  const deltaDense = affectsForm || attrLower === 'id' ? -1 : mutatedDense
  const stamp = nextPlanEvictStamp(idx)
  const onEntry = (entry: PlanIndexEntry) => {
    handleAttrPlanEntry(snap, entry, attrLower, affectsForm, deltaDense)
  }
  visitPlanBucket(idx.byAttr.get(attrLower), stamp, onEntry)
  if (attrLower === 'id' && idx.byId.length > 0) {
    visitPlanBucket(idx.byId, stamp, onEntry)
  }
  if (affectsForm && idx.byForm.length > 0) {
    visitPlanBucket(idx.byForm, stamp, onEntry)
  }
}
