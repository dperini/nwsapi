import type { AttrIndex } from '../../cache/soa/attr.mts'
import { applyMutations, getSoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot, SoaStateCell } from '../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import { scanElemSoa } from './elem-cache.mts'
import type { Arm, ResolvedStep } from './plan.mts'
import { buildPreparedSoa } from './prepare.mts'
import { copyNodes, runSoaMode, scanDocSoa } from './exec.mts'

const RESOLVED_PLAN_LIMIT = 256

export type PreparedMode =
  | { kind: 'empty' }
  | { kind: 'exact'; bucket: Int32Array; pureIdSingle: boolean }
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
}

function isSoaEnabled(engine: EngineState): boolean {
  return (
    !engine.Config.LEGACY &&
    engine.HTML_DOCUMENT &&
    !engine.QUIRKS_MODE &&
    !engine.hasExtensions
  )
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

function cacheResolvedPlan(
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
  if (useElemMap) {
    snap.lastElemPlanSel = sel
    snap.lastElemPlanVal = prepared
  } else {
    snap.lastPlanSel = sel
    snap.lastPlanVal = prepared
  }
}

function getReadySnap(
  engine: EngineState,
  ctx: EngineContext,
  isDoc: boolean,
): SoaSnapshot | undefined {
  if (
    !engine.primordials.MapCtor ||
    !isSoaEnabled(engine) ||
    (!isDoc && ctx.nodeType !== 1)
  ) {
    return undefined
  }
  const doc = isDoc ? (ctx as Document) : ctx.ownerDocument
  return doc ? getSoaSnapshot(engine, doc) : undefined
}

function syncIdsDupesMode(engine: EngineState, snap: SoaSnapshot): void {
  const cur = Boolean(engine.Config.IDS_DUPES)
  if (snap.lastIdsDupes !== cur) {
    snap.lastIdsDupes = cur
    snap.resolvedPlans = null
    snap.elemPlans = null
    snap.lastPlanSel = null
    snap.lastPlanVal = null
    snap.lastElemPlanSel = null
    snap.lastElemPlanVal = null
    snap.matchedDenseBytes = 0
  }
}

function lookupCachedPlan(
  snap: SoaSnapshot,
  sel: string,
  useElemMap: boolean,
): PreparedSoa | null | undefined {
  if (useElemMap) {
    if (snap.lastElemPlanSel === sel) {
      return snap.lastElemPlanVal as PreparedSoa | null
    }
    const found = snap.elemPlans?.get(sel) as PreparedSoa | null | undefined
    if (found !== undefined) {
      snap.lastElemPlanSel = sel
      snap.lastElemPlanVal = found
    }
    return found
  }
  if (snap.lastPlanSel === sel) {
    return snap.lastPlanVal as PreparedSoa | null
  }
  const found = snap.resolvedPlans?.get(sel) as PreparedSoa | null | undefined
  if (found !== undefined) {
    snap.lastPlanSel = sel
    snap.lastPlanVal = found
  }
  return found
}

function getPreparedForSnap(
  engine: EngineState,
  snap: SoaSnapshot,
  sel: string,
  docRooted: boolean,
  ctx: EngineContext,
): PreparedSoa | undefined {
  syncIdsDupesMode(engine, snap)
  const useElemMap = !engine.Config.IDS_DUPES && !docRooted
  let prepared = lookupCachedPlan(snap, sel, useElemMap)
  if (prepared === undefined) {
    prepared = buildPreparedSoa(engine, snap, sel, ctx, docRooted)
    if (prepared === undefined) {
      return undefined
    }
    cacheResolvedPlan(snap, sel, prepared, useElemMap)
  }
  if (!prepared) {
    return undefined
  }
  if (prepared.formFlags !== null) {
    const doc = docRooted ? (ctx as Document) : ctx.ownerDocument!
    if (doc.designMode === 'on') {
      return undefined
    }
  }
  return prepared
}

/**
 * Evaluates a selector directly against an ALREADY-VALIDATED `snap` (zero
 * `MutationObserver.takeRecords()` calls). Used by `SelectorSet`, `batch()`,
 * `count()`, `forEach()`, and `selectReadonly()`.
 */
export function scanSoaOnSnap(
  engine: EngineState,
  snap: SoaSnapshot,
  sel: string,
  ctx: EngineContext,
  isDoc: boolean,
  firstOnly: boolean,
  readonlyView = false,
): Element[] | Element | null | undefined {
  if (!isSoaEnabled(engine) || (!isDoc && ctx.nodeType !== 1)) {
    return undefined
  }
  const prepared = getPreparedForSnap(engine, snap, sel, isDoc, ctx)
  if (!prepared) {
    return undefined
  }
  return isDoc
    ? scanDocSoa(engine, snap, prepared, firstOnly, readonlyView)
    : scanElemSoa(
        engine,
        snap,
        prepared,
        ctx as Element,
        firstOnly,
        runSoaMode,
        readonlyView,
      )
}

function scanSoa(
  engine: EngineState,
  sel: string,
  ctx: EngineContext,
  firstOnly: boolean,
  readonlyView = false,
): Element[] | Element | null | undefined {
  const isDoc = ctx === engine.doc || ctx.nodeType === 9
  const snap = getReadySnap(engine, ctx, isDoc)
  if (!snap) {
    return undefined
  }
  const prepared = getPreparedForSnap(engine, snap, sel, isDoc, ctx)
  if (!prepared) {
    return undefined
  }
  return isDoc
    ? scanDocSoa(engine, snap, prepared, firstOnly, readonlyView)
    : scanElemSoa(
        engine,
        snap,
        prepared,
        ctx as Element,
        firstOnly,
        runSoaMode,
        readonlyView,
      )
}

function pickInlineNodes(
  prepared: PreparedSoa | null | undefined,
  doc: Document,
  ctx: EngineContext,
  isDoc: boolean,
): Element[] | undefined {
  if (!prepared || (prepared.formFlags !== null && doc.designMode === 'on')) {
    return undefined
  }
  if (isDoc) {
    return prepared.matchedNodes !== null ? prepared.matchedNodes : undefined
  }
  if (prepared.lastElemCtx === ctx && prepared.lastElemNodes !== null) {
    return prepared.lastElemNodes
  }
  return undefined
}

function flushInlineCell(cell: SoaStateCell): SoaSnapshot | undefined {
  if (cell.current.kind !== 'ready') {
    return undefined
  }
  if (cell.frozenBatchDepth === 0) {
    const records = cell.current.observer.takeRecords()
    if (records.length > 0) {
      applyMutations(cell, records)
      if (cell.current.kind !== 'ready') {
        return undefined
      }
    }
  }
  return cell.current.snapshot
}

/**
 * Fast inline cache hit path: performs AT MOST ONE `observer.takeRecords()`
 * (and ZERO inside `nw.batch()`), checks BOTH the 1-entry inline slot AND
 * `resolvedPlans`/`elemPlans` directly so alternating warm selectors never
 * trigger a second `takeRecords()`!
 */
function getInlineMatched(
  engine: EngineState,
  sel: string,
  ctx: EngineContext,
): { nodes?: Element[]; snap?: SoaSnapshot; isDoc: boolean } {
  const isDoc = ctx === engine.doc
  const doc = isDoc ? ctx : ctx.nodeType === 1 ? ctx.ownerDocument : null
  if (doc === null || engine.soaLastDoc !== doc || !isSoaEnabled(engine)) {
    return { isDoc }
  }
  const cell = engine.soaLastState as SoaStateCell | undefined
  const snap = cell ? flushInlineCell(cell) : undefined
  if (snap === undefined) {
    return { isDoc }
  }
  if (snap.lastIdsDupes !== Boolean(engine.Config.IDS_DUPES)) {
    syncIdsDupesMode(engine, snap)
    return { snap, isDoc }
  }
  const useElemMap = !engine.Config.IDS_DUPES && !isDoc
  const prepared = lookupCachedPlan(snap, sel, useElemMap)
  const nodes = pickInlineNodes(prepared, doc as Document, ctx, isDoc)
  return nodes !== undefined ? { nodes, snap, isDoc } : { snap, isDoc }
}

/**
 * Runs a SoA-accelerated `select` query, returning `undefined` to fall back.
 */
export function selectSoa(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): Element[] | undefined {
  const hit = getInlineMatched(engine, selector, context)
  if (hit.nodes !== undefined) {
    return copyNodes(hit.nodes)
  }
  if (hit.snap !== undefined) {
    return scanSoaOnSnap(
      engine,
      hit.snap,
      selector,
      context,
      hit.isDoc,
      false,
      false,
    ) as Element[] | undefined
  }
  return scanSoa(engine, selector, context, false, false) as
    | Element[]
    | undefined
}

/**
 * Zero-copy readonly `select` query (returns the cached `readonly Element[]`
 * without `Array.prototype.slice()` allocation when available).
 */
export function selectSoaReadonly(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): readonly Element[] | undefined {
  const hit = getInlineMatched(engine, selector, context)
  if (hit.nodes !== undefined) {
    return hit.nodes
  }
  if (hit.snap !== undefined) {
    return scanSoaOnSnap(
      engine,
      hit.snap,
      selector,
      context,
      hit.isDoc,
      false,
      true,
    ) as readonly Element[] | undefined
  }
  return scanSoa(engine, selector, context, false, true) as
    | readonly Element[]
    | undefined
}

/**
 * Runs a SoA-accelerated `first` query, returning `undefined` to fall back.
 */
export function firstSoa(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): Element | null | undefined {
  const hit = getInlineMatched(engine, selector, context)
  if (hit.nodes !== undefined) {
    return hit.nodes.length > 0 ? hit.nodes[0]! : null
  }
  if (hit.snap !== undefined) {
    return scanSoaOnSnap(
      engine,
      hit.snap,
      selector,
      context,
      hit.isDoc,
      true,
      false,
    ) as Element | null | undefined
  }
  return scanSoa(engine, selector, context, true, false) as
    | Element
    | null
    | undefined
}
