import { PLAN_FLAG_MATCHED_SHARED } from '../cache/soa/evict/evict.mts'
import { getDomHookVersion } from '../cache/soa/hook-ring.mts'
import {
  getNodeDense,
  getOrBuildSoaSnapshot,
  isShadowRoot,
  resolveElementRoot,
} from '../cache/soa/snapshot.mts'
import type {
  SoaRoot,
  SoaSnapshot,
  SoaStateCell,
} from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { copyNodes } from './soa/exec.mts'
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

function resolveRoot(
  engine: EngineState,
  scope: EngineContext,
): SoaRoot | null {
  if (scope === engine.doc || scope.nodeType === 9 || isShadowRoot(scope)) {
    return scope as SoaRoot
  }
  if (scope.nodeType === 1) {
    return resolveElementRoot(scope as Element) || engine.doc || null
  }
  return null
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
  let i = 0
  const limit = len - 3
  for (; i < limit; i += 4) {
    out[i] = src[i]!
    out[i + 1] = src[i + 1]!
    out[i + 2] = src[i + 2]!
    out[i + 3] = src[i + 3]!
  }
  for (; i < len; i++) {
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

interface PooledBatchHandle extends BatchQuery {
  init: (
    engine: EngineState,
    defaultScope: EngineContext,
    root: SoaRoot | null,
    snap: SoaSnapshot | undefined,
  ) => PooledBatchHandle
  release: () => void
}

function createPooledBatchQuery(): PooledBatchHandle {
  let _engine!: EngineState
  let _defaultScope!: EngineContext
  let _doc: SoaRoot | null = null
  let _snap: SoaSnapshot | undefined = undefined
  let _soaOk = false
  let _defaultIsDoc = false
  let _lastScope!: EngineContext
  let _lastScopeIsDoc = false
  let _lastScopeSameDoc = false
  let _hitSel1: string | null = null
  let _hitScope1: EngineContext | null = null
  let _hitList1: readonly Element[] | null = null
  let _hitSel2: string | null = null
  let _hitScope2: EngineContext | null = null
  let _hitList2: readonly Element[] | null = null
  let _countSel1: string | null = null
  let _countScope1: EngineContext | null = null
  let _countVal1 = -1

  function resolveScope(scope: EngineContext): boolean {
    if (scope === _defaultScope) {
      _lastScope = scope
      _lastScopeIsDoc = _defaultIsDoc
      _lastScopeSameDoc = _soaOk
      return _soaOk
    }
    if (scope === _lastScope) {
      return _lastScopeSameDoc
    }
    _lastScope = scope
    if (!_soaOk) {
      _lastScopeIsDoc = false
      _lastScopeSameDoc = false
      return false
    }
    const isDoc = scope === _doc || scope.nodeType === 9 || isShadowRoot(scope)
    _lastScopeIsDoc = isDoc
    _lastScopeSameDoc = isDoc
      ? scope === _doc
      : scope.nodeType === 1 &&
        (_snap!.isShadowRoot
          ? getNodeDense(_snap!, scope as Element) !== undefined
          : scope.ownerDocument === _doc)
    return _lastScopeSameDoc
  }

  function recordListHit(
    selector: string,
    scope: EngineContext,
    list: readonly Element[],
  ): void {
    _hitSel2 = _hitSel1
    _hitScope2 = _hitScope1
    _hitList2 = _hitList1
    _hitSel1 = selector
    _hitScope1 = scope
    _hitList1 = list
  }

  function selectReadonly(
    selector: string,
    context?: EngineContext | null,
  ): readonly Element[] {
    const scope = context || _defaultScope
    if (_hitSel1 === selector && _hitScope1 === scope && _hitList1 !== null) {
      return _hitList1
    }
    if (_hitSel2 === selector && _hitScope2 === scope && _hitList2 !== null) {
      return _hitList2
    }
    if (resolveScope(scope)) {
      const hit = scanSoaOnSnap(
        _engine,
        _snap!,
        selector,
        scope,
        _lastScopeIsDoc,
        false,
        true,
      ) as readonly Element[] | undefined
      if (hit !== undefined) {
        recordListHit(selector, scope, hit)
        return hit
      }
    }
    return selectReadonlyQuery(_engine, selector, scope)
  }

  const handle: PooledBatchHandle = {
    init(engine, defaultScope, root, snap) {
      _engine = engine
      _defaultScope = defaultScope
      _doc = root
      _snap = snap
      const soaOk = snap !== undefined && isSoaEnabled(engine)
      const defaultIsDoc =
        defaultScope === root ||
        defaultScope.nodeType === 9 ||
        isShadowRoot(defaultScope)
      if (soaOk) {
        syncIdsDupesMode(engine, snap!)
      }
      _soaOk = soaOk
      _defaultIsDoc = defaultIsDoc
      _lastScope = defaultScope
      _lastScopeIsDoc = defaultIsDoc
      _lastScopeSameDoc = soaOk
      _hitSel1 = null
      _hitScope1 = null
      _hitList1 = null
      _hitSel2 = null
      _hitScope2 = null
      _hitList2 = null
      _countSel1 = null
      _countScope1 = null
      _countVal1 = -1
      return handle
    },
    release() {
      _doc = null
      _snap = undefined
      _hitScope1 = null
      _hitList1 = null
      _hitScope2 = null
      _hitList2 = null
      _countScope1 = null
    },
    selectReadonly,
    select(selector, context) {
      return copyNodes(selectReadonly(selector, context))
    },
    selectInto(selector, out, context) {
      return copyIntoBuffer(selectReadonly(selector, context), out)
    },
    first(selector, context) {
      const scope = context || _defaultScope
      if (_hitSel1 === selector && _hitScope1 === scope && _hitList1 !== null) {
        return _hitList1.length > 0 ? _hitList1[0]! : null
      }
      if (_hitSel2 === selector && _hitScope2 === scope && _hitList2 !== null) {
        return _hitList2.length > 0 ? _hitList2[0]! : null
      }
      if (resolveScope(scope)) {
        const hit = scanSoaOnSnap(
          _engine,
          _snap!,
          selector,
          scope,
          _lastScopeIsDoc,
          true,
          false,
        ) as Element | null | undefined
        if (hit !== undefined) {
          return hit
        }
      }
      return _engine.first(selector, scope)
    },
    count(selector, context) {
      const scope = context || _defaultScope
      if (
        _countSel1 === selector &&
        _countScope1 === scope &&
        _countVal1 >= 0
      ) {
        return _countVal1
      }
      if (_hitSel1 === selector && _hitScope1 === scope && _hitList1 !== null) {
        return _hitList1.length
      }
      if (_hitSel2 === selector && _hitScope2 === scope && _hitList2 !== null) {
        return _hitList2.length
      }
      if (resolveScope(scope)) {
        const c = countSoaOnSnap(
          _engine,
          _snap!,
          selector,
          scope,
          _lastScopeIsDoc,
        )
        if (c !== undefined) {
          _countSel1 = selector
          _countScope1 = scope
          _countVal1 = c
          return c
        }
      }
      return selectReadonlyQuery(_engine, selector, scope).length
    },
    forEach(selector, callback, context) {
      const list = selectReadonly(selector, context)
      for (let i = 0, len = list.length; i < len; i++) {
        callback(list[i]!, i)
      }
    },
  }
  return handle
}

let pooledBatch: PooledBatchHandle | null = null
let pooledBatchInUse = false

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
  const root = resolveRoot(engine, scope)
  const snap = root ? getOrBuildSoaSnapshot(engine, root) : undefined
  const cell: SoaStateCell | undefined =
    root && engine.soaLastDoc === root
      ? (engine.soaLastState as SoaStateCell | undefined)
      : undefined
  if (cell) {
    cell.frozenBatchDepth++
  }
  const usePooled = !pooledBatchInUse
  const q = usePooled
    ? pooledBatch || (pooledBatch = createPooledBatchQuery())
    : createPooledBatchQuery()
  if (usePooled) {
    pooledBatchInUse = true
  }
  q.init(engine, scope, root, snap)
  try {
    return fn(q)
  } finally {
    q.release()
    if (usePooled) {
      pooledBatchInUse = false
    }
    if (cell) {
      cell.frozenBatchDepth--
    }
  }
}

export function fastHookHitNodes(
  engine: EngineState,
  selector: string | undefined,
  scope: EngineContext,
  readonly = false,
): Element[] | null {
  if (engine.soaFastVer !== getDomHookVersion()) {
    return null
  }
  if (engine.soaFastSel1 === selector && engine.soaFastCtx1 === scope) {
    if (readonly && engine.soaFastPlan1 !== null) {
      ;(engine.soaFastPlan1 as { flags: number }).flags |=
        PLAN_FLAG_MATCHED_SHARED
    }
    return engine.soaFastNodes1
  }
  if (engine.soaFastSel2 === selector && engine.soaFastCtx2 === scope) {
    if (readonly && engine.soaFastPlan2 !== null) {
      ;(engine.soaFastPlan2 as { flags: number }).flags |=
        PLAN_FLAG_MATCHED_SHARED
    }
    return engine.soaFastNodes2
  }
  return null
}

export function fastHookHitCount(
  engine: EngineState,
  selector: string,
  scope: EngineContext,
): number {
  if (engine.soaFastCountVer !== getDomHookVersion()) {
    return -1
  }
  if (
    engine.soaFastCountSel1 === selector &&
    engine.soaFastCountCtx1 === scope
  ) {
    return engine.soaFastCountVal1
  }
  if (
    engine.soaFastCountSel2 === selector &&
    engine.soaFastCountCtx2 === scope
  ) {
    return engine.soaFastCountVal2
  }
  return -1
}
