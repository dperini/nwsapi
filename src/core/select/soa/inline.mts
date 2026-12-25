import {
  PLAN_FLAG_BUCKET_DIRTY,
  PLAN_FLAG_MATCHED_SHARED,
} from '../../cache/soa/evict/evict.mts'
import {
  getNodeDense,
  getOwnerDocumentForRoot,
  isShadowRoot,
  isSoaRoot,
  syncSoaCell,
} from '../../cache/soa/snapshot.mts'
import type {
  SoaRoot,
  SoaSnapshot,
  SoaStateCell,
} from '../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import {
  evictSinglePlan,
  lookupCachedPlan,
  recordFastHookHit,
  syncIdsDupesMode,
} from './cache.mts'
import type { PreparedSoa } from './cache.mts'
import { flushPreparedDirty } from './delta/delta.mts'

/**
 * Returns `true` when SoA acceleration is active for `engine`.
 */
export function isSoaEnabled(engine: EngineState): boolean {
  return (
    !engine.Config.LEGACY &&
    engine.HTML_DOCUMENT &&
    !engine.QUIRKS_MODE &&
    !engine.hasExtensions &&
    !engine.customResolvers &&
    !engine.customSyntax
  )
}

// Zero-allocation scratch slots for `probeInlineCache`
let inlineSnap: SoaSnapshot | undefined
let inlinePrepared: PreparedSoa | undefined
let inlineIsDoc = false

export function getInlineSnap(): SoaSnapshot | undefined {
  const s = inlineSnap
  inlineSnap = undefined
  return s
}

export function getInlinePrepared(): PreparedSoa | undefined {
  const p = inlinePrepared
  inlinePrepared = undefined
  return p
}

export function clearInlineSlots(): void {
  inlineSnap = undefined
  inlinePrepared = undefined
}

export function getInlineIsDoc(): boolean {
  return inlineIsDoc
}

function resolveInlineRoot(
  engine: EngineState,
  ctx: EngineContext,
): SoaRoot | null {
  if (ctx === engine.doc) {
    inlineIsDoc = true
    return ctx as Document
  }
  if (isSoaRoot(ctx)) {
    inlineIsDoc = true
    return ctx
  }
  inlineIsDoc = false
  if (ctx.nodeType !== 1) {
    return null
  }
  const last = engine.soaLastDoc
  return last && (last === ctx.ownerDocument || isShadowRoot(last))
    ? last
    : null
}

function resolveInlinePrepared(
  engine: EngineState,
  snap: SoaSnapshot,
  root: SoaRoot,
  sel: string,
  useElemMap: boolean,
): PreparedSoa | undefined {
  const prepared = lookupCachedPlan(snap, sel, useElemMap)
  if (!prepared) {
    return undefined
  }
  if (
    (prepared.dirtyTailCut >= 0 ||
      prepared.dirtyHi > prepared.dirtyLo ||
      prepared.dirtyEulerSlots !== null ||
      (prepared.flags & PLAN_FLAG_BUCKET_DIRTY) !== 0) &&
    !flushPreparedDirty(engine, snap, prepared)
  ) {
    evictSinglePlan(snap, sel, prepared, useElemMap)
    return undefined
  }
  return prepared.formFlags === null ||
    getOwnerDocumentForRoot(root)?.designMode !== 'on'
    ? prepared
    : undefined
}

/**
 * Probes the inline SoA snapshot + 2-slot plan cache with AT MOST ONE
 * `observer.takeRecords()` (ZERO inside `batch()` or with `DOM_HOOKS` when
 * clean) and ZERO wrapper object allocations.
 */
export function probeInlineCache(
  engine: EngineState,
  sel: string,
  ctx: EngineContext,
): boolean {
  inlineSnap = undefined
  inlinePrepared = undefined
  const root = resolveInlineRoot(engine, ctx)
  if (root === null || engine.soaLastDoc !== root || !isSoaEnabled(engine)) {
    return false
  }
  const cell = engine.soaLastState as SoaStateCell | undefined
  if (!cell || cell.current.kind !== 'ready') {
    return false
  }
  syncSoaCell(engine, root, cell)
  if (cell.current.kind !== 'ready') {
    return false
  }
  const snap = cell.current.snapshot
  if (
    !inlineIsDoc &&
    snap.isShadowRoot &&
    getNodeDense(snap, ctx as Element) === undefined
  ) {
    return false
  }
  inlineSnap = snap
  if (snap.lastIdsDupes !== Boolean(engine.Config.IDS_DUPES)) {
    syncIdsDupesMode(engine, snap)
    return true
  }
  inlinePrepared = resolveInlinePrepared(
    engine,
    snap,
    root,
    sel,
    !engine.Config.IDS_DUPES && !inlineIsDoc,
  )
  return true
}

export function getInlineCachedNodes(
  engine: EngineState,
  selector: string,
  context: EngineContext,
  readonly?: boolean,
): Element[] | null {
  const p = inlinePrepared
  if (p === undefined) {
    return null
  }
  let nodes: Element[] | null
  if (inlineIsDoc) {
    nodes = p.matchedNodes
    if (nodes !== null && readonly) {
      p.flags |= PLAN_FLAG_MATCHED_SHARED
    }
  } else {
    nodes = p.lastElemCtx === context ? p.lastElemNodes : null
  }
  if (nodes !== null && p.formFlags === null) {
    recordFastHookHit(engine, selector, context, nodes, inlineIsDoc ? p : null)
  }
  return nodes
}

export function getInlineCachedFirst(
  context: EngineContext,
): Element | null | undefined {
  const p = inlinePrepared
  if (p === undefined) {
    return undefined
  }
  if (inlineIsDoc) {
    if (p.matchedNodes !== null) {
      return p.matchedNodes.length > 0 ? p.matchedNodes[0]! : null
    }
    return p.firstNode
  }
  if (p.lastElemFirstCtx === context && p.lastElemFirstNode !== undefined) {
    return p.lastElemFirstNode
  }
  if (p.lastElemCtx === context && p.lastElemNodes !== null) {
    return p.lastElemNodes.length > 0 ? p.lastElemNodes[0]! : null
  }
  return undefined
}
