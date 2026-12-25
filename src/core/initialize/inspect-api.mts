import type { EngineContext, EngineState } from '../state/types.mts'
import { getDomHookVersion } from '../cache/soa/hook-ring.mts'
import {
  copyIntoBuffer,
  countQuery,
  fastHookHitCount,
  fastHookHitNodes,
  selectIntoQuery,
  selectReadonlyQuery,
} from '../select/batch.mts'

export { explainSelector } from '../inspect/explain.mts'
export { computeStructuralSimHash, repairSelector } from '../inspect/repair.mts'
export type {
  RepairSelectorOptions,
  StructuralFingerprint,
} from '../inspect/repair.mts'
export { minimalSelector } from '../inspect/minimal.mts'
export type { MinimalSelectorOptions } from '../inspect/minimal.mts'
export { distillDom } from '../inspect/distill/distill.mts'
export type { DistillOptions } from '../inspect/distill/distill.mts'
export { distillDiffDom } from '../inspect/distill/diff.mts'
export type { DistillDiffOptions } from '../inspect/distill/diff.mts'
export { createWebMcpTools } from '../inspect/webmcp.mts'
export { firstDeep, selectDeep } from '../select/deep.mts'
export { createLocator } from '../inspect/locator.mts'
export type {
  Locator,
  LocatorDescriptor,
  LocatorFilterOptions,
  LocatorPlan,
  LocatorStep,
  LocatorTarget,
} from '../inspect/locator.mts'
export { forEachQuery, runBatchQuery } from '../select/batch.mts'
export type { BatchQuery } from '../select/batch.mts'
export { createPreparedQuery } from '../select/prepare-handle.mts'
export { watchSelector } from '../cache/soa/watch.mts'
export type { WatchChange } from '../cache/soa/watch.mts'
export { compileSelectorSet } from '../set/index.mts'
export type { SelectorSet, SelectorSetRecalcResult } from '../set/index.mts'
export { watchSelectorSet } from '../set/watch.mts'

export interface FastMatchState {
  ver: number
  cfgGen: number
  sel0: string
  el0: Element | null
  res0: boolean
  sel1: string
  el1: Element | null
  res1: boolean
  next: number
}

export function createFastMatchState(): FastMatchState {
  return {
    ver: -1,
    cfgGen: -1,
    sel0: '',
    el0: null,
    res0: false,
    sel1: '',
    el1: null,
    res1: false,
    next: 0,
  }
}

function isFastMatchEligible(
  engine: EngineState,
  selectors: string,
  element: Element,
  callback?: ((element: Element) => void) | undefined,
): boolean {
  return (
    callback === undefined &&
    Boolean(element) &&
    typeof selectors === 'string' &&
    Boolean(engine.Config['DOM_HOOKS']) &&
    !engine.Config.LEGACY &&
    !engine.hasExtensions
  )
}

export function runFastMatch(
  engine: EngineState,
  st: FastMatchState,
  matchFn: (
    engine: EngineState,
    selectors: string,
    element: Element,
    callback?: ((element: Element) => void) | undefined,
  ) => boolean,
  selectors: string,
  element: Element,
  callback?: ((element: Element) => void) | undefined,
): boolean {
  if (isFastMatchEligible(engine, selectors, element, callback)) {
    const ver = getDomHookVersion()
    const cfgGen = engine.configGen
    if (ver !== -1) {
      if (ver !== st.ver || cfgGen !== st.cfgGen) {
        st.ver = ver
        st.cfgGen = cfgGen
        st.sel0 = ''
        st.el0 = null
        st.sel1 = ''
        st.el1 = null
      } else {
        if (selectors === st.sel0 && element === st.el0) {
          return st.res0
        }
        if (selectors === st.sel1 && element === st.el1) {
          return st.res1
        }
      }
      if (selectors.indexOf(':') === -1) {
        const res = matchFn(engine, selectors, element, callback)
        if (st.next === 0) {
          st.sel0 = selectors
          st.el0 = element
          st.res0 = res
          st.next = 1
        } else {
          st.sel1 = selectors
          st.el1 = element
          st.res1 = res
          st.next = 0
        }
        return res
      }
    }
  }
  return matchFn(engine, selectors, element, callback)
}

export function fastCountQuery(
  engine: EngineState,
  selector: string,
  context?: EngineContext | null,
): number {
  const scope = context || engine.doc
  const fastCount = fastHookHitCount(engine, selector, scope)
  if (fastCount >= 0) {
    return fastCount
  }
  const hit = fastHookHitNodes(engine, selector, scope)
  return hit !== null ? hit.length : countQuery(engine, selector, scope)
}

export function fastSelectReadonlyQuery(
  engine: EngineState,
  selector: string,
  context?: EngineContext | null,
): readonly Element[] {
  const scope = context || engine.doc
  return (
    fastHookHitNodes(engine, selector, scope, true) ??
    selectReadonlyQuery(engine, selector, scope)
  )
}

export function fastSelectIntoQuery(
  engine: EngineState,
  selector: string,
  out: Element[],
  context?: EngineContext | null,
): Element[] {
  const scope = context || engine.doc
  const hit = fastHookHitNodes(engine, selector, scope)
  return hit !== null
    ? copyIntoBuffer(hit, out)
    : selectIntoQuery(engine, selector, out, scope)
}

export function registerLegacyHooksImpl(
  engine: EngineState,
  factory: Parameters<EngineState['Dom']['registerLegacyHooks']>[0],
): boolean {
  if (engine.legacyHooks) {
    return false
  }
  engine.legacyHooks = factory({
    MapCtor: engine.primordials.MapCtor,
    WeakMapCtor: engine.primordials.WeakMapCtor,
    StringPrototypeIncludes: engine.primordials.StringPrototypeIncludes,
    isHTML: () => engine.HTML_DOCUMENT,
    isQuirks: () => engine.QUIRKS_MODE,
    byTag: (tag, context) => engine.byTag(tag, context),
  })
  engine.createWeakMap = engine.legacyHooks.createWeakMap
  engine.initialize(engine.doc)
  engine.configure({}, true)
  return true
}
