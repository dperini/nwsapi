import { getAttrExactBucket } from '../cache/soa/attr.mts'
import {
  getIdBucket,
  getTagBucket,
  readClassString,
} from '../cache/soa/buckets.mts'
import {
  asciiLower,
  getNodeDense,
  getOrBuildSoaSnapshot,
} from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import {
  escapeAttrValue,
  escapeIdent,
  isBucketAndTagUniqueInRange,
  isBucketUniqueInRange,
  isClassPairUniqueInRange,
  isUnanchoredChainUniqueOnSnap,
  isUniqueMatch,
  makeNthSegSpec,
  nthChildSegment,
  sortClassesByRarity,
  splitClasses,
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

const VOLATILE_ID_RE =
  /^(?::r[\da-z]+:|react-|ember\d+|mui-\d+|radix-|headlessui-|[0-9a-f]{8}-[0-9a-f]{4}-)/i
const STABLE_ATTRS = [
  'data-testid',
  'data-test',
  'data-cy',
  'aria-label',
  'name',
  'role',
]

function tryUniqueIdSelector(
  engine: EngineState,
  el: Element,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  scopeStart: number,
  scopeEnd: number,
  denseIdx: number,
  stable: boolean,
): string | null {
  const id = typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
  if (!id || (stable && VOLATILE_ID_RE.test(id))) {
    return null
  }
  const idSel = '#' + escapeIdent(id)
  if (snap && denseIdx >= 0) {
    const idInt = snap.idIds.get(id)
    const bucket = idInt !== undefined ? getIdBucket(snap, idInt) : undefined
    if (isBucketUniqueInRange(bucket, scopeStart, scopeEnd, denseIdx)) {
      return idSel
    }
    return null
  }
  return isUniqueMatch(engine, idSel, el, scope) ? idSel : null
}

function tryUniqueAttrSelector(
  engine: EngineState,
  el: Element,
  tag: string,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  scopeStart: number,
  scopeEnd: number,
  denseIdx: number,
): string | null {
  const wantTagId = snap ? (snap.tagIds.get(tag) ?? 0) : 0
  for (let i = 0, len = STABLE_ATTRS.length; i < len; i++) {
    const attr = STABLE_ATTRS[i]!
    const val = el.getAttribute(attr)
    if (!val) {
      continue
    }
    const escaped = escapeAttrValue(val)
    if (snap && denseIdx >= 0) {
      const bucket = getAttrExactBucket(engine, snap, attr, val)
      if (bucket) {
        if (isBucketUniqueInRange(bucket, scopeStart, scopeEnd, denseIdx)) {
          return `${tag}[${attr}="${escaped}"]`
        }
        if (
          wantTagId > 0 &&
          isBucketAndTagUniqueInRange(
            snap,
            bucket,
            wantTagId,
            scopeStart,
            scopeEnd,
            denseIdx,
          )
        ) {
          return `${tag}[${attr}="${escaped}"]`
        }
      }
      continue
    }
    const attrSel = `${tag}[${attr}="${escaped}"]`
    if (isUniqueMatch(engine, attrSel, el, scope)) {
      return attrSel
    }
    const bareAttrSel = `[${attr}="${escaped}"]`
    if (isUniqueMatch(engine, bareAttrSel, el, scope)) {
      return bareAttrSel
    }
  }
  return null
}

function tryUniqueTagSelector(
  engine: EngineState,
  el: Element,
  tag: string,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  scopeStart: number,
  scopeEnd: number,
  denseIdx: number,
): string | null {
  if (snap && denseIdx >= 0) {
    const tid = snap.tagIds.get(tag)
    const tBucket = tid !== undefined ? getTagBucket(snap, tid) : undefined
    return isBucketUniqueInRange(tBucket, scopeStart, scopeEnd, denseIdx)
      ? tag
      : null
  }
  return isUniqueMatch(engine, tag, el, scope) ? tag : null
}

function trySingleClassItem(
  engine: EngineState,
  el: Element,
  tag: string,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  scopeStart: number,
  scopeEnd: number,
  denseIdx: number,
  wantTagId: number,
  item: ScoredClass,
): string | null {
  const cSel = '.' + escapeIdent(item.cls)
  if (snap && denseIdx >= 0 && item.bucket) {
    if (isBucketUniqueInRange(item.bucket, scopeStart, scopeEnd, denseIdx)) {
      return cSel
    }
    if (
      wantTagId > 0 &&
      isBucketAndTagUniqueInRange(
        snap,
        item.bucket,
        wantTagId,
        scopeStart,
        scopeEnd,
        denseIdx,
      )
    ) {
      return tag + cSel
    }
    return null
  }
  if (isUniqueMatch(engine, cSel, el, scope)) {
    return cSel
  }
  const tcSel = tag + cSel
  return isUniqueMatch(engine, tcSel, el, scope) ? tcSel : null
}

function tryUniqueClassSelector(
  engine: EngineState,
  el: Element,
  tag: string,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  scopeStart: number,
  scopeEnd: number,
  denseIdx: number,
): string | null {
  const scored = sortClassesByRarity(splitClasses(readClassString(el)), snap)
  if (scored.length === 0) {
    return null
  }
  const wantTagId = snap ? (snap.tagIds.get(tag) ?? 0) : 0
  for (let i = 0, len = scored.length; i < len; i++) {
    const hit = trySingleClassItem(
      engine,
      el,
      tag,
      scope,
      snap,
      scopeStart,
      scopeEnd,
      denseIdx,
      wantTagId,
      scored[i]!,
    )
    if (hit !== null) {
      return hit
    }
  }
  if (scored.length >= 2) {
    const first = scored[0]!
    const second = scored[1]!
    const pairSel = '.' + escapeIdent(first.cls) + '.' + escapeIdent(second.cls)
    if (snap && denseIdx >= 0 && first.bucket && second.cid >= 0) {
      return isClassPairUniqueInRange(
        snap,
        first.bucket,
        second.cid,
        scopeStart,
        scopeEnd,
        denseIdx,
      )
        ? pairSel
        : null
    }
    return isUniqueMatch(engine, pairSel, el, scope) ? pairSel : null
  }
  return null
}

function trySingleElementSelector(
  engine: EngineState,
  el: Element,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  scopeStart: number,
  scopeEnd: number,
  denseIdx: number,
  stable: boolean,
): string | null {
  const tag = asciiLower(el.localName)
  return (
    tryUniqueIdSelector(
      engine,
      el,
      scope,
      snap,
      scopeStart,
      scopeEnd,
      denseIdx,
      stable,
    ) ??
    tryUniqueAttrSelector(
      engine,
      el,
      tag,
      scope,
      snap,
      scopeStart,
      scopeEnd,
      denseIdx,
    ) ??
    tryUniqueTagSelector(
      engine,
      el,
      tag,
      scope,
      snap,
      scopeStart,
      scopeEnd,
      denseIdx,
    ) ??
    tryUniqueClassSelector(
      engine,
      el,
      tag,
      scope,
      snap,
      scopeStart,
      scopeEnd,
      denseIdx,
    )
  )
}

function stepSelectorSegment(
  engine: EngineState,
  el: Element,
  cur: Element,
  curDense: number,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  scopeStart: number,
  scopeEnd: number,
  elDense: number,
  segments: string[],
  segSpecs: ChainSeg[],
): string | null {
  const scored = sortClassesByRarity(splitClasses(readClassString(cur)), snap)
  const usedClass = scored.length > 0
  const tag = asciiLower(cur.localName)
  const curTagId = snap && curDense >= 0 ? snap.tagId[curDense]! : 0
  const seg = usedClass
    ? `${tag}.${escapeIdent(scored[0]!.cls)}`
    : nthChildSegment(cur, tag, snap, curDense)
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
  const nthSeg = nthChildSegment(cur, tag, snap, curDense)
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

/**
 * Fast internal entry point reusing an already-validated `SoaSnapshot` and
 * known `[scopeStart, scopeEnd)` + `elDense`.
 */
export function minimalSelectorOnSnap(
  engine: EngineState,
  el: Element,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  scopeStart: number,
  scopeEnd: number,
  elDense: number,
  stable: boolean,
): string {
  const direct = trySingleElementSelector(
    engine,
    el,
    scope,
    snap,
    scopeStart,
    scopeEnd,
    elDense,
    stable,
  )
  if (direct !== null) {
    return direct
  }
  const segments: string[] = []
  const segSpecs: ChainSeg[] = []
  let cur: Element | null = el
  let curDense = elDense
  while (cur && cur !== scope) {
    if (cur !== el) {
      const anchor = trySingleElementSelector(
        engine,
        cur,
        scope,
        snap,
        scopeStart,
        scopeEnd,
        curDense,
        stable,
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
    }
    const matched = stepSelectorSegment(
      engine,
      el,
      cur,
      curDense,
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
  return segments.join(' > ') || asciiLower(el.localName)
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
  let scopeEnd = snap ? snap.nodes.length : 0x7fffffff
  let elDense = -1
  if (snap) {
    if (scope.nodeType === 1) {
      const sd = getNodeDense(snap, scope as Element)
      if (sd !== undefined) {
        scopeStart = sd + 1
        scopeEnd = snap.subtreeEnd[sd]!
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
