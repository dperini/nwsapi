import type { EngineContext, EngineState } from '../state/types.mts'
import { getDomHookVersion } from '../cache/soa/hook-ring.mts'
import { explainSelector } from '../inspect/explain.mts'
import { repairSelector } from '../inspect/repair.mts'
import { minimalSelector } from '../inspect/minimal.mts'
import type { MinimalSelectorOptions } from '../inspect/minimal.mts'
import { distillDom } from '../inspect/distill/distill.mts'
import type { DistillOptions } from '../inspect/distill/distill.mts'
import { createWebMcpTools } from '../inspect/webmcp.mts'
import {
  copyIntoBuffer,
  countQuery,
  fastHookHitCount,
  fastHookHitNodes,
  forEachQuery,
  runBatchQuery,
  selectIntoQuery,
  selectReadonlyQuery,
} from '../select/batch.mts'
import type { BatchQuery } from '../select/batch.mts'
import { createPreparedQuery } from '../select/prepare-handle.mts'

export function attachFastMatchMethods(engine: EngineState) {
  let soaFastMatchVer = -1
  let soaFastMatchCfgGen = -1
  let soaFastMatchSel0 = ''
  let soaFastMatchEl0: Element | null = null
  let soaFastMatchRes0 = false
  let soaFastMatchSel1 = ''
  let soaFastMatchEl1: Element | null = null
  let soaFastMatchRes1 = false
  let soaFastMatchNext = 0

  const isFastMatchEligible = (
    selectors: string,
    element: Element,
    callback?: ((element: Element) => void) | undefined,
  ): boolean =>
    callback === undefined &&
    Boolean(element) &&
    typeof selectors === 'string' &&
    Boolean(engine.Config['DOM_HOOKS']) &&
    !engine.Config.LEGACY &&
    !engine.hasExtensions

  const makeFastMatch = (
    matchFn: (
      engine: EngineState,
      selectors: string,
      element: Element,
      callback?: ((element: Element) => void) | undefined,
    ) => boolean,
  ) =>
    function (
      this: unknown,
      selectors: string,
      element: Element,
      callback?: ((element: Element) => void) | undefined,
    ): boolean {
      if (isFastMatchEligible(selectors, element, callback)) {
        const ver = getDomHookVersion()
        const cfgGen = engine.configGen
        if (ver !== -1) {
          if (ver !== soaFastMatchVer || cfgGen !== soaFastMatchCfgGen) {
            soaFastMatchVer = ver
            soaFastMatchCfgGen = cfgGen
            soaFastMatchSel0 = ''
            soaFastMatchEl0 = null
            soaFastMatchSel1 = ''
            soaFastMatchEl1 = null
          } else {
            if (selectors === soaFastMatchSel0 && element === soaFastMatchEl0) {
              return soaFastMatchRes0
            }
            if (selectors === soaFastMatchSel1 && element === soaFastMatchEl1) {
              return soaFastMatchRes1
            }
          }
          if (selectors.indexOf(':') === -1) {
            const res = matchFn(engine, selectors, element, callback)
            if (soaFastMatchNext === 0) {
              soaFastMatchSel0 = selectors
              soaFastMatchEl0 = element
              soaFastMatchRes0 = res
              soaFastMatchNext = 1
            } else {
              soaFastMatchSel1 = selectors
              soaFastMatchEl1 = element
              soaFastMatchRes1 = res
              soaFastMatchNext = 0
            }
            return res
          }
        }
      }
      if (arguments.length === 0) {
        engine.emit(engine.qsNotArgs, TypeError)
        return false
      }
      return matchFn(engine, selectors, element, callback)
    }

  return makeFastMatch
}

export function createBatchAndInspectApi(engine: EngineState) {
  return {
    explain: function (selector: string, context?: EngineContext | null) {
      return explainSelector(engine, selector, context)
    },

    repairSelector: function (
      selector: string,
      context?: EngineContext | null,
    ) {
      return repairSelector(engine, selector, context)
    },

    minimalSelector: function (
      element: Element,
      context?: EngineContext | null,
      options?: MinimalSelectorOptions,
    ) {
      return minimalSelector(engine, element, context, options)
    },

    distill: function (
      context?: EngineContext | null,
      options?: DistillOptions,
    ) {
      return distillDom(engine, context, options)
    },

    distillReadonly: function (
      context?: EngineContext | null,
      options?: DistillOptions,
    ) {
      return distillDom(engine, context, options, true)
    },

    createWebMcpTools: function (context?: EngineContext | null) {
      return createWebMcpTools(engine, context)
    },

    batch: function <T>(
      contextOrFn: EngineContext | ((q: BatchQuery) => T) | null | undefined,
      fn?: (q: BatchQuery) => T,
    ): T {
      return runBatchQuery(engine, contextOrFn, fn)
    },

    count: function (selector: string, context?: EngineContext | null) {
      const scope = context || engine.doc
      const fastCount = fastHookHitCount(engine, selector, scope)
      if (fastCount >= 0) {
        return fastCount
      }
      const hit = fastHookHitNodes(engine, selector, scope)
      return hit !== null ? hit.length : countQuery(engine, selector, scope)
    },

    forEach: function (
      selector: string,
      callback: (element: Element, index: number) => void,
      context?: EngineContext | null,
    ) {
      forEachQuery(engine, selector, callback, context)
    },

    selectReadonly: function (
      selector: string,
      context?: EngineContext | null,
    ) {
      const scope = context || engine.doc
      return (
        fastHookHitNodes(engine, selector, scope) ??
        selectReadonlyQuery(engine, selector, scope)
      )
    },

    selectInto: function (
      selector: string,
      out: Element[],
      context?: EngineContext | null,
    ) {
      const scope = context || engine.doc
      const hit = fastHookHitNodes(engine, selector, scope)
      return hit !== null
        ? copyIntoBuffer(hit, out)
        : selectIntoQuery(engine, selector, out, scope)
    },

    prepare: function (selector: string, context?: EngineContext | null) {
      return createPreparedQuery(engine, selector, context)
    },
  }
}
