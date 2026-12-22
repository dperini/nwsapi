import {
  PLAN_FLAG_BUCKET_DIRTY,
  PLAN_FLAG_USES_SCOPE,
} from '../../cache/soa/evict/evict.mts'
import { getDomHookVersion } from '../../cache/soa/hook-ring.mts'
import {
  getNodeDense,
  getReadySoaSnapshotIfReady,
  resolveElementRoot,
} from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot, SoaStateCell } from '../../cache/soa/snapshot.mts'
import type { EngineState } from '../../state/types.mts'
import { lookupCachedPlan } from './cache.mts'
import { matchesPreparedAt } from './delta/delta.mts'
import type { SoaExecCtx } from './match.mts'
import { isKnownIneligiblePlan } from './plan/plan.mts'
import {
  getInlinePrepared,
  getInlineSnap,
  getPreparedForSnap,
  isSoaEnabled,
  probeInlineCache,
} from './select.mts'
import type { PreparedSoa } from './select.mts'

const matchExecScratch: SoaExecCtx = {
  engine: null as unknown as EngineState,
  snap: null as unknown as SoaSnapshot,
  formFlags: null,
}

/**
 * Evaluates a pre-resolved `PreparedSoa` against dense index `d` in `snap`
 * with zero wrapper allocations.
 */
export function evalPreparedMatchAt(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  d: number,
): boolean {
  matchExecScratch.engine = engine
  matchExecScratch.snap = snap
  matchExecScratch.formFlags = prepared.formFlags
  const ok = matchesPreparedAt(matchExecScratch, prepared.mode, d)
  matchExecScratch.engine = null as unknown as EngineState
  matchExecScratch.snap = null as unknown as SoaSnapshot
  matchExecScratch.formFlags = null
  return ok
}

function tryFastDomHooksMatch(
  engine: EngineState,
  selector: string,
  element: Element,
): boolean | undefined {
  if (!engine.Config['DOM_HOOKS']) {
    return undefined
  }
  const cell = engine.soaLastState as SoaStateCell | undefined
  if (
    !cell ||
    !cell.domHooksActive ||
    cell.current.kind !== 'ready' ||
    cell.lastHookVersion !== getDomHookVersion()
  ) {
    return undefined
  }
  const snap = cell.current.snapshot
  const d = getNodeDense(snap, element)
  if (d === undefined) {
    return undefined
  }
  const prepared = lookupCachedPlan(snap, selector, false)
  if (
    !prepared ||
    (prepared.flags & (PLAN_FLAG_USES_SCOPE | PLAN_FLAG_BUCKET_DIRTY)) !== 0 ||
    prepared.formFlags !== null ||
    prepared.dirtyTailCut >= 0 ||
    prepared.dirtyHi > prepared.dirtyLo ||
    prepared.dirtyEulerSlots !== null
  ) {
    return undefined
  }
  return evalPreparedMatchAt(engine, snap, prepared, d)
}

function matchSoaOtherRoot(
  engine: EngineState,
  selector: string,
  element: Element,
  skipRoot: Document | null,
): boolean | undefined {
  const elRoot = resolveElementRoot(element)
  if (!elRoot || elRoot === skipRoot) {
    return undefined
  }
  let snap: SoaSnapshot | undefined
  let prepared: PreparedSoa | undefined
  if (probeInlineCache(engine, selector, elRoot)) {
    snap = getInlineSnap()!
    prepared = getInlinePrepared()
  } else {
    snap = getReadySoaSnapshotIfReady(engine, elRoot)
    if (!snap) {
      return undefined
    }
  }
  const d = getNodeDense(snap, element)
  if (d === undefined) {
    return undefined
  }
  const activePrepared =
    prepared ?? getPreparedForSnap(engine, snap, selector, true, elRoot)
  return activePrepared && (activePrepared.flags & PLAN_FLAG_USES_SCOPE) === 0
    ? evalPreparedMatchAt(engine, snap, activePrepared, d)
    : undefined
}

/**
 * Evaluates `nw.match(selector, element)` directly against an ALREADY-READY
 * `SoaSnapshot` in O(1) without compiling or running JS lambdas. Returns
 * `undefined` when no ready snapshot exists, `element` is detached, or
 * `selector` is not SoA-eligible.
 */
export function matchSoa(
  engine: EngineState,
  selector: string,
  element: Element,
): boolean | undefined {
  if (isKnownIneligiblePlan(selector) || !isSoaEnabled(engine)) {
    return undefined
  }
  const fast = tryFastDomHooksMatch(engine, selector, element)
  if (fast !== undefined) {
    return fast
  }
  const doc = element.ownerDocument
  let triedDoc: Document | null = null
  if (doc && probeInlineCache(engine, selector, doc)) {
    triedDoc = doc
    const snap = getInlineSnap()!
    const d = getNodeDense(snap, element)
    if (d !== undefined) {
      const activePrepared =
        getInlinePrepared() ??
        getPreparedForSnap(engine, snap, selector, true, doc)
      return activePrepared &&
        (activePrepared.flags & PLAN_FLAG_USES_SCOPE) === 0
        ? evalPreparedMatchAt(engine, snap, activePrepared, d)
        : undefined
    }
  }
  return matchSoaOtherRoot(engine, selector, element, triedDoc)
}
