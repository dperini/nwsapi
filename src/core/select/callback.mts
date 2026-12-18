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
    plan.callbackFactory =
      plan.factory[0] === null
        ? null
        : engine.compile(plan.optimized![0]!, true, true, false, false)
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

function runFallbackMultiCallbackPlan(
  engine: EngineState,
  plan: QueryPlan,
  context: EngineContext,
  callback: (element: Element) => unknown,
): Element[] {
  let nodes: Element[] = []
  let ends: number[] | undefined
  for (let i = 0, len = plan.nodeset.length; i < len; ++i) {
    const start = nodes.length
    const resolver = plan.factory[i]
    const list = selectCandidates(
      engine,
      plan.nodeset[i]!,
      context,
      resolver !== null,
    )
    if (resolver != null) {
      resolver(list, callback, context, nodes)
    } else {
      engine.concatList(nodes, list)
    }
    if (start && nodes.length > start) {
      if (ends) {
        ends[ends.length] = nodes.length
      } else {
        ends = [0, start, nodes.length]
      }
    }
  }
  if (ends) {
    nodes = engine.mergeResults(nodes, ends)
  }
  return engine.concatCall(nodes, callback)
}

function runMultiCallbackPlan(
  engine: EngineState,
  plan: QueryPlan,
  context: EngineContext,
  callback: (element: Element) => unknown,
): Element[] {
  if (plan.matchFactories === undefined && plan.parsed) {
    plan.matchFactories = plan.parsed.map(sel =>
      engine.compile(sel, false, null, false)!,
    )
  }
  const matchFactories: CompiledResolver[] | undefined = plan.matchFactories
  if (!matchFactories) {
    return runFallbackMultiCallbackPlan(engine, plan, context, callback)
  }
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
