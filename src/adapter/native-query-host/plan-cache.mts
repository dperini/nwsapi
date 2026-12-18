import type { NativeQueryBinding, NativeQueryMethod } from '../native/types.mts'

interface CompiledPlanState {
  plans: Map<string, number>
  limit: number | undefined
  bytes: number | undefined
  grammar: string | undefined
}

let planStateByFn:
  | WeakMap<
      NonNullable<NativeQueryBinding['compileHostPlan']>,
      CompiledPlanState
    >
  | undefined

let scratchResult: Uint32Array | undefined

function getPlanState(
  compileFn: NonNullable<NativeQueryBinding['compileHostPlan']>,
  binding: NativeQueryBinding,
): CompiledPlanState {
  if (planStateByFn === undefined) {
    planStateByFn = new WeakMap<
      NonNullable<NativeQueryBinding['compileHostPlan']>,
      CompiledPlanState
    >()
  }
  let state = planStateByFn.get(compileFn)
  if (state === undefined) {
    state = {
      plans: new Map<string, number>(),
      limit: binding.cacheLimit,
      bytes: binding.cacheBytes,
      grammar: binding.operatorGrammar,
    }
    planStateByFn.set(compileFn, state)
    return state
  }
  if (
    state.limit !== binding.cacheLimit ||
    state.bytes !== binding.cacheBytes ||
    state.grammar !== binding.operatorGrammar
  ) {
    binding.releaseHostPlan?.()
    state.plans.clear()
    state.limit = binding.cacheLimit
    state.bytes = binding.cacheBytes
    state.grammar = binding.operatorGrammar
  }
  return state
}

function getOrCompilePlanId(
  compileFn: NonNullable<NativeQueryBinding['compileHostPlan']>,
  binding: NativeQueryBinding,
  selector: string,
  source: Uint16Array,
  jqueryEnabled: boolean,
  forgiving: boolean,
  notEqualOperator: boolean,
  customOperator: string | undefined,
): { state: CompiledPlanState; key: string; planId: number } | undefined {
  const state = getPlanState(compileFn, binding)
  const key = `${binding.planCacheId ?? 0}:${jqueryEnabled ? 1 : 0}:${forgiving ? 1 : 0}:${notEqualOperator ? 1 : 0}:${customOperator ?? ''}:${binding.operatorGrammar ?? ''}:${selector}`
  const existing = state.plans.get(key)
  if (existing !== undefined) {
    return { state, key, planId: existing }
  }
  const maxEntries = Math.min(binding.cacheLimit ?? 1024, 1024)
  if (maxEntries > 0 && state.plans.size >= maxEntries) {
    binding.releaseHostPlan?.()
    state.plans.clear()
  }
  const compiled = compileFn(
    source,
    jqueryEnabled,
    forgiving,
    binding.cacheLimit,
    binding.cacheBytes,
    notEqualOperator,
    customOperator,
    binding.planCacheId,
    binding.operatorGrammar,
  )
  if (typeof compiled !== 'number' || compiled <= 0) {
    return undefined
  }
  if (maxEntries > 0) {
    state.plans.set(key, compiled)
  }
  return { state, key, planId: compiled }
}

/**
 * Executes a persistent snapshot query via `compileHostPlan` +
 * `queryHostSnapshotInto` using a reusable `Uint32Array` output slab so
 * repeated queries avoid both UTF-16 selector marshalling and result-array
 * allocations across N-API.
 */
export function tryQuerySnapshotInto(
  binding: NativeQueryBinding,
  snapshotId: number,
  nodeCount: number,
  method: NativeQueryMethod,
  selector: string,
  source: Uint16Array,
  contextIndex: number,
  jqueryEnabled: boolean,
  forgiving: boolean,
  notEqualOperator: boolean,
  customOperator: string | undefined,
): Uint32Array | undefined {
  const compileFn = binding.compileHostPlan
  const queryInto = binding.queryHostSnapshotInto
  if (!compileFn || !queryInto) {
    return undefined
  }
  if (method !== 'select' && method !== 'first' && method !== 'match') {
    return undefined
  }
  const methodId = method === 'select' ? 0 : method === 'first' ? 1 : 2
  const resolved = getOrCompilePlanId(
    compileFn,
    binding,
    selector,
    source,
    jqueryEnabled,
    forgiving,
    notEqualOperator,
    customOperator,
  )
  if (!resolved) {
    return undefined
  }
  if (scratchResult === undefined) {
    scratchResult = new Uint32Array(256)
  }
  let count = queryInto(
    snapshotId,
    methodId,
    resolved.planId,
    contextIndex,
    scratchResult,
  )
  if (count === -2) {
    const nextCap = Math.max(scratchResult.length * 2, nodeCount)
    scratchResult = new Uint32Array(nextCap)
    count = queryInto(
      snapshotId,
      methodId,
      resolved.planId,
      contextIndex,
      scratchResult,
    )
  }
  if (count < 0) {
    resolved.state.plans.delete(resolved.key)
    return undefined
  }
  return scratchResult.subarray(0, count)
}
