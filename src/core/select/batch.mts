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

class PooledBatchQuery implements BatchQuery {
  private _engine!: EngineState
  private _defaultScope!: EngineContext
  private _doc: SoaRoot | null = null
  private _snap: SoaSnapshot | undefined = undefined
  private _soaOk = false
  private _defaultIsDoc = false
  private _lastScope!: EngineContext
  private _lastScopeIsDoc = false
  private _lastScopeSameDoc = false
  private _hitSel1: string | null = null
  private _hitScope1: EngineContext | null = null
  private _hitList1: readonly Element[] | null = null
  private _hitSel2: string | null = null
  private _hitScope2: EngineContext | null = null
  private _hitList2: readonly Element[] | null = null
  private _countSel1: string | null = null
  private _countScope1: EngineContext | null = null
  private _countVal1 = -1

  init(
    engine: EngineState,
    defaultScope: EngineContext,
    root: SoaRoot | null,
    snap: SoaSnapshot | undefined,
  ): this {
    this._engine = engine
    this._defaultScope = defaultScope
    this._doc = root
    this._snap = snap
    const soaOk = snap !== undefined && isSoaEnabled(engine)
    const defaultIsDoc =
      defaultScope === root ||
      defaultScope.nodeType === 9 ||
      isShadowRoot(defaultScope)
    if (soaOk) {
      syncIdsDupesMode(engine, snap!)
    }
    this._soaOk = soaOk
    this._defaultIsDoc = defaultIsDoc
    this._lastScope = defaultScope
    this._lastScopeIsDoc = defaultIsDoc
    this._lastScopeSameDoc = soaOk
    this._hitSel1 = null
    this._hitScope1 = null
    this._hitList1 = null
    this._hitSel2 = null
    this._hitScope2 = null
    this._hitList2 = null
    this._countSel1 = null
    this._countScope1 = null
    this._countVal1 = -1
    return this
  }

  release(): void {
    this._doc = null
    this._snap = undefined
    this._hitScope1 = null
    this._hitList1 = null
    this._hitScope2 = null
    this._hitList2 = null
    this._countScope1 = null
  }

  private _resolveScope(scope: EngineContext): boolean {
    if (scope === this._defaultScope) {
      this._lastScope = scope
      this._lastScopeIsDoc = this._defaultIsDoc
      this._lastScopeSameDoc = this._soaOk
      return this._soaOk
    }
    if (scope === this._lastScope) {
      return this._lastScopeSameDoc
    }
    this._lastScope = scope
    if (!this._soaOk) {
      this._lastScopeIsDoc = false
      this._lastScopeSameDoc = false
      return false
    }
    const isDoc =
      scope === this._doc || scope.nodeType === 9 || isShadowRoot(scope)
    this._lastScopeIsDoc = isDoc
    this._lastScopeSameDoc = isDoc
      ? scope === this._doc
      : scope.nodeType === 1 &&
        (this._snap!.isShadowRoot
          ? getNodeDense(this._snap!, scope as Element) !== undefined
          : scope.ownerDocument === this._doc)
    return this._lastScopeSameDoc
  }

  private _recordListHit(
    selector: string,
    scope: EngineContext,
    list: readonly Element[],
  ): void {
    this._hitSel2 = this._hitSel1
    this._hitScope2 = this._hitScope1
    this._hitList2 = this._hitList1
    this._hitSel1 = selector
    this._hitScope1 = scope
    this._hitList1 = list
  }

  selectReadonly = (
    selector: string,
    context?: EngineContext | null,
  ): readonly Element[] => {
    const scope = context || this._defaultScope
    if (
      this._hitSel1 === selector &&
      this._hitScope1 === scope &&
      this._hitList1 !== null
    ) {
      return this._hitList1
    }
    if (
      this._hitSel2 === selector &&
      this._hitScope2 === scope &&
      this._hitList2 !== null
    ) {
      return this._hitList2
    }
    if (this._resolveScope(scope)) {
      const hit = scanSoaOnSnap(
        this._engine,
        this._snap!,
        selector,
        scope,
        this._lastScopeIsDoc,
        false,
        true,
      ) as readonly Element[] | undefined
      if (hit !== undefined) {
        this._recordListHit(selector, scope, hit)
        return hit
      }
    }
    return selectReadonlyQuery(this._engine, selector, scope)
  }

  select = (selector: string, context?: EngineContext | null): Element[] => {
    return copyNodes(this.selectReadonly(selector, context))
  }

  selectInto = (
    selector: string,
    out: Element[],
    context?: EngineContext | null,
  ): Element[] => {
    return copyIntoBuffer(this.selectReadonly(selector, context), out)
  }

  first = (
    selector: string,
    context?: EngineContext | null,
  ): Element | null => {
    const scope = context || this._defaultScope
    if (
      this._hitSel1 === selector &&
      this._hitScope1 === scope &&
      this._hitList1 !== null
    ) {
      return this._hitList1.length > 0 ? this._hitList1[0]! : null
    }
    if (
      this._hitSel2 === selector &&
      this._hitScope2 === scope &&
      this._hitList2 !== null
    ) {
      return this._hitList2.length > 0 ? this._hitList2[0]! : null
    }
    if (this._resolveScope(scope)) {
      const hit = scanSoaOnSnap(
        this._engine,
        this._snap!,
        selector,
        scope,
        this._lastScopeIsDoc,
        true,
        false,
      ) as Element | null | undefined
      if (hit !== undefined) {
        return hit
      }
    }
    return this._engine.first(selector, scope)
  }

  count = (selector: string, context?: EngineContext | null): number => {
    const scope = context || this._defaultScope
    if (
      this._countSel1 === selector &&
      this._countScope1 === scope &&
      this._countVal1 >= 0
    ) {
      return this._countVal1
    }
    if (
      this._hitSel1 === selector &&
      this._hitScope1 === scope &&
      this._hitList1 !== null
    ) {
      return this._hitList1.length
    }
    if (
      this._hitSel2 === selector &&
      this._hitScope2 === scope &&
      this._hitList2 !== null
    ) {
      return this._hitList2.length
    }
    if (this._resolveScope(scope)) {
      const c = countSoaOnSnap(
        this._engine,
        this._snap!,
        selector,
        scope,
        this._lastScopeIsDoc,
      )
      if (c !== undefined) {
        this._countSel1 = selector
        this._countScope1 = scope
        this._countVal1 = c
        return c
      }
    }
    return selectReadonlyQuery(this._engine, selector, scope).length
  }

  forEach = (
    selector: string,
    callback: (element: Element, index: number) => void,
    context?: EngineContext | null,
  ): void => {
    const list = this.selectReadonly(selector, context)
    for (let i = 0, len = list.length; i < len; i++) {
      callback(list[i]!, i)
    }
  }
}

let pooledBatch: PooledBatchQuery | null = null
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
    ? pooledBatch || (pooledBatch = new PooledBatchQuery())
    : new PooledBatchQuery()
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
      ;(
        engine.soaFastPlan1 as { matchedNodesShared: boolean }
      ).matchedNodesShared = true
    }
    return engine.soaFastNodes1
  }
  if (engine.soaFastSel2 === selector && engine.soaFastCtx2 === scope) {
    if (readonly && engine.soaFastPlan2 !== null) {
      ;(
        engine.soaFastPlan2 as { matchedNodesShared: boolean }
      ).matchedNodesShared = true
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
