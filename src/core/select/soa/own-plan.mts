import {
  registerPlanIndex,
  tombstonePlanEntry,
} from '../../cache/soa/evict/plan-index.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import { syncIdsDupesMode } from './cache.mts'
import type { PreparedSoa } from './cache.mts'
import { flushPreparedDirty } from './delta/delta.mts'
import { buildPreparedSoa } from './prepare.mts'
import { isPreparedDirty, isPreparedUsable } from './select.mts'

/**
 * Refreshes or compiles a `SelectorSet`-owned `PreparedSoa` plan, registering
 * it directly in `snap._planIndex` without touching `snap.resolvedPlans` (so
 * large stylesheets never hit or thrash the 256-entry `resolvedPlans` cap).
 */
export function refreshOrCompileOwnPlan(
  engine: EngineState,
  snap: SoaSnapshot,
  sel: string,
  docRooted: boolean,
  ctx: EngineContext,
  existing: PreparedSoa | null | undefined,
): PreparedSoa | undefined {
  syncIdsDupesMode(engine, snap)
  let prepared = existing
  if (prepared) {
    if (!prepared._idxEntry || !prepared._idxEntry.alive) {
      prepared = undefined
    } else if (
      isPreparedDirty(prepared) &&
      !flushPreparedDirty(engine, snap, prepared)
    ) {
      tombstonePlanEntry(prepared)
      prepared = undefined
    }
  }
  if (prepared === undefined) {
    prepared = buildPreparedSoa(engine, snap, sel, ctx, docRooted)
    if (prepared === undefined) {
      return undefined
    }
    if (prepared !== null) {
      registerPlanIndex(
        snap,
        sel,
        prepared,
        !engine.Config.IDS_DUPES && !docRooted,
        true,
      )
    }
  }
  if (isPreparedUsable(prepared, snap, docRooted, ctx)) {
    return prepared
  }
  tombstonePlanEntry(prepared)
  return undefined
}
