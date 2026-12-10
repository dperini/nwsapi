import type { AttrIndex } from '../../cache/soa/attr.mts'
import { clearPlanCaches } from '../../cache/soa/evict.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineState } from '../../state/types.mts'
import type { Arm, ResolvedStep } from './plan.mts'

const RESOLVED_PLAN_LIMIT = 256

export type PreparedMode =
  | { kind: 'empty' }
  | { kind: 'exact'; bucket: Int32Array; pureIdSingle: boolean }
  | {
      kind: 'bitset'
      posBitsets: Uint32Array[]
      negBitsets: Uint32Array[] | null
    }
  | { kind: 'hasChild'; arm: Arm<ResolvedStep>; bucket: Int32Array | null }
  | {
      kind: 'spanned'
      arm: Arm<ResolvedStep>
      bucket: Int32Array
      spans: number[]
    }
  | {
      kind: 'attrOnly'
      arm: Arm<ResolvedStep>
      bucket: Int32Array
      attr: AttrIndex
    }
  | { kind: 'simple1'; arm: Arm<ResolvedStep>; bucket: Int32Array }
  | { kind: 'bucket'; arm: Arm<ResolvedStep>; bucket: Int32Array }
  | { kind: 'dense'; arm: Arm<ResolvedStep> }
  | { kind: 'multi'; arms: Array<Arm<ResolvedStep>> }

export interface PreparedSoa {
  mode: PreparedMode
  formFlags: Uint8Array | null
  matchedDense: Int32Array | null
  matchedNodes: Element[] | null
  firstNode: Element | null | undefined
  lastElemCtx: Element | null
  lastElemNodes: Element[] | null
  elemCache: Map<number, Element[]> | null
  lastElemFirstCtx: Element | null
  lastElemFirstNode: Element | null | undefined
  elemFirstCache: Map<number, Element | null> | null
  depClassLo: number
  depClassHi: number
  depClassOverflow: boolean
  depUnknownClass: boolean
  depAllClasses: boolean
  depId: boolean
  depForm: boolean
  depAttrs: string[] | null
}

function subtractPlanBytes(snap: SoaSnapshot, plan: PreparedSoa): void {
  let bytes = 0
  if (plan.matchedNodes !== null) {
    bytes += plan.matchedNodes.length * 8
  }
  if (plan.matchedDense !== null) {
    bytes += plan.matchedDense.byteLength
  }
  if (plan.elemCache !== null) {
    plan.elemCache.forEach(list => {
      bytes += list.length * 8
    })
  }
  snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes - bytes)
}

function pushInlinePlan(
  snap: SoaSnapshot,
  sel: string,
  val: PreparedSoa | null,
  useElemMap: boolean,
): void {
  if (useElemMap) {
    if (snap.lastElemPlanSel !== sel) {
      snap.prevElemPlanSel = snap.lastElemPlanSel
      snap.prevElemPlanVal = snap.lastElemPlanVal
      snap.lastElemPlanSel = sel
      snap.lastElemPlanVal = val
    }
  } else if (snap.lastPlanSel !== sel) {
    snap.prevPlanSel = snap.lastPlanSel
    snap.prevPlanVal = snap.lastPlanVal
    snap.lastPlanSel = sel
    snap.lastPlanVal = val
  }
}

export function cacheResolvedPlan(
  snap: SoaSnapshot,
  sel: string,
  prepared: PreparedSoa | null,
  useElemMap: boolean,
): void {
  let plans = (useElemMap ? snap.elemPlans : snap.resolvedPlans) as Map<
    string,
    PreparedSoa | null
  > | null
  if (!plans) {
    plans = new snap.MapCtor<string, PreparedSoa | null>()
    if (useElemMap) {
      snap.elemPlans = plans
    } else {
      snap.resolvedPlans = plans
    }
  } else if (plans.size >= RESOLVED_PLAN_LIMIT) {
    const oldestKey = plans.keys().next().value!
    const oldest = plans.get(oldestKey)
    if (oldest) {
      subtractPlanBytes(snap, oldest)
    }
    plans.delete(oldestKey)
  }
  plans.set(sel, prepared)
  pushInlinePlan(snap, sel, prepared, useElemMap)
}

export function syncIdsDupesMode(engine: EngineState, snap: SoaSnapshot): void {
  const cur = Boolean(engine.Config.IDS_DUPES)
  if (snap.lastIdsDupes !== cur) {
    snap.lastIdsDupes = cur
    clearPlanCaches(snap)
  }
}

/**
 * 2-slot ping-pong inline plan lookup backed by `resolvedPlans`/`elemPlans`.
 */
export function lookupCachedPlan(
  snap: SoaSnapshot,
  sel: string,
  useElemMap: boolean,
): PreparedSoa | null | undefined {
  if (useElemMap) {
    if (snap.lastElemPlanSel === sel) {
      return snap.lastElemPlanVal as PreparedSoa | null
    }
    if (snap.prevElemPlanSel === sel) {
      const val = snap.prevElemPlanVal as PreparedSoa | null
      snap.prevElemPlanSel = snap.lastElemPlanSel
      snap.prevElemPlanVal = snap.lastElemPlanVal
      snap.lastElemPlanSel = sel
      snap.lastElemPlanVal = val
      return val
    }
    const found = snap.elemPlans?.get(sel) as PreparedSoa | null | undefined
    if (found !== undefined) {
      pushInlinePlan(snap, sel, found, true)
    }
    return found
  }
  if (snap.lastPlanSel === sel) {
    return snap.lastPlanVal as PreparedSoa | null
  }
  if (snap.prevPlanSel === sel) {
    const val = snap.prevPlanVal as PreparedSoa | null
    snap.prevPlanSel = snap.lastPlanSel
    snap.prevPlanVal = snap.lastPlanVal
    snap.lastPlanSel = sel
    snap.lastPlanVal = val
    return val
  }
  const found = snap.resolvedPlans?.get(sel) as PreparedSoa | null | undefined
  if (found !== undefined) {
    pushInlinePlan(snap, sel, found, false)
  }
  return found
}
