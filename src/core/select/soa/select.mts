import { getSoaSnapshot, syncSoaCell } from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot, SoaStateCell } from '../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import { countElemSoaFast, scanElemSoa } from './elem-cache.mts'
import { copyNodes, countModeFast, runSoaMode, scanDocSoa } from './exec.mts'
import {
  cacheResolvedPlan,
  lookupCachedPlan,
  syncIdsDupesMode,
} from './cache.mts'
import type { PreparedMode, PreparedSoa } from './cache.mts'
import { buildPreparedSoa } from './prepare.mts'

export { lookupCachedPlan, syncIdsDupesMode }
export type { PreparedMode, PreparedSoa }

/**
 * Returns `true` when SoA acceleration is active for `engine`.
 */
export function isSoaEnabled(engine: EngineState): boolean {
  return (
    !engine.Config.LEGACY &&
    engine.HTML_DOCUMENT &&
    !engine.QUIRKS_MODE &&
    !engine.hasExtensions
  )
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
    if (prepared.matchedNodes !== null) {
      return prepared.matchedNodes.length
    }
    const fast = countModeFast(
      engine,
      snap,
      prepared.mode,
      0,
      snap.nodes.length,
      true,
    )
    if (fast >= 0) {
      return fast
    }
    const res = scanDocSoa(engine, snap, prepared, false, true) as Element[]
    return res.length
  }
  const fastElem = countElemSoaFast(engine, snap, prepared, ctx as Element)
  if (fastElem === undefined) {
    return undefined
  }
  if (fastElem >= 0) {
    return fastElem
  }
  const res = scanElemSoa(
    engine,
    snap,
    prepared,
    ctx as Element,
    false,
    runSoaMode,
    true,
  ) as Element[] | undefined
  return res !== undefined ? res.length : undefined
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

// Zero-allocation scratch slots for `probeInlineCache`
let inlineSnap: SoaSnapshot | undefined
let inlinePrepared: PreparedSoa | undefined
let inlineIsDoc = false

/**
 * Probes the inline SoA snapshot + 2-slot plan cache with AT MOST ONE
 * `observer.takeRecords()` (ZERO inside `batch()` or with `DOM_HOOKS` when
 * clean) and ZERO wrapper object allocations.
 */
function probeInlineCache(
  engine: EngineState,
  sel: string,
  ctx: EngineContext,
): boolean {
  inlineSnap = undefined
  inlinePrepared = undefined
  const isDoc = ctx === engine.doc
  inlineIsDoc = isDoc
  const doc = isDoc ? ctx : ctx.nodeType === 1 ? ctx.ownerDocument : null
  if (doc === null || engine.soaLastDoc !== doc || !isSoaEnabled(engine)) {
    return false
  }
  const cell = engine.soaLastState as SoaStateCell | undefined
  if (!cell || cell.current.kind !== 'ready') {
    return false
  }
  syncSoaCell(engine, doc as Document, cell)
  if (cell.current.kind !== 'ready') {
    return false
  }
  const snap = cell.current.snapshot
  inlineSnap = snap
  if (snap.lastIdsDupes !== Boolean(engine.Config.IDS_DUPES)) {
    syncIdsDupesMode(engine, snap)
    return true
  }
  const useElemMap = !engine.Config.IDS_DUPES && !isDoc
  const prepared = lookupCachedPlan(snap, sel, useElemMap)
  if (
    prepared &&
    (prepared.formFlags === null || (doc as Document).designMode !== 'on')
  ) {
    inlinePrepared = prepared
  }
  return true
}

/**
 * Runs a SoA-accelerated `select` query, returning `undefined` to fall back.
 */
export function selectSoa(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): Element[] | undefined {
  if (probeInlineCache(engine, selector, context)) {
    const p = inlinePrepared
    if (p !== undefined) {
      if (inlineIsDoc) {
        if (p.matchedNodes !== null) {
          return copyNodes(p.matchedNodes)
        }
      } else if (p.lastElemCtx === context && p.lastElemNodes !== null) {
        return copyNodes(p.lastElemNodes)
      }
    }
    return scanSoaOnSnap(
      engine,
      inlineSnap!,
      selector,
      context,
      inlineIsDoc,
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
  if (probeInlineCache(engine, selector, context)) {
    const p = inlinePrepared
    if (p !== undefined) {
      if (inlineIsDoc) {
        if (p.matchedNodes !== null) {
          return p.matchedNodes
        }
      } else if (p.lastElemCtx === context && p.lastElemNodes !== null) {
        return p.lastElemNodes
      }
    }
    return scanSoaOnSnap(
      engine,
      inlineSnap!,
      selector,
      context,
      inlineIsDoc,
      false,
      true,
    ) as readonly Element[] | undefined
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
  if (probeInlineCache(engine, selector, context)) {
    const p = inlinePrepared
    if (p !== undefined) {
      if (inlineIsDoc) {
        if (p.matchedNodes !== null) {
          return p.matchedNodes.length
        }
      } else if (p.lastElemCtx === context && p.lastElemNodes !== null) {
        return p.lastElemNodes.length
      }
    }
    return countSoaOnSnap(engine, inlineSnap!, selector, context, inlineIsDoc)
  }
  const isDoc = context === engine.doc || context.nodeType === 9
  const snap = getReadySnap(engine, context, isDoc)
  return snap
    ? countSoaOnSnap(engine, snap, selector, context, isDoc)
    : undefined
}

/**
 * Runs a SoA-accelerated `first` query ONLY when a ready `SoaSnapshot` is
 * already active for `context`'s document (zero warming side-effects).
 */
export function firstSoaIfReady(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): Element | null | undefined {
  if (!probeInlineCache(engine, selector, context)) {
    return undefined
  }
  const p = inlinePrepared
  if (p !== undefined) {
    if (inlineIsDoc) {
      if (p.matchedNodes !== null) {
        return p.matchedNodes.length > 0 ? p.matchedNodes[0]! : null
      }
      if (p.firstNode !== undefined) {
        return p.firstNode
      }
    } else {
      if (p.lastElemFirstCtx === context && p.lastElemFirstNode !== undefined) {
        return p.lastElemFirstNode
      }
      if (p.lastElemCtx === context && p.lastElemNodes !== null) {
        return p.lastElemNodes.length > 0 ? p.lastElemNodes[0]! : null
      }
    }
  }
  return scanSoaOnSnap(
    engine,
    inlineSnap!,
    selector,
    context,
    inlineIsDoc,
    true,
    false,
  ) as Element | null | undefined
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
