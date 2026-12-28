import { getAttrExactBucket } from '../cache/soa/attr/attr.mts'
import {
  getClassBucket,
  getIdBucket,
  getTagBucket,
  MAX_CLASS_BITS,
  OVERFLOW_CLASS_FLAG,
  readClassString,
} from '../cache/soa/buckets.mts'
import { asciiLower } from '../cache/soa/snapshot.mts'
import {
  AI_TEST_ATTR_NAMES,
  VOLATILE_ID_RE,
} from './ai-constants.generated.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { getSnapClassNames, getSnapIdNames } from './text.mts'
import {
  escapeAttrValue,
  escapeIdent,
  isBucketAndTagUniqueInRange,
  isBucketUniqueInRange,
  isClassPairUniqueInRange,
  isUniqueMatch,
  sortClassesByRarity,
  splitClasses,
} from './uniqueness.mts'
import type { ScoredClass } from './uniqueness.mts'

const STABLE_ATTRS: readonly string[] = ([] as string[]).concat(
  AI_TEST_ATTR_NAMES,
  ['aria-label', 'name', 'role'],
)
const EMPTY_SCORED: ScoredClass[] = []

export function resolveTagName(
  el: Element,
  snap: SoaSnapshot | undefined,
  denseIdx: number,
  tagNames: string[] | undefined,
): string {
  if (tagNames && snap && denseIdx >= 0) {
    const name = tagNames[snap.tagId[denseIdx]!]
    if (name !== undefined) {
      return name
    }
  }
  return asciiLower(el.localName)
}

export function getElementScoredClasses(
  el: Element,
  snap: SoaSnapshot | undefined,
  denseIdx: number,
): ScoredClass[] {
  if (snap && denseIdx >= 0) {
    const bitsLo = snap.classBits[denseIdx]!
    const bitsHi = snap.classBitsHi[denseIdx]!
    if (bitsLo === 0 && bitsHi === 0) {
      return EMPTY_SCORED
    }
    if ((bitsHi & OVERFLOW_CLASS_FLAG) === 0) {
      const classNames = getSnapClassNames(snap)
      const scored: ScoredClass[] = []
      let lo = bitsLo
      while (lo !== 0) {
        const lsb = lo & -lo
        const cid = 31 - Math.clz32(lsb)
        const cls = classNames[cid]
        if (cls !== undefined) {
          const bucket = getClassBucket(snap, cid)
          scored[scored.length] = {
            cls,
            cid,
            bucket,
            // canon: ignore-next(sentinel-literal) -- JS signed 32-bit SMI infinity sentinel for selector scoring, distinct from STRPOOL_ARENA_MASK in .config/engine-constants.json
            count: bucket ? bucket.length : 0x7fffffff,
          }
        }
        lo ^= lsb
      }
      let hi = bitsHi
      while (hi !== 0) {
        const lsb = hi & -hi
        const cid = MAX_CLASS_BITS + (31 - Math.clz32(lsb))
        const cls = classNames[cid]
        if (cls !== undefined) {
          const bucket = getClassBucket(snap, cid)
          scored[scored.length] = {
            cls,
            cid,
            bucket,
            // canon: ignore-next(sentinel-literal) -- JS signed 32-bit SMI infinity sentinel for selector scoring, distinct from STRPOOL_ARENA_MASK in .config/engine-constants.json
            count: bucket ? bucket.length : 0x7fffffff,
          }
        }
        hi ^= lsb
      }
      if (scored.length > 1) {
        scored.sort((a, b) => a.count - b.count)
      }
      return scored.length > 0 ? scored : EMPTY_SCORED
    }
  }
  const raw = readClassString(el)
  return raw ? sortClassesByRarity(splitClasses(raw), snap) : EMPTY_SCORED
}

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
  if (snap && denseIdx >= 0) {
    const idInt = snap.idId[denseIdx]!
    if (idInt === 0) {
      return null
    }
    const id = getSnapIdNames(snap)[idInt]
    if (!id || (stable && VOLATILE_ID_RE.test(id))) {
      return null
    }
    const bucket = getIdBucket(snap, idInt)
    return isBucketUniqueInRange(bucket, scopeStart, scopeEnd, denseIdx, snap)
      ? '#' + escapeIdent(id)
      : null
  }
  const id = typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
  if (!id || (stable && VOLATILE_ID_RE.test(id))) {
    return null
  }
  const idSel = '#' + escapeIdent(id)
  return isUniqueMatch(engine, idSel, el, scope) ? idSel : null
}

function readCandidateAttrVal(
  el: Element,
  snap: SoaSnapshot | undefined,
  denseIdx: number,
  attr: string,
): string | null {
  if (snap !== undefined && denseIdx >= 0) {
    const idx = snap.attrIndex?.get(attr)
    if (idx !== undefined) {
      if ((idx.presenceBits[denseIdx >>> 5]! & (1 << (denseIdx & 31))) === 0) {
        return null
      }
      if (idx.valuesByDense !== null) {
        return idx.valuesByDense[denseIdx] ?? null
      }
    }
  }
  return el.getAttribute(attr)
}

function tryUniqueAttrOnSnap(
  engine: EngineState,
  snap: SoaSnapshot,
  tag: string,
  attr: string,
  val: string,
  escaped: string,
  wantTagId: number,
  scopeStart: number,
  scopeEnd: number,
  denseIdx: number,
): string | null {
  const bucket = getAttrExactBucket(engine, snap, attr, val)
  if (!bucket) {
    return null
  }
  if (
    isBucketUniqueInRange(bucket, scopeStart, scopeEnd, denseIdx, snap) ||
    (wantTagId > 0 &&
      isBucketAndTagUniqueInRange(
        snap,
        bucket,
        wantTagId,
        scopeStart,
        scopeEnd,
        denseIdx,
      ))
  ) {
    return `${tag}[${attr}="${escaped}"]`
  }
  return null
}

const stableAttrVals: Array<string | null> = [
  null,
  null,
  null,
  null,
  null,
  null,
]

function collectStableAttrs(el: Element): number {
  const attrs = el.attributes
  if (!attrs) {
    return -1
  }
  const len = attrs.length
  if (len === 0) {
    return 0
  }
  stableAttrVals[0] = null
  stableAttrVals[1] = null
  stableAttrVals[2] = null
  stableAttrVals[3] = null
  stableAttrVals[4] = null
  stableAttrVals[5] = null
  let found = 0
  for (let i = 0; i < len; i++) {
    const attr = attrs[i]!
    const name = attr.name
    if (name === 'data-testid') {
      stableAttrVals[0] = attr.value
      found++
    } else if (name === 'data-test') {
      stableAttrVals[1] = attr.value
      found++
    } else if (name === 'data-cy') {
      stableAttrVals[2] = attr.value
      found++
    } else if (name === 'aria-label') {
      stableAttrVals[3] = attr.value
      found++
    } else if (name === 'name') {
      stableAttrVals[4] = attr.value
      found++
    } else if (name === 'role') {
      stableAttrVals[5] = attr.value
      found++
    }
  }
  return found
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
  const hasSnapDense = snap !== undefined && denseIdx >= 0
  if (el.hasAttributes && !el.hasAttributes()) {
    return null
  }
  const collected = collectStableAttrs(el)
  if (collected === 0) {
    return null
  }
  const wantTagId = hasSnapDense ? snap.tagId[denseIdx]! : 0
  for (let i = 0, len = STABLE_ATTRS.length; i < len; i++) {
    const attr = STABLE_ATTRS[i]!
    const val =
      collected > 0
        ? stableAttrVals[i]!
        : readCandidateAttrVal(el, snap, denseIdx, attr)
    if (!val) {
      continue
    }
    const escaped = escapeAttrValue(val)
    if (hasSnapDense) {
      const hit = tryUniqueAttrOnSnap(
        engine,
        snap,
        tag,
        attr,
        val,
        escaped,
        wantTagId,
        scopeStart,
        scopeEnd,
        denseIdx,
      )
      if (hit !== null) {
        return hit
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
    const tid = snap.tagId[denseIdx]!
    const tBucket = tid > 0 ? getTagBucket(snap, tid) : undefined
    return isBucketUniqueInRange(tBucket, scopeStart, scopeEnd, denseIdx, snap)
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
    if (
      isBucketUniqueInRange(item.bucket, scopeStart, scopeEnd, denseIdx, snap)
    ) {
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
  scored: ScoredClass[],
): string | null {
  if (scored.length === 0) {
    return null
  }
  const wantTagId = snap && denseIdx >= 0 ? snap.tagId[denseIdx]! : 0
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

/**
 * Attempts to synthesize a single-element unique selector (`#id`, stable
 * `[attr]`, unique tag, or rarest `.class`/`.c1.c2`), returning `scoredOut` so
 * callers can reuse the element's rarity-sorted class list without re-reading
 * the DOM.
 */
export function trySingleElementSelector(
  engine: EngineState,
  el: Element,
  tag: string,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  scopeStart: number,
  scopeEnd: number,
  denseIdx: number,
  stable: boolean,
  scoredOut: { classes: ScoredClass[] | null },
): string | null {
  const fast =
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
    )
  if (fast !== null) {
    return fast
  }
  const scored = getElementScoredClasses(el, snap, denseIdx)
  scoredOut.classes = scored
  return tryUniqueClassSelector(
    engine,
    el,
    tag,
    scope,
    snap,
    scopeStart,
    scopeEnd,
    denseIdx,
    scored,
  )
}
