import { ensureSoaCell, getOrBuildSoaSnapshot } from '../cache/soa/snapshot.mts'
import type { SoaStateCell } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'

export interface BatchQuery {
  select: (selector: string, context?: EngineContext | null) => Element[]
  selectReadonly: (
    selector: string,
    context?: EngineContext | null,
  ) => readonly Element[]
  first: (selector: string, context?: EngineContext | null) => Element | null
  count: (selector: string, context?: EngineContext | null) => number
  forEach: (
    selector: string,
    callback: (element: Element, index: number) => void,
    context?: EngineContext | null,
  ) => void
}

function resolveDoc(
  engine: EngineState,
  scope: EngineContext,
): Document | null {
  return scope.nodeType === 9
    ? (scope as Document)
    : scope.ownerDocument || engine.doc || null
}

function isBatchCacheEnabled(engine: EngineState): boolean {
  return (
    !engine.Config.LEGACY &&
    engine.HTML_DOCUMENT &&
    !engine.QUIRKS_MODE &&
    !engine.hasExtensions &&
    !engine.customResolvers &&
    !engine.customSyntax &&
    engine.Config.CACHE_LIMIT > 0 &&
    engine.Config.CACHE_BYTES > 0
  )
}

function toElementArray(res: Element[] | NodeListOf<Element>): Element[] {
  return Array.isArray(res) ? res : Array.from(res)
}

function selectCachedReadonly(
  engine: EngineState,
  snap: NonNullable<ReturnType<typeof getOrBuildSoaSnapshot>>,
  selector: string,
  scope: EngineContext,
): readonly Element[] {
  const idsDupes = Boolean(engine.Config.IDS_DUPES)
  if (snap.lastIdsDupes !== idsDupes) {
    snap.lastIdsDupes = idsDupes
    snap.resolvedPlans = null
  }
  let cache = snap.resolvedPlans as Map<string, Element[]> | null
  const modeCode =
    (engine.Config.FORGIVING ? 1 : 0) | (engine.Config.VERBOSITY ? 2 : 0)
  const cacheKey = String.fromCharCode(modeCode + 1) + selector
  const cached = cache?.get(cacheKey)
  if (cached !== undefined) {
    return cached
  }
  const list = toElementArray(engine.select(selector, scope))
  if (!cache) {
    cache = new snap.MapCtor<string, Element[]>()
    snap.resolvedPlans = cache
  }
  if (cache.size < Math.min(256, engine.Config.CACHE_LIMIT)) {
    cache.set(cacheKey, list)
  }
  return list
}

/**
 * Zero-copy readonly `select`: returns a cached `readonly Element[]` view
 * when backed by an immutable SoA snapshot, or the engine result array.
 */
export function selectReadonlyQuery(
  engine: EngineState,
  selector: string,
  context?: EngineContext | null,
): readonly Element[] {
  const scope: EngineContext = context || engine.doc
  const doc = resolveDoc(engine, scope)
  if (
    doc &&
    scope === doc &&
    !selector.includes(':') &&
    isBatchCacheEnabled(engine)
  ) {
    const snap = getOrBuildSoaSnapshot(engine, doc)
    if (snap) {
      return selectCachedReadonly(engine, snap, selector, scope)
    }
  }
  return toElementArray(engine.select(selector, scope))
}

/**
 * Counts elements matching `selector` within `context` without allocating a
 * copy of the result array.
 */
export function countQuery(
  engine: EngineState,
  selector: string,
  context?: EngineContext | null,
): number {
  return selectReadonlyQuery(engine, selector, context).length
}

/**
 * Iterates elements matching `selector` within `context` in document order
 * without allocating a defensive copy of the result array.
 */
export function forEachQuery(
  engine: EngineState,
  selector: string,
  callback: (element: Element, index: number) => void,
  context?: EngineContext | null,
): void {
  const list = selectReadonlyQuery(engine, selector, context)
  for (let i = 0, len = list.length; i < len; i++) {
    callback(list[i]!, i)
  }
}

/**
 * Runs a read-only batch transaction against a frozen `SoaSnapshot`, calling
 * `MutationObserver.takeRecords()` ONCE at entry and executing all queries
 * inside `fn(q)` with ZERO DOM boundary crossings.
 */
export function runBatchQuery<T>(
  engine: EngineState,
  contextOrFn: EngineContext | ((q: BatchQuery) => T) | null | undefined,
  maybeFn?: (q: BatchQuery) => T,
): T {
  const fn =
    typeof contextOrFn === 'function'
      ? contextOrFn
      : (maybeFn as (q: BatchQuery) => T)
  const scope: EngineContext =
    typeof contextOrFn === 'function' || !contextOrFn ? engine.doc : contextOrFn
  const doc = resolveDoc(engine, scope)
  if (doc) {
    getOrBuildSoaSnapshot(engine, doc)
  }
  const cell: SoaStateCell | undefined = doc
    ? ensureSoaCell(engine, doc)
    : undefined
  if (cell) {
    cell.frozenBatchDepth++
  }
  try {
    const q: BatchQuery = {
      select(selector, ctx) {
        const list = selectReadonlyQuery(engine, selector, ctx || scope)
        return list.length === 0 ? [] : list.slice()
      },
      selectReadonly(selector, ctx) {
        return selectReadonlyQuery(engine, selector, ctx || scope)
      },
      first(selector, ctx) {
        return engine.first(selector, ctx || scope)
      },
      count(selector, ctx) {
        return countQuery(engine, selector, ctx || scope)
      },
      forEach(selector, cb, ctx) {
        forEachQuery(engine, selector, cb, ctx || scope)
      },
    }
    return fn(q)
  } finally {
    if (cell) {
      cell.frozenBatchDepth--
    }
  }
}
