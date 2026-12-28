import type {
  CompiledResolver,
  EngineContext,
  EngineState,
  QueryPlan,
} from '../state/types.mts'
import { selectCandidates } from './candidates.mts'

function runSingleCallbackPlan(
  engine: EngineState,
  plan: QueryPlan,
  context: EngineContext,
  callback: (element: Element) => unknown,
): Element[] {
  if (plan.callbackFactory === undefined) {
    engine.primordials.ObjectDefineProperty(plan, 'callbackFactory', {
      value:
        plan.factory[0] === null
          ? null
          : engine.compile(plan.optimized![0]!, true, true, false, false),
      writable: true,
      configurable: true,
    })
  }
  const list = selectCandidates(
    engine,
    plan.nodeset[0]!,
    context,
    plan.callbackFactory !== null,
  )
  const results: Element[] = []
  if (plan.callbackFactory) {
    plan.callbackFactory(
      list,
      (el: Element) => callback(el) === false,
      context,
      results,
    )
    return results
  }
  for (let i = 0, len = list.length; i < len; ++i) {
    const el = list[i]!
    results[results.length] = el
    if (callback(el) === false) {
      break
    }
  }
  return results
}

function runMultiCallbackPlan(
  engine: EngineState,
  plan: QueryPlan,
  context: EngineContext,
  callback: (element: Element) => unknown,
): Element[] {
  if (plan.matchFactories === undefined) {
    const parsed = plan.parsed!
    const compiled = Array<CompiledResolver>(parsed.length)
    for (let i = 0, len = parsed.length; i < len; ++i) {
      compiled[i] = engine.compile(parsed[i]!, false, null, false)!
    }
    engine.primordials.ObjectDefineProperty(plan, 'matchFactories', {
      value: compiled,
      writable: true,
      configurable: true,
    })
  }
  const matchFactories = plan.matchFactories!
  const all = selectCandidates(engine, '**', context, true)
  const results: Element[] = []
  for (let i = 0, len = all.length; i < len; ++i) {
    const el = all[i]!
    for (let j = 0, mLen = matchFactories.length; j < mLen; ++j) {
      if (matchFactories[j]!(el, null, context, false)) {
        results[results.length] = el
        if (callback(el) === false) {
          return results
        }
        break
      }
    }
  }
  return results
}

/**
 * Executes a cached or newly built query plan with true early-exit callback
 * semantics: returning `false` from `callback` stops DOM traversal and
 * predicate evaluation immediately.
 */
export function runCallbackPlan(
  engine: EngineState,
  plan: QueryPlan,
  context: EngineContext,
  callback: (element: Element) => unknown,
): Element[] {
  if (plan.nodeset.length === 0) {
    return []
  }
  if (plan.nodeset.length === 1) {
    return runSingleCallbackPlan(engine, plan, context, callback)
  }
  return runMultiCallbackPlan(engine, plan, context, callback)
}
