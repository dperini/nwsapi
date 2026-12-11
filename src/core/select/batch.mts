import { getOrBuildSoaSnapshot } from '../cache/soa/snapshot.mts'
import type { SoaSnapshot, SoaStateCell } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import {
  countSoa,
  countSoaOnSnap,
  isSoaEnabled,
  scanSoaOnSnap,
  selectSoaReadonly,
  syncIdsDupesMode,
} from './soa/select.mts'

export interface BatchQuery {
  select: (selector: string, context?: EngineContext | null) => Element[]
  selectReadonly: (
    selector: string,
    context?: EngineContext | null,
  ) => readonly Element[]
  selectInto: (
    selector: string,
    out: Element[],
    context?: EngineContext | null,
  ) => Element[]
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
  return scope === engine.doc || scope.nodeType === 9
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

export function copyIntoBuffer(
  src: readonly Element[],
  out: Element[],
): Element[] {
  const len = src.length
  for (let i = 0; i < len; i++) {
    out[i] = src[i]!
  }
  if (out.length !== len) {
    out.length = len
  }
  return out
}

/**
 * Populates a caller-owned `out` array with matching elements in document
 * order without allocating a new result array, returning `out`.
 */
export function selectIntoQuery(
  engine: EngineState,
  selector: string,
  out: Element[],
  context?: EngineContext | null,
): Element[] {
  return copyIntoBuffer(selectReadonlyQuery(engine, selector, context), out)
}

/**
 * Counts elements matching `selector` within `context` without allocating a
 * copy of the result array (and with zero allocations on exact/bitset modes).
 */
export function countQuery(
  engine: EngineState,
  selector: string,
  context?: EngineContext | null,
): number {
  const scope: EngineContext = context || engine.doc
  const hit = countSoa(engine, selector, scope)
  if (hit !== undefined) {
    return hit
  }
  return selectReadonlyQuery(engine, selector, scope).length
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
  doc: Document | null,
  snap: SoaSnapshot | undefined,
): BatchQuery {
  const soaOk = snap !== undefined && isSoaEnabled(engine)
  const defaultIsDoc = defaultScope === doc || defaultScope.nodeType === 9
  if (soaOk) {
    syncIdsDupesMode(engine, snap!)
  }

  let lastScope: EngineContext = defaultScope
  let lastScopeIsDoc = defaultIsDoc
  let lastScopeSameDoc = soaOk

  let hitSel1: string | null = null
  let hitScope1: EngineContext | null = null
  let hitList1: readonly Element[] | null = null
  let hitSel2: string | null = null
  let hitScope2: EngineContext | null = null
  let hitList2: readonly Element[] | null = null

  let countSel1: string | null = null
  let countScope1: EngineContext | null = null
  let countVal1 = -1

  const resolveScopeFlags = (scope: EngineContext): boolean => {
    if (scope === defaultScope) {
      lastScope = scope
      lastScopeIsDoc = defaultIsDoc
      lastScopeSameDoc = soaOk
      return soaOk
    }
    if (scope === lastScope) {
      return lastScopeSameDoc
    }
    lastScope = scope
    if (!soaOk) {
      lastScopeIsDoc = false
      lastScopeSameDoc = false
      return false
    }
    const isDoc = scope === doc || scope.nodeType === 9
    lastScopeIsDoc = isDoc
    lastScopeSameDoc = isDoc ? scope === doc : scope.ownerDocument === doc
    return lastScopeSameDoc
  }

  const recordListHit = (
    selector: string,
    scope: EngineContext,
    list: readonly Element[],
  ): void => {
    hitSel2 = hitSel1
    hitScope2 = hitScope1
    hitList2 = hitList1
    hitSel1 = selector
    hitScope1 = scope
    hitList1 = list
  }

  const runReadonly = (
    selector: string,
    context?: EngineContext | null,
  ): readonly Element[] => {
    const scope = context || defaultScope
    if (hitSel1 === selector && hitScope1 === scope && hitList1 !== null) {
      return hitList1
    }
    if (hitSel2 === selector && hitScope2 === scope && hitList2 !== null) {
      return hitList2
    }
    if (resolveScopeFlags(scope)) {
      const hit = scanSoaOnSnap(
        engine,
        snap!,
        selector,
        scope,
        lastScopeIsDoc,
        false,
        true,
      ) as readonly Element[] | undefined
      if (hit !== undefined) {
        recordListHit(selector, scope, hit)
        return hit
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
    selectInto(
      selector: string,
      out: Element[],
      context?: EngineContext | null,
    ): Element[] {
      return copyIntoBuffer(runReadonly(selector, context), out)
    },
    first(selector: string, context?: EngineContext | null): Element | null {
      const scope = context || defaultScope
      if (hitSel1 === selector && hitScope1 === scope && hitList1 !== null) {
        return hitList1.length > 0 ? hitList1[0]! : null
      }
      if (hitSel2 === selector && hitScope2 === scope && hitList2 !== null) {
        return hitList2.length > 0 ? hitList2[0]! : null
      }
      if (resolveScopeFlags(scope)) {
        const hit = scanSoaOnSnap(
          engine,
          snap!,
          selector,
          scope,
          lastScopeIsDoc,
          true,
          false,
        ) as Element | null | undefined
        if (hit !== undefined) {
          return hit
        }
      }
      return engine.first(selector, scope)
    },
    count(selector: string, context?: EngineContext | null): number {
      const scope = context || defaultScope
      if (countSel1 === selector && countScope1 === scope && countVal1 >= 0) {
        return countVal1
      }
      if (hitSel1 === selector && hitScope1 === scope && hitList1 !== null) {
        return hitList1.length
      }
      if (hitSel2 === selector && hitScope2 === scope && hitList2 !== null) {
        return hitList2.length
      }
      if (resolveScopeFlags(scope)) {
        const c = countSoaOnSnap(engine, snap!, selector, scope, lastScopeIsDoc)
        if (c !== undefined) {
          countSel1 = selector
          countScope1 = scope
          countVal1 = c
          return c
        }
      }
      return selectReadonlyQuery(engine, selector, scope).length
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
  const cell: SoaStateCell | undefined =
    doc && engine.soaLastDoc === doc
      ? (engine.soaLastState as SoaStateCell | undefined)
      : undefined
  if (cell) {
    cell.frozenBatchDepth++
  }
  try {
    return fn(createBatchQuery(engine, scope, doc, snap))
  } finally {
    if (cell) {
      cell.frozenBatchDepth--
    }
  }
}
