import { PLAN_FLAG_USES_SCOPE } from '../cache/soa/evict/evict.mts'
import { getDomHookVersion } from '../cache/soa/hook-ring.mts'
import {
  getNodeDense,
  getOrBuildSoaSnapshot,
  isShadowRoot,
  resolveElementRoot,
} from '../cache/soa/snapshot.mts'
import type { SoaRoot, SoaSnapshot, SoaStateCell } from '../cache/soa/types.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { copyIntoBuffer, selectReadonlyQuery } from './batch.mts'
import { lookupCachedPlan } from './soa/cache.mts'
import type { PreparedSoa } from './soa/cache.mts'
import { copyNodes } from './soa/exec.mts'
import { getPreparedForSnap, isSoaEnabled } from './soa/select.mts'
import { evalPreparedMatchAt } from './soa/single.mts'

export interface PreparedQuery {
  readonly selector: string
  select: () => Element[]
  selectReadonly: () => readonly Element[]
  selectInto: (out: Element[]) => Element[]
  first: () => Element | null
  count: () => number
  forEach: (callback: (element: Element, index: number) => void) => void
  match: (element: Element) => boolean
}

/**
 * Creates a reusable prepared query handle bound to `(selector, context)`.
 * When `DOM_HOOKS` is active and the document is clean, `count()`,
 * `selectReadonly()`, `first()`, `selectInto()`, `select()`, and `match()`
 * check a single integer version counter with zero selector/context dispatch
 * and zero per-query `Symbol` hidden-class pollution.
 */
export function createPreparedQuery(
  engine: EngineState,
  selector: string,
  context?: EngineContext | null,
): PreparedQuery {
  const scope: EngineContext = context || engine.doc
  const isDoc =
    scope === engine.doc || scope.nodeType === 9 || isShadowRoot(scope)
  const doc: SoaRoot | null = isDoc
    ? (scope as SoaRoot)
    : scope.nodeType === 1
      ? resolveElementRoot(scope as Element) || engine.doc
      : null
  let cachedVer = -1
  let cachedCfgGen = -1
  let cachedNodes: readonly Element[] | null = null
  let matchVer = -1
  let matchCfgGen = -1
  let matchSnap: SoaSnapshot | null = null
  let matchPrepared: PreparedSoa | null = null

  const canCachePreparedHit = (
    cell: SoaStateCell | undefined,
    ver: number,
  ): boolean => {
    if (
      !engine.Config['DOM_HOOKS'] ||
      engine.Config.LEGACY ||
      engine.hasExtensions ||
      !cell ||
      !cell.domHooksActive ||
      cell.lastHookVersion !== ver ||
      cell.current.kind !== 'ready'
    ) {
      return false
    }
    const snap = cell.current.snapshot
    const useElemMap = !engine.Config.IDS_DUPES && !isDoc
    const prepared = lookupCachedPlan(snap, selector, useElemMap)
    return (
      prepared !== undefined &&
      prepared !== null &&
      prepared.formFlags === null &&
      (isDoc || getNodeDense(snap, scope as Element) !== undefined)
    )
  }

  const refresh = (): readonly Element[] => {
    const list = selectReadonlyQuery(engine, selector, scope)
    const cell =
      doc !== null && engine.soaLastDoc === doc
        ? (engine.soaLastState as SoaStateCell | undefined)
        : undefined
    const ver = getDomHookVersion()
    if (canCachePreparedHit(cell, ver)) {
      cachedVer = ver
      cachedCfgGen = engine.configGen
      cachedNodes = list
    } else {
      cachedVer = -1
      cachedNodes = null
    }
    return list
  }

  const getReadonly = (): readonly Element[] => {
    const ver = getDomHookVersion()
    if (
      ver !== -1 &&
      cachedVer === ver &&
      cachedCfgGen === engine.configGen &&
      !engine.hasExtensions &&
      cachedNodes !== null
    ) {
      return cachedNodes
    }
    return refresh()
  }

  const refreshMatchCache = (ver: number): void => {
    matchVer = ver
    matchCfgGen = engine.configGen
    matchSnap = null
    matchPrepared = null
    if (doc === null || !isSoaEnabled(engine)) {
      return
    }
    const snap = getOrBuildSoaSnapshot(engine, doc)
    if (!snap) {
      return
    }
    const cell =
      engine.soaLastDoc === doc
        ? (engine.soaLastState as SoaStateCell | undefined)
        : undefined
    if (!cell || !cell.domHooksActive || cell.lastHookVersion !== ver) {
      return
    }
    const prepared = getPreparedForSnap(engine, snap, selector, true, doc)
    if (
      prepared &&
      (prepared.flags & PLAN_FLAG_USES_SCOPE) === 0 &&
      prepared.formFlags === null
    ) {
      matchSnap = snap
      matchPrepared = prepared
    }
  }

  return {
    selector,
    select(): Element[] {
      return copyNodes(getReadonly())
    },
    selectReadonly: getReadonly,
    selectInto(out: Element[]): Element[] {
      return copyIntoBuffer(getReadonly(), out)
    },
    first(): Element | null {
      const list = getReadonly()
      return list.length > 0 ? list[0]! : null
    },
    count(): number {
      return getReadonly().length
    },
    forEach(callback: (element: Element, index: number) => void): void {
      const list = getReadonly()
      for (let i = 0, len = list.length; i < len; i++) {
        callback(list[i]!, i)
      }
    },
    match(element: Element): boolean {
      if (
        !element ||
        !engine.Config['DOM_HOOKS'] ||
        engine.Config.LEGACY ||
        engine.hasExtensions
      ) {
        return engine.match(selector, element)
      }
      const ver = getDomHookVersion()
      if (ver !== -1) {
        if (ver !== matchVer || engine.configGen !== matchCfgGen) {
          refreshMatchCache(ver)
        }
        if (matchSnap !== null && matchPrepared !== null) {
          const d = getNodeDense(matchSnap, element)
          if (d !== undefined) {
            return evalPreparedMatchAt(engine, matchSnap, matchPrepared, d)
          }
        }
      }
      return engine.match(selector, element)
    },
  }
}
