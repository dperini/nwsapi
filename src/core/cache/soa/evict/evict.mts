import type { SoaSnapshot } from '../types.mts'

export interface EvictablePlan {
  mode?: { kind: string; spansDirty?: boolean }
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
  bucketDirty?: boolean
  spansNeedRefresh?: boolean
}

const MAX_DELTA_RANGE = 64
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
  if (prevHi > prevLo && prevLo !== lo) {
    return true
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
      snap.lastElemPlanSel = null
      snap.lastElemPlanVal = null
    }
    if (snap.prevElemPlanSel === key) {
      snap.prevElemPlanSel = null
      snap.prevElemPlanVal = null
    }
  } else {
    if (snap.lastPlanSel === key) {
      snap.lastPlanSel = null
      snap.lastPlanVal = null
    }
    if (snap.prevPlanSel === key) {
      snap.prevPlanSel = null
      snap.prevPlanVal = null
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

function evictClassPlansMap(
  snap: SoaSnapshot,
  plans: Map<string, unknown> | null,
  isElem: boolean,
  diffLo: number,
  diffHi: number,
  overflowChanged: boolean,
  newClassInterned: boolean,
  mutatedDense: number,
): void {
  if (!plans || plans.size === 0) {
    return
  }
  plans.forEach((val, key) => {
    if (
      !planDependsOnClass(
        val,
        diffLo,
        diffHi,
        overflowChanged,
        newClassInterned,
      )
    ) {
      return
    }
    if (
      !isElem &&
      mutatedDense >= 0 &&
      val &&
      typeof val === 'object' &&
      !markPlanDirtyOrEvict(
        snap,
        val as EvictablePlan,
        mutatedDense,
        ancDependsOnClass(
          val as EvictablePlan,
          diffLo,
          diffHi,
          overflowChanged,
          newClassInterned,
        ),
      )
    ) {
      return
    }
    snap.matchedDenseBytes = Math.max(
      0,
      snap.matchedDenseBytes - planByteCost(val),
    )
    decrementBitsetCountIfMatch(snap, val)
    plans.delete(key)
    clearInlineSlotIfMatch(snap, key, isElem)
  })
}

function evictAttrPlansMap(
  snap: SoaSnapshot,
  plans: Map<string, unknown> | null,
  isElem: boolean,
  attrLower: string,
  affectsForm: boolean,
  mutatedDense: number,
): void {
  if (!plans || plans.size === 0) {
    return
  }
  plans.forEach((val, key) => {
    if (!planDependsOnAttr(val, key, attrLower, affectsForm)) {
      return
    }
    if (
      !isElem &&
      mutatedDense >= 0 &&
      val &&
      typeof val === 'object' &&
      !markPlanDirtyOrEvict(
        snap,
        val as EvictablePlan,
        mutatedDense,
        ancDependsOnAttr(val as EvictablePlan, attrLower),
      )
    ) {
      return
    }
    snap.matchedDenseBytes = Math.max(
      0,
      snap.matchedDenseBytes - planByteCost(val),
    )
    decrementBitsetCountIfMatch(snap, val)
    plans.delete(key)
    clearInlineSlotIfMatch(snap, key, isElem)
  })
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
export function clearPlanCaches(snap: SoaSnapshot): void {
  snap.resolvedPlans = null
  snap.elemPlans = null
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
 * overflow/new-class flags.
 */
export function evictPlansForClassDiff(
  snap: SoaSnapshot,
  diffLo: number,
  diffHi: number,
  overflowChanged: boolean,
  newClassInterned: boolean,
  mutatedDense = -1,
): void {
  const deltaDense = overflowChanged || newClassInterned ? -1 : mutatedDense
  evictClassPlansMap(
    snap,
    snap.resolvedPlans,
    false,
    diffLo,
    diffHi,
    overflowChanged,
    newClassInterned,
    deltaDense,
  )
  evictClassPlansMap(
    snap,
    snap.elemPlans,
    true,
    diffLo,
    diffHi,
    overflowChanged,
    newClassInterned,
    -1,
  )
}

/**
 * Selectively evicts (or marks dirty for subtree delta-patching) cached
 * `resolvedPlans`/`elemPlans` entries that depend on `attrLower` (or form
 * state when `affectsForm` is true).
 */
export function selectivelyClearPlansForAttr(
  snap: SoaSnapshot,
  attrLower: string,
  affectsForm: boolean,
  mutatedDense = -1,
): void {
  const deltaDense = affectsForm || attrLower === 'id' ? -1 : mutatedDense
  evictAttrPlansMap(
    snap,
    snap.resolvedPlans,
    false,
    attrLower,
    affectsForm,
    deltaDense,
  )
  evictAttrPlansMap(snap, snap.elemPlans, true, attrLower, affectsForm, -1)
}
