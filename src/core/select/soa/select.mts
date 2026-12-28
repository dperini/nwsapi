import {
  PLAN_FLAG_BUCKET_DIRTY,
  PLAN_FLAG_USES_SCOPE,
} from '../../cache/soa/evict/evict.mts'
import {
  getOwnerDocumentForRoot,
  getReadySoaSnapshotIfReady,
  getSoaSnapshot,
  isSoaRoot,
  resolveElementRoot,
} from '../../cache/soa/snapshot.mts'
import type { SoaRoot, SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import { countElemSoaFast, scanElemSoa } from './elem-cache.mts'
import { copyNodes, countModeFast, runSoaMode, scanDocSoa } from './exec.mts'
import {
  cacheResolvedPlan,
  evictSinglePlan,
  lookupCachedPlan,
  lookupFastHookCount,
  lookupFastHookNodes,
  recordFastHookCount,
  syncIdsDupesMode,
} from './cache.mts'
import type { PreparedMode, PreparedSoa } from './cache.mts'
import { flushPreparedDirty } from './delta/delta.mts'
import {
  getInlineCachedFirst,
  getInlineCachedNodes,
  getInlineIsDoc,
  getInlinePrepared,
  getInlineSnap,
  isSoaEnabled,
  probeInlineCache,
} from './inline.mts'
import { buildPreparedSoa } from './prepare.mts'
import { getEligiblePlan } from './plan/plan.mts'

export {
  getInlinePrepared,
  getInlineSnap,
  isSoaEnabled,
  lookupCachedPlan,
  probeInlineCache,
  syncIdsDupesMode,
}
export type { PreparedMode, PreparedSoa }

function getReadySnap(
  engine: EngineState,
  ctx: EngineContext,
  isRoot: boolean,
): SoaSnapshot | undefined {
  if (
    !engine.primordials.MapCtor ||
    !isSoaEnabled(engine) ||
    (!isRoot && ctx.nodeType !== 1)
  ) {
    return undefined
  }
  const root = isRoot ? (ctx as SoaRoot) : resolveElementRoot(ctx as Element)
  return root ? getSoaSnapshot(engine, root) : undefined
}

export function isPreparedDirty(prepared: PreparedSoa): boolean {
  return (
    prepared.dirtyTailCut >= 0 ||
    prepared.dirtyHi > prepared.dirtyLo ||
    prepared.dirtyEulerSlots !== null ||
    (prepared.flags & PLAN_FLAG_BUCKET_DIRTY) !== 0
  )
}

export function isPreparedUsable(
  prepared: PreparedSoa | null,
  snap: SoaSnapshot,
  docRooted: boolean,
  ctx: EngineContext,
): prepared is PreparedSoa {
  if (
    !prepared ||
    ((prepared.flags & PLAN_FLAG_USES_SCOPE) !== 0 &&
      (!docRooted || snap.isShadowRoot))
  ) {
    return false
  }
  if (prepared.formFlags !== null) {
    const doc = isSoaRoot(ctx)
      ? getOwnerDocumentForRoot(ctx)
      : ctx.ownerDocument
    if (doc?.designMode === 'on') {
      return false
    }
  }
  return true
}

export function getPreparedForSnap(
  engine: EngineState,
  snap: SoaSnapshot,
  sel: string,
  docRooted: boolean,
  ctx: EngineContext,
): PreparedSoa | undefined {
  syncIdsDupesMode(engine, snap)
  const useElemMap = !engine.Config.IDS_DUPES && !docRooted
  let prepared = lookupCachedPlan(snap, sel, useElemMap)
  if (prepared && isPreparedDirty(prepared)) {
    if (!flushPreparedDirty(engine, snap, prepared)) {
      evictSinglePlan(snap, sel, prepared, useElemMap)
      prepared = undefined
    }
  }
  if (prepared === undefined) {
    prepared = buildPreparedSoa(engine, snap, sel, ctx, docRooted)
    if (prepared === undefined) {
      return undefined
    }
    cacheResolvedPlan(snap, sel, prepared, useElemMap)
  }
  return isPreparedUsable(prepared, snap, docRooted, ctx) ? prepared : undefined
}

/**
 * Evaluates a selector directly against an ALREADY-VALIDATED `snap` (zero
 * `MutationObserver.takeRecords()` calls).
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

/**
 * Zero-allocation count directly on an already-validated `snap`.
 */
export function countSoaOnSnap(
  engine: EngineState,
  snap: SoaSnapshot,
  sel: string,
  ctx: EngineContext,
  isDoc: boolean,
): number | undefined {
  if (!isSoaEnabled(engine) || (!isDoc && ctx.nodeType !== 1)) {
    return undefined
  }
  const prepared = getPreparedForSnap(engine, snap, sel, isDoc, ctx)
  if (!prepared) {
    return undefined
  }
  if (isDoc) {
    let out: number
    if (prepared.matchedNodes !== null) {
      out = prepared.matchedNodes.length
    } else {
      const fast = countModeFast(
        engine,
        snap,
        prepared.mode,
        0,
        snap.nodes.length,
        true,
      )
      out =
        fast >= 0
          ? fast
          : (scanDocSoa(engine, snap, prepared, false, true) as Element[])
              .length
    }
    if (prepared.formFlags === null) {
      recordFastHookCount(engine, sel, ctx, out)
    }
    return out
  }
  const fastElem = countElemSoaFast(engine, snap, prepared, ctx as Element)
  if (fastElem === undefined) {
    return undefined
  }
  let out: number
  if (fastElem >= 0) {
    out = fastElem
  } else {
    const res = scanElemSoa(
      engine,
      snap,
      prepared,
      ctx as Element,
      false,
      runSoaMode,
      true,
    ) as Element[] | undefined
    if (res === undefined) {
      return undefined
    }
    out = res.length
  }
  if (prepared.formFlags === null) {
    recordFastHookCount(engine, sel, ctx, out)
  }
  return out
}

function scanSoa(
  engine: EngineState,
  sel: string,
  ctx: EngineContext,
  firstOnly: boolean,
  readonlyView = false,
): Element[] | Element | null | undefined {
  const isRoot = ctx === engine.doc || isSoaRoot(ctx)
  if (!getEligiblePlan(engine, sel, ctx, isRoot)) {
    return undefined
  }
  const snap = getReadySnap(engine, ctx, isRoot)
  if (!snap) {
    return undefined
  }
  const prepared = getPreparedForSnap(engine, snap, sel, isRoot, ctx)
  if (!prepared) {
    return undefined
  }
  return isRoot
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

function shouldRetryElementInOtherRoot(
  engine: EngineState,
  context: EngineContext,
): boolean {
  const elRoot = resolveElementRoot(context as Element)
  return elRoot !== null && elRoot !== engine.soaLastDoc
}

function firstSoaOnOtherReadyRoot(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): Element | null | undefined {
  if (!isSoaEnabled(engine)) {
    return undefined
  }
  const isRoot = context === engine.doc || isSoaRoot(context)
  const root = isRoot
    ? (context as SoaRoot)
    : context.nodeType === 1
      ? resolveElementRoot(context as Element)
      : null
  if (!root || root === engine.soaLastDoc) {
    return undefined
  }
  const readySnap = getReadySoaSnapshotIfReady(engine, root)
  return readySnap
    ? (scanSoaOnSnap(
        engine,
        readySnap,
        selector,
        context,
        isRoot,
        true,
        false,
      ) as Element | null | undefined)
    : undefined
}

/**
 * Runs a SoA-accelerated `select` query, returning `undefined` to fall back.
 */
export function selectSoa(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): Element[] | undefined {
  const fast = lookupFastHookNodes(engine, selector, context)
  if (fast !== null) {
    return copyNodes(fast)
  }
  if (probeInlineCache(engine, selector, context)) {
    const hit = getInlineCachedNodes(engine, selector, context)
    if (hit !== null) {
      return copyNodes(hit)
    }
    const isRoot = getInlineIsDoc()
    const out = scanSoaOnSnap(
      engine,
      getInlineSnap()!,
      selector,
      context,
      isRoot,
      false,
      false,
    ) as Element[] | undefined
    if (
      out !== undefined ||
      isRoot ||
      !shouldRetryElementInOtherRoot(engine, context)
    ) {
      return out
    }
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
  const fast = lookupFastHookNodes(engine, selector, context, true)
  if (fast !== null) {
    return fast
  }
  if (probeInlineCache(engine, selector, context)) {
    const hit = getInlineCachedNodes(engine, selector, context, true)
    if (hit !== null) {
      return hit
    }
    const isRoot = getInlineIsDoc()
    const out = scanSoaOnSnap(
      engine,
      getInlineSnap()!,
      selector,
      context,
      isRoot,
      false,
      true,
    ) as readonly Element[] | undefined
    if (
      out !== undefined ||
      isRoot ||
      !shouldRetryElementInOtherRoot(engine, context)
    ) {
      return out
    }
  }
  return scanSoa(engine, selector, context, false, true) as
    | readonly Element[]
    | undefined
}

/**
 * Zero-allocation `count` query via SoA, returning `undefined` to fall back.
 */
export function countSoa(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): number | undefined {
  const fastCount = lookupFastHookCount(engine, selector, context)
  if (fastCount >= 0) {
    return fastCount
  }
  const fast = lookupFastHookNodes(engine, selector, context)
  if (fast !== null) {
    return fast.length
  }
  if (probeInlineCache(engine, selector, context)) {
    const hit = getInlineCachedNodes(engine, selector, context)
    if (hit !== null) {
      return hit.length
    }
    const isRoot = getInlineIsDoc()
    const out = countSoaOnSnap(
      engine,
      getInlineSnap()!,
      selector,
      context,
      isRoot,
    )
    if (
      out !== undefined ||
      isRoot ||
      !shouldRetryElementInOtherRoot(engine, context)
    ) {
      return out
    }
  }
  const isRoot = context === engine.doc || isSoaRoot(context)
  const snap = getReadySnap(engine, context, isRoot)
  return snap
    ? countSoaOnSnap(engine, snap, selector, context, isRoot)
    : undefined
}

/**
 * Runs a SoA-accelerated `first` query ONLY when a ready `SoaSnapshot` is
 * already active for `context`'s root (zero warming side-effects).
 */
export function firstSoaIfReady(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): Element | null | undefined {
  const fast = lookupFastHookNodes(engine, selector, context)
  if (fast !== null) {
    return fast.length > 0 ? fast[0]! : null
  }
  if (probeInlineCache(engine, selector, context)) {
    const cached = getInlineCachedFirst(context)
    if (cached !== undefined) {
      return cached
    }
    const isRoot = getInlineIsDoc()
    const out = scanSoaOnSnap(
      engine,
      getInlineSnap()!,
      selector,
      context,
      isRoot,
      true,
      false,
    ) as Element | null | undefined
    if (out !== undefined || isRoot) {
      return out
    }
    return firstSoaOnOtherReadyRoot(engine, selector, context)
  }
  return firstSoaOnOtherReadyRoot(engine, selector, context)
}

/**
 * Runs a SoA-accelerated `first` query, returning `undefined` to fall back.
 */
export function firstSoa(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): Element | null | undefined {
  const ready = firstSoaIfReady(engine, selector, context)
  if (ready !== undefined) {
    return ready
  }
  return scanSoa(engine, selector, context, true, false) as
    | Element
    | null
    | undefined
}
