import { getDomHookVersion } from '../cache/soa/hook-ring.mts'
import {
  getNodeDense,
  isShadowRoot,
  resolveElementRoot,
} from '../cache/soa/snapshot.mts'
import type { SoaRoot, SoaStateCell } from '../cache/soa/types.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { copyIntoBuffer, selectReadonlyQuery } from './batch.mts'
import { lookupCachedPlan } from './soa/cache.mts'
import { copyNodes } from './soa/exec.mts'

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
 * `selectReadonly()`, `first()`, `selectInto()`, and `select()` check a single
 * integer version counter (`~3–5 ns`) with zero selector/context dispatch.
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
  const matchSym = Symbol('nwsapi.m')
  let matchVer = -1
  let matchCfgGen = -1
  let matchStamp = 0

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
    if (
      cachedVer === getDomHookVersion() &&
      cachedCfgGen === engine.configGen &&
      !engine.hasExtensions &&
      cachedNodes !== null
    ) {
      return cachedNodes
    }
    return refresh()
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
        !engine.Config['DOM_HOOKS'] ||
        engine.Config.LEGACY ||
        engine.hasExtensions
      ) {
        return engine.match(selector, element)
      }
      const ver = getDomHookVersion()
      if (ver !== matchVer || engine.configGen !== matchCfgGen) {
        matchVer = ver
        matchCfgGen = engine.configGen
        matchStamp += 2
      }
      const expando = element as unknown as Record<symbol, number | undefined>
      const cached = expando[matchSym]
      if (cached === matchStamp) {
        return false
      }
      if (cached === matchStamp + 1) {
        return true
      }
      const result = engine.match(selector, element)
      expando[matchSym] = result ? matchStamp + 1 : matchStamp
      return result
    },
  }
}
