import type { AttrIndex } from '../../cache/soa/attr/attr.mts'
import { getDomHookVersion } from '../../cache/soa/dom-hooks.mts'
import { clearPlanCaches } from '../../cache/soa/evict/evict.mts'
import {
  registerPlanIndex,
  tombstonePlanEntry,
} from '../../cache/soa/evict/plan-index.mts'
import type { PlanIndexEntry } from '../../cache/soa/evict/plan-index.mts'
import type { SoaSnapshot, SoaStateCell } from '../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import type { Arm, ResolvedStep } from './plan/plan.mts'

const RESOLVED_PLAN_LIMIT = 256

export type PreparedMode =
  | { kind: 'empty' }
  | {
      kind: 'exact'
      bucket: Int32Array
      pureIdSingle: boolean
      srcTagId?: number | undefined
      srcClassId?: number | undefined
      srcAttrIdx?: AttrIndex | undefined
      srcAttrExact?: string | undefined
    }
  | {
      kind: 'bitset'
      posBitsets: Uint32Array[]
      negBitsets: Uint32Array[] | null
    }
  | {
      kind: 'bitsetUnion'
      bitsets: Uint32Array[]
    }
  | { kind: 'hasChild'; arm: Arm<ResolvedStep>; bucket: Int32Array | null }
  | {
      kind: 'spanned'
      arm: Arm<ResolvedStep>
      bucket: Int32Array
      spans: number[]
      spansDirty?: boolean | undefined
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
  usesScope: boolean
  matchedDense: Int32Array | null
  matchedNodes: Element[] | null
  matchedNodesShared: boolean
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
  depUnknownTag: boolean
  depAllClasses: boolean
  ancDepClassLo: number
  ancDepClassHi: number
  ancDepClassOverflow: boolean
  ancDepUnknownClass: boolean
  ancDepAllClasses: boolean
  ancDepAttrs: string[] | null
  depId: boolean
  depForm: boolean
  depPosStart: boolean
  depPosEnd: boolean
  depHasChild: boolean
  depHasSib: boolean
  depSibComb: boolean
  depAttrs: string[] | null
  subjTagId: number
  subjTagUnknown: boolean
  subjClassLo: number
  subjClassHi: number
  subjClassUnknown: boolean
  subjId: boolean
  subjWildcard: boolean
  combScope: 0 | 1 | 2
  dirtyLo: number
  dirtyHi: number
  dirtyTailCut: number
  dirtyEulerSlots: number[] | null
  bucketDirty: boolean
  spansNeedRefresh: boolean
  _idxEntry?: PlanIndexEntry | null
}

function isBitsetPlan(plan: PreparedSoa | null | undefined): boolean {
  const kind = plan?.mode.kind
  return kind === 'bitset' || kind === 'bitsetUnion'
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

export function evictSinglePlan(
  snap: SoaSnapshot,
  sel: string,
  plan: PreparedSoa,
  useElemMap: boolean,
): void {
  tombstonePlanEntry(plan)
  subtractPlanBytes(snap, plan)
  const plans = (useElemMap ? snap.elemPlans : snap.resolvedPlans) as Map<
    string,
    PreparedSoa | null
  > | null
  if (plans?.delete(sel) && isBitsetPlan(plan) && snap.bitsetPlanCount > 0) {
    snap.bitsetPlanCount--
  }
  if (useElemMap) {
    if (snap.lastElemPlanSel === sel) {
      snap.lastElemPlanSel = null
      snap.lastElemPlanVal = null
    }
    if (snap.prevElemPlanSel === sel) {
      snap.prevElemPlanSel = null
      snap.prevElemPlanVal = null
    }
  } else {
    if (snap.lastPlanSel === sel) {
      snap.lastPlanSel = null
      snap.lastPlanVal = null
    }
    if (snap.prevPlanSel === sel) {
      snap.prevPlanSel = null
      snap.prevPlanVal = null
    }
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
      tombstonePlanEntry(oldest)
      subtractPlanBytes(snap, oldest)
      if (isBitsetPlan(oldest) && snap.bitsetPlanCount > 0) {
        snap.bitsetPlanCount--
      }
    }
    plans.delete(oldestKey)
  }
  const existing = plans.get(sel)
  if (existing) {
    tombstonePlanEntry(existing)
  }
  if (isBitsetPlan(existing) && snap.bitsetPlanCount > 0) {
    snap.bitsetPlanCount--
  }
  if (isBitsetPlan(prepared)) {
    snap.bitsetPlanCount++
  }
  plans.set(sel, prepared)
  registerPlanIndex(snap, sel, prepared, useElemMap)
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
 * 2-slot read-only inline plan lookup backed by `resolvedPlans`/`elemPlans`
 * (avoids 4 V8 write barriers per call on alternating 2-selector workloads).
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
      return snap.prevElemPlanVal as PreparedSoa | null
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
    return snap.prevPlanVal as PreparedSoa | null
  }
  const found = snap.resolvedPlans?.get(sel) as PreparedSoa | null | undefined
  if (found !== undefined) {
    pushInlinePlan(snap, sel, found, false)
  }
  return found
}

/**
 * 2-slot `DOM_HOOKS` inline result lookup (skips `probeInlineCache` entirely
 * when `globalHookVersion` is unchanged).
 */
export function lookupFastHookNodes(
  engine: EngineState,
  selector: string,
  context: EngineContext,
  readonly = false,
): Element[] | null {
  if (engine.soaFastVer !== getDomHookVersion()) {
    return null
  }
  if (engine.soaFastSel1 === selector && engine.soaFastCtx1 === context) {
    if (readonly && engine.soaFastPlan1 !== null) {
      ;(engine.soaFastPlan1 as PreparedSoa).matchedNodesShared = true
    }
    return engine.soaFastNodes1
  }
  if (engine.soaFastSel2 === selector && engine.soaFastCtx2 === context) {
    if (readonly && engine.soaFastPlan2 !== null) {
      ;(engine.soaFastPlan2 as PreparedSoa).matchedNodesShared = true
    }
    return engine.soaFastNodes2
  }
  return null
}

/**
 * Populates the 2-slot `DOM_HOOKS` inline result cache on `engine`.
 */
export function recordFastHookHit(
  engine: EngineState,
  selector: string,
  context: EngineContext,
  nodes: Element[],
  plan: PreparedSoa | null = null,
): void {
  const cell = engine.soaLastState as SoaStateCell | undefined
  if (!engine.Config['DOM_HOOKS'] || !cell || !cell.domHooksActive) {
    return
  }
  const ver = getDomHookVersion()
  if (cell.lastHookVersion !== ver) {
    return
  }
  if (engine.soaFastVer !== ver) {
    engine.soaFastVer = ver
    engine.soaFastSel1 = selector
    engine.soaFastCtx1 = context
    engine.soaFastNodes1 = nodes
    engine.soaFastPlan1 = plan
    engine.soaFastSel2 = null
    engine.soaFastCtx2 = null
    engine.soaFastNodes2 = null
    engine.soaFastPlan2 = null
    return
  }
  if (engine.soaFastSel1 === selector && engine.soaFastCtx1 === context) {
    engine.soaFastNodes1 = nodes
    engine.soaFastPlan1 = plan
    return
  }
  if (engine.soaFastSel2 === selector && engine.soaFastCtx2 === context) {
    engine.soaFastNodes2 = nodes
    engine.soaFastPlan2 = plan
    return
  }
  engine.soaFastSel2 = engine.soaFastSel1
  engine.soaFastCtx2 = engine.soaFastCtx1
  engine.soaFastNodes2 = engine.soaFastNodes1
  engine.soaFastPlan2 = engine.soaFastPlan1
  engine.soaFastSel1 = selector
  engine.soaFastCtx1 = context
  engine.soaFastNodes1 = nodes
  engine.soaFastPlan1 = plan
}

/**
 * 2-slot `DOM_HOOKS` inline count lookup (avoids `probeInlineCache` when
 * `globalHookVersion` is unchanged).
 */
export function lookupFastHookCount(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): number {
  if (engine.soaFastCountVer !== getDomHookVersion()) {
    return -1
  }
  if (
    engine.soaFastCountSel1 === selector &&
    engine.soaFastCountCtx1 === context
  ) {
    return engine.soaFastCountVal1
  }
  if (
    engine.soaFastCountSel2 === selector &&
    engine.soaFastCountCtx2 === context
  ) {
    return engine.soaFastCountVal2
  }
  return -1
}

/**
 * Populates the 2-slot `DOM_HOOKS` inline count cache on `engine`.
 */
export function recordFastHookCount(
  engine: EngineState,
  selector: string,
  context: EngineContext,
  count: number,
): void {
  const cell = engine.soaLastState as SoaStateCell | undefined
  if (!engine.Config['DOM_HOOKS'] || !cell || !cell.domHooksActive) {
    return
  }
  const ver = getDomHookVersion()
  if (cell.lastHookVersion !== ver) {
    return
  }
  if (engine.soaFastCountVer !== ver) {
    engine.soaFastCountVer = ver
    engine.soaFastCountSel1 = selector
    engine.soaFastCountCtx1 = context
    engine.soaFastCountVal1 = count
    engine.soaFastCountSel2 = null
    engine.soaFastCountCtx2 = null
    engine.soaFastCountVal2 = -1
    return
  }
  if (
    engine.soaFastCountSel1 === selector &&
    engine.soaFastCountCtx1 === context
  ) {
    engine.soaFastCountVal1 = count
    return
  }
  if (
    engine.soaFastCountSel2 === selector &&
    engine.soaFastCountCtx2 === context
  ) {
    engine.soaFastCountVal2 = count
    return
  }
  engine.soaFastCountSel2 = engine.soaFastCountSel1
  engine.soaFastCountCtx2 = engine.soaFastCountCtx1
  engine.soaFastCountVal2 = engine.soaFastCountVal1
  engine.soaFastCountSel1 = selector
  engine.soaFastCountCtx1 = context
  engine.soaFastCountVal1 = count
}
