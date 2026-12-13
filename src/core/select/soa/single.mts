import {
  getNodeDense,
  getReadySoaSnapshotIfReady,
  resolveElementRoot,
} from '../../cache/soa/snapshot.mts'
import type { SoaRoot, SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineState } from '../../state/types.mts'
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
  const doc = element.ownerDocument
  let root: SoaRoot | null = null
  let snap: SoaSnapshot | undefined
  let prepared: PreparedSoa | undefined
  let d: number | undefined
  let triedDoc = false
  if (doc && probeInlineCache(engine, selector, doc)) {
    triedDoc = true
    const candidate = getInlineSnap()!
    d = getNodeDense(candidate, element)
    if (d !== undefined) {
      root = doc
      snap = candidate
      prepared = getInlinePrepared()
    }
  }
  if (d === undefined) {
    const elRoot = resolveElementRoot(element)
    if (!elRoot || (triedDoc && elRoot === doc)) {
      return undefined
    }
    if (probeInlineCache(engine, selector, elRoot)) {
      root = elRoot
      snap = getInlineSnap()!
      prepared = getInlinePrepared()
    } else {
      snap = getReadySoaSnapshotIfReady(engine, elRoot)
      if (!snap) {
        return undefined
      }
      root = elRoot
    }
    d = getNodeDense(snap, element)
    if (d === undefined) {
      return undefined
    }
  }
  const activePrepared =
    prepared ?? getPreparedForSnap(engine, snap!, selector, true, root!)
  if (!activePrepared) {
    return undefined
  }
  matchExecScratch.engine = engine
  matchExecScratch.snap = snap!
  matchExecScratch.formFlags = activePrepared.formFlags
  const ok = matchesPreparedAt(matchExecScratch, activePrepared.mode, d)
  matchExecScratch.engine = null as unknown as EngineState
  matchExecScratch.snap = null as unknown as SoaSnapshot
  matchExecScratch.formFlags = null
  return ok
}
