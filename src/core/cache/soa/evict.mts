import type { SoaSnapshot } from './types.mts'

interface EvictablePlan {
  matchedNodes?: Element[] | null
  matchedDense?: Int32Array | null
  elemCache?: Map<number, Element[]> | null
  depClassLo?: number
  depClassHi?: number
  depClassOverflow?: boolean
  depUnknownClass?: boolean
  depAllClasses?: boolean
  depId?: boolean
  depForm?: boolean
  depAttrs?: string[] | null
  combScope?: 0 | 1 | 2
  dirtyLo?: number
  dirtyHi?: number
}

const MAX_DELTA_RANGE = 64
const MIN_DELTA_SNAP_NODES = 32

function markPlanDirtyOrEvict(
  snap: SoaSnapshot,
  p: EvictablePlan,
  mutatedDense: number,
): boolean {
  const scope = p.combScope
  if (
    snap.nodes.length < MIN_DELTA_SNAP_NODES ||
    scope === undefined ||
    scope === 2
  ) {
    return true
  }
  const lo = mutatedDense
  const hi = scope === 0 ? mutatedDense + 1 : snap.subtreeEnd[mutatedDense]!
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

function planByteCost(plan: unknown): number {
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

function clearInlineSlotIfMatch(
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

function evictPlansByPredicate(
  snap: SoaSnapshot,
  plans: Map<string, unknown> | null,
  isElem: boolean,
  shouldEvict: (val: unknown, key: string) => boolean,
  mutatedDense = -1,
): void {
  if (!plans || plans.size === 0) {
    return
  }
  let keysToDelete: string[] | null = null
  plans.forEach((val, key) => {
    if (shouldEvict(val, key)) {
      if (
        !isElem &&
        mutatedDense >= 0 &&
        val &&
        typeof val === 'object' &&
        !markPlanDirtyOrEvict(snap, val as EvictablePlan, mutatedDense)
      ) {
        return
      }
      if (keysToDelete === null) {
        keysToDelete = [key]
      } else {
        keysToDelete[keysToDelete.length] = key
      }
    }
  })
  if (keysToDelete === null) {
    return
  }
  const list = keysToDelete as string[]
  for (let i = 0, len = list.length; i < len; i++) {
    const k = list[i]!
    const evicted = plans.get(k)
    if (evicted !== undefined) {
      snap.matchedDenseBytes = Math.max(
        0,
        snap.matchedDenseBytes - planByteCost(evicted),
      )
    }
    plans.delete(k)
    clearInlineSlotIfMatch(snap, k, isElem)
  }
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
  const pred = (val: unknown): boolean =>
    planDependsOnClass(val, diffLo, diffHi, overflowChanged, newClassInterned)
  const deltaDense = overflowChanged || newClassInterned ? -1 : mutatedDense
  evictPlansByPredicate(snap, snap.resolvedPlans, false, pred, deltaDense)
  evictPlansByPredicate(snap, snap.elemPlans, true, pred, -1)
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
  const pred = (val: unknown, key: string): boolean =>
    planDependsOnAttr(val, key, attrLower, affectsForm)
  const deltaDense = affectsForm || attrLower === 'id' ? -1 : mutatedDense
  evictPlansByPredicate(snap, snap.resolvedPlans, false, pred, deltaDense)
  evictPlansByPredicate(snap, snap.elemPlans, true, pred, -1)
}
