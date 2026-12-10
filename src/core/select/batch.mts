import { ensureSoaCell, getOrBuildSoaSnapshot } from '../cache/soa/snapshot.mts'
import type { SoaSnapshot, SoaStateCell } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { scanSoaOnSnap, selectSoaReadonly } from './soa/select.mts'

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

/**
 * Zero-copy readonly `select`: returns a cached `readonly Element[]` view
 * without allocating a defensive copy via `Array.prototype.slice()`.
 */
export function selectReadonlyQuery(
  engine: EngineState,
  selector: string,
  context?: EngineContext | null,
): readonly Element[] {
  const scope: EngineContext = context || engine.doc
  const hit = selectSoaReadonly(engine, selector, scope)
  if (hit !== undefined) {
    return hit
  }
  const res = engine.select(selector, scope)
  return Array.isArray(res) ? res : Array.from(res)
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

function createBatchQuery(
  engine: EngineState,
  defaultScope: EngineContext,
  snap: SoaSnapshot | undefined,
): BatchQuery {
  const doc = resolveDoc(engine, defaultScope)
  const runReadonly = (
    selector: string,
    context?: EngineContext | null,
  ): readonly Element[] => {
    const scope = context || defaultScope
    if (snap !== undefined) {
      const isDoc = scope === doc || scope.nodeType === 9
      const targetDoc = isDoc ? scope : scope.ownerDocument
      if (targetDoc === doc) {
        const hit = scanSoaOnSnap(
          engine,
          snap,
          selector,
          scope,
          isDoc,
          false,
          true,
        ) as readonly Element[] | undefined
        if (hit !== undefined) {
          return hit
        }
      }
    }
    return selectReadonlyQuery(engine, selector, scope)
  }

  return {
    select(selector: string, context?: EngineContext | null): Element[] {
      const list = runReadonly(selector, context)
      const len = list.length
      return len === 0 ? [] : len === 1 ? [list[0]!] : list.slice()
    },
    selectReadonly: runReadonly,
    first(selector: string, context?: EngineContext | null): Element | null {
      const scope = context || defaultScope
      if (snap !== undefined) {
        const isDoc = scope === doc || scope.nodeType === 9
        const targetDoc = isDoc ? scope : scope.ownerDocument
        if (targetDoc === doc) {
          const hit = scanSoaOnSnap(
            engine,
            snap,
            selector,
            scope,
            isDoc,
            true,
            false,
          ) as Element | null | undefined
          if (hit !== undefined) {
            return hit
          }
        }
      }
      return engine.first(selector, scope)
    },
    count(selector: string, context?: EngineContext | null): number {
      return runReadonly(selector, context).length
    },
    forEach(
      selector: string,
      callback: (element: Element, index: number) => void,
      context?: EngineContext | null,
    ): void {
      const list = runReadonly(selector, context)
      for (let i = 0, len = list.length; i < len; i++) {
        callback(list[i]!, i)
      }
    },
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
  const snap = doc ? getOrBuildSoaSnapshot(engine, doc) : undefined
  const cell: SoaStateCell | undefined = doc
    ? ensureSoaCell(engine, doc)
    : undefined
  if (cell) {
    cell.frozenBatchDepth++
  }
  try {
    return fn(createBatchQuery(engine, scope, snap))
  } finally {
    if (cell) {
      cell.frozenBatchDepth--
    }
  }
}
