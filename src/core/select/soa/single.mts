import { getNodeDense } from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineState } from '../../state/types.mts'
import { matchesPreparedAt } from './delta/delta.mts'
import type { SoaExecCtx } from './match.mts'
import { isKnownIneligiblePlan } from './plan/plan.mts'
import {
  getInlinePrepared,
  getInlineSnap,
  getPreparedForSnap,
  probeInlineCache,
} from './select.mts'

const matchExecScratch: SoaExecCtx = {
  engine: null as unknown as EngineState,
  snap: null as unknown as SoaSnapshot,
  formFlags: null,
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
  if (isKnownIneligiblePlan(selector)) {
    return undefined
  }
  const doc = element.ownerDocument
  if (!doc || !probeInlineCache(engine, selector, doc)) {
    return undefined
  }
  const snap = getInlineSnap()!
  const d = getNodeDense(snap, element)
  if (d === undefined) {
    return undefined
  }
  const prepared =
    getInlinePrepared() ?? getPreparedForSnap(engine, snap, selector, true, doc)
  if (!prepared) {
    return undefined
  }
  matchExecScratch.engine = engine
  matchExecScratch.snap = snap
  matchExecScratch.formFlags = prepared.formFlags
  const ok = matchesPreparedAt(matchExecScratch, prepared.mode, d)
  matchExecScratch.engine = null as unknown as EngineState
  matchExecScratch.snap = null as unknown as SoaSnapshot
  matchExecScratch.formFlags = null
  return ok
}
