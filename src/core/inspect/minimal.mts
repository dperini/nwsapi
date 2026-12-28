import { getNodeDense, getOrBuildSoaSnapshot } from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import {
  getElementScoredClasses,
  resolveTagName,
  trySingleElementSelector,
} from './single-selector.mts'
import {
  escapeIdent,
  isUnanchoredChainUniqueOnSnap,
  isUniqueMatch,
  makeNthSegSpec,
  nthChildSegment,
  verifyAnchoredCandidate,
} from './uniqueness.mts'
import type { ChainSeg, ScoredClass } from './uniqueness.mts'

export interface MinimalSelectorOptions {
  /**
   * Avoid volatile-looking auto-generated IDs (e.g. UUIDs, `:r0:`, numeric
   * suffixes).
   */
  stable?: boolean
}

function stepSelectorSegment(
  engine: EngineState,
  el: Element,
  cur: Element,
  curTag: string,
  curDense: number,
  scored: ScoredClass[],
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  scopeStart: number,
  scopeEnd: number,
  elDense: number,
  segments: string[],
  segSpecs: ChainSeg[],
): string | null {
  const usedClass = scored.length > 0
  const curTagId = snap && curDense >= 0 ? snap.tagId[curDense]! : 0
  const seg = usedClass
    ? `${curTag}.${escapeIdent(scored[0]!.cls)}`
    : nthChildSegment(cur, curTag, snap, curDense)
  const spec: ChainSeg = usedClass
    ? { tagId: curTagId, classId: scored[0]!.cid, childIdx: 0 }
    : makeNthSegSpec(snap, curDense, curTagId)
  segments.unshift(seg)
  segSpecs.unshift(spec)
  const useSnapCheck = snap !== undefined && elDense >= 0 && curDense >= 0
  if (useSnapCheck) {
    if (
      isUnanchoredChainUniqueOnSnap(
        snap,
        segSpecs,
        scopeStart,
        scopeEnd,
        elDense,
      )
    ) {
      return segments.join(' > ')
    }
  } else {
    const candidate = segments.join(' > ')
    if (isUniqueMatch(engine, candidate, el, scope)) {
      return candidate
    }
  }
  if (!usedClass) {
    return null
  }
  const nthSeg = nthChildSegment(cur, curTag, snap, curDense)
  if (nthSeg === seg) {
    return null
  }
  segments[0] = nthSeg
  segSpecs[0] = makeNthSegSpec(snap, curDense, curTagId)
  if (useSnapCheck) {
    return isUnanchoredChainUniqueOnSnap(
      snap,
      segSpecs,
      scopeStart,
      scopeEnd,
      elDense,
    )
      ? segments.join(' > ')
      : null
  }
  const nthCand = segments.join(' > ')
  return isUniqueMatch(engine, nthCand, el, scope) ? nthCand : null
}

let anchorMemoBySnap: WeakMap<
  SoaSnapshot,
  {
    generation: number
    scopeStart: number
    scopeEnd: number
    stable: boolean
    map: Map<number, string | null>
  }
> | null = null

function getAnchorMemo(
  snap: SoaSnapshot,
  scopeStart: number,
  scopeEnd: number,
  stable: boolean,
): Map<number, string | null> | null {
  if (typeof WeakMap !== 'function' || typeof Map !== 'function') {
    return null
  }
  if (!anchorMemoBySnap) {
    anchorMemoBySnap = new WeakMap()
  }
  let entry = anchorMemoBySnap.get(snap)
  if (
    !entry ||
    entry.generation !== snap.generation ||
    entry.scopeStart !== scopeStart ||
    entry.scopeEnd !== scopeEnd ||
    entry.stable !== stable
  ) {
    entry = {
      generation: snap.generation,
      scopeStart,
      scopeEnd,
      stable,
      map: new Map(),
    }
    anchorMemoBySnap.set(snap, entry)
  }
  return entry.map
}

/**
 * Fast internal entry point reusing an already-validated `SoaSnapshot` and
 * known `[scopeStart, scopeEnd)` + `elDense`.
 */
function resolveMemoizedAnchor(
  engine: EngineState,
  cur: Element,
  curTag: string,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  scopeStart: number,
  scopeEnd: number,
  curDense: number,
  stable: boolean,
  scoredOut: { classes: ScoredClass[] | null },
): string | null {
  scoredOut.classes = null
  const memo =
    snap && curDense >= 0
      ? getAnchorMemo(snap, scopeStart, scopeEnd, stable)
      : null
  if (memo && memo.has(curDense)) {
    return memo.get(curDense)!
  }
  const anchor = trySingleElementSelector(
    engine,
    cur,
    curTag,
    scope,
    snap,
    scopeStart,
    scopeEnd,
    curDense,
    stable,
    scoredOut,
  )
  if (memo) {
    memo.set(curDense, anchor)
  }
  return anchor
}

export function minimalSelectorOnSnap(
  engine: EngineState,
  el: Element,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  scopeStart: number,
  scopeEnd: number,
  elDense: number,
  stable: boolean,
  tagNames?: string[],
): string {
  const elTag = resolveTagName(el, snap, elDense, tagNames)
  const scoredOut: { classes: ScoredClass[] | null } = { classes: null }
  const direct = trySingleElementSelector(
    engine,
    el,
    elTag,
    scope,
    snap,
    scopeStart,
    scopeEnd,
    elDense,
    stable,
    scoredOut,
  )
  if (direct !== null) {
    return direct
  }
  const segments: string[] = []
  const segSpecs: ChainSeg[] = []
  let cur: Element | null = el
  let curDense = elDense
  while (cur && cur !== scope) {
    const curTag =
      cur === el ? elTag : resolveTagName(cur, snap, curDense, tagNames)
    let curScored: ScoredClass[] | null = cur === el ? scoredOut.classes : null
    if (cur !== el) {
      const anchor = resolveMemoizedAnchor(
        engine,
        cur,
        curTag,
        scope,
        snap,
        scopeStart,
        scopeEnd,
        curDense,
        stable,
        scoredOut,
      )
      if (anchor !== null) {
        segments.unshift(anchor)
        const candidate = segments.join(' > ')
        if (
          verifyAnchoredCandidate(
            engine,
            el,
            scope,
            snap,
            scopeStart,
            scopeEnd,
            elDense,
            curDense,
            segSpecs,
            candidate,
          )
        ) {
          return candidate
        }
        break
      }
      curScored = scoredOut.classes
    }
    const matched = stepSelectorSegment(
      engine,
      el,
      cur,
      curTag,
      curDense,
      curScored ?? getElementScoredClasses(cur, snap, curDense),
      scope,
      snap,
      scopeStart,
      scopeEnd,
      elDense,
      segments,
      segSpecs,
    )
    if (matched !== null) {
      return matched
    }
    if (snap && curDense >= 0) {
      curDense = snap.parentIdx[curDense]!
      cur = curDense >= 0 ? snap.nodes[curDense]! : null
    } else {
      cur = cur.parentElement
      curDense = -1
    }
  }
  return segments.join(' > ') || elTag
}

/**
 * Synthesizes the shortest, stable, guaranteed-unique CSS4 selector for `el`
 * within `context` (defaulting to `engine.doc`), leveraging SoA posting-list
 * cardinalities for microsecond uniqueness checks.
 */
export function minimalSelector(
  engine: EngineState,
  el: Element,
  context?: EngineContext | null,
  options?: MinimalSelectorOptions,
): string {
  const scope: EngineContext = context || engine.doc
  const stable = options?.stable ?? true
  const doc =
    scope.nodeType === 9
      ? (scope as Document)
      : scope.ownerDocument || engine.doc
  const snap = doc ? getOrBuildSoaSnapshot(engine, doc) : undefined
  let scopeStart = 0
  // canon: ignore-next(sentinel-literal) -- JS signed 32-bit SMI infinity sentinel for selector scoring, distinct from STRPOOL_ARENA_MASK in .config/engine-constants.json
  let scopeEnd = snap ? snap.nodes.length : 0x7fffffff
  let elDense = -1
  if (snap) {
    if (scope.nodeType === 1) {
      const sd = getNodeDense(snap, scope as Element)
      if (sd !== undefined) {
        scopeStart = sd + 1
        scopeEnd = snap.isDenseOrdered
          ? snap.subtreeEnd[sd]!
          : snap.nodes.length
      }
    }
    elDense = getNodeDense(snap, el) ?? -1
  }
  return minimalSelectorOnSnap(
    engine,
    el,
    scope,
    snap,
    scopeStart,
    scopeEnd,
    elDense,
    stable,
  )
}
