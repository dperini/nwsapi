import { ancestorBloomMayMatch } from '../cache/soa/bloom.mts'
import { readClassString } from '../cache/soa/buckets.mts'
import {
  asciiLower,
  getNodeDense,
  getOrBuildSoaSnapshot,
} from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { buildRuleBuckets } from './compile.mts'
import type { CompiledRuleArm, CompiledRuleBuckets } from './compile.mts'
import {
  buildResolvedSnapBuckets,
  nextStamp,
  scanSnapNode,
} from './resolve.mts'
import type { ResolvedSnapBuckets } from './resolve.mts'
import { compareSpecificity } from './specificity.mts'
import type { Specificity } from './specificity.mts'

export interface CascadeMatch {
  index: number
  selector: string
  specificity: Specificity
}

export interface SelectorSetResult {
  matches: Element[][]
  matchedRuleCount: number
  elementsScanned: number
  bloomPruned: number
}

export interface SelectorSet {
  readonly size: number
  readonly selectors: readonly string[]
  matchElement: (element: Element) => number[]
  cascade: (element: Element) => CascadeMatch[]
  matchAll: (context?: EngineContext | null) => SelectorSetResult
}

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13
}

function forEachClassToken(raw: string, cb: (tok: string) => void): void {
  if (!raw) {
    return
  }
  for (let i = 0, len = raw.length; i < len;) {
    while (i < len && isSpace(raw.charCodeAt(i))) {
      i++
    }
    if (i >= len) {
      break
    }
    let end = i + 1
    while (end < len && !isSpace(raw.charCodeAt(end))) {
      end++
    }
    cb(i === 0 && end === len ? raw : raw.slice(i, end))
    i = end + 1
  }
}

function insertSortedCascade(list: CascadeMatch[], item: CascadeMatch): void {
  let i = list.length
  while (i > 0) {
    const prev = list[i - 1]!
    const cmp = compareSpecificity(prev.specificity, item.specificity)
    if (cmp < 0 || (cmp === 0 && prev.index <= item.index)) {
      break
    }
    list[i] = prev
    i--
  }
  list[i] = item
}

function collectCandidateArmsDom(
  el: Element,
  buckets: CompiledRuleBuckets,
  out: CompiledRuleArm[],
): void {
  out.length = 0
  if (buckets.byId.size > 0) {
    const id = typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
    if (id) {
      const list = buckets.byId.get(id)
      if (list) {
        for (let i = 0, len = list.length; i < len; i++) {
          out[out.length] = list[i]!
        }
      }
    }
  }
  if (buckets.byClass.size > 0) {
    const rawClass = readClassString(el)
    if (rawClass) {
      forEachClassToken(rawClass, tok => {
        const list = buckets.byClass.get(tok)
        if (list) {
          for (let i = 0, len = list.length; i < len; i++) {
            out[out.length] = list[i]!
          }
        }
      })
    }
  }
  if (buckets.byTag.size > 0) {
    const tag = asciiLower(el.localName)
    const list = buckets.byTag.get(tag)
    if (list) {
      for (let i = 0, len = list.length; i < len; i++) {
        out[out.length] = list[i]!
      }
    }
  }
  for (let i = 0, len = buckets.universal.length; i < len; i++) {
    out[out.length] = buckets.universal[i]!
  }
}

function evalArmDom(
  engine: EngineState,
  arm: CompiledRuleArm,
  el: Element,
  snap: SoaSnapshot | undefined,
  denseIdx: number,
): -1 | 0 | 1 {
  if (
    snap !== undefined &&
    denseIdx >= 0 &&
    (arm.ancestorBloomLo !== 0 || arm.ancestorBloomHi !== 0) &&
    !ancestorBloomMayMatch(
      snap.ancestorBloomLo,
      snap.ancestorBloomHi,
      denseIdx,
      arm.ancestorBloomLo,
      arm.ancestorBloomHi,
    )
  ) {
    return -1
  }
  return engine.matchPublic(arm.branch, el) ? 1 : 0
}

function resolveSnapRange(
  engine: EngineState,
  scope: EngineContext,
): { snap: SoaSnapshot; start: number; end: number } | null {
  const doc =
    scope.nodeType === 9
      ? (scope as Document)
      : scope.ownerDocument || engine.doc
  const snap = doc ? getOrBuildSoaSnapshot(engine, doc) : undefined
  if (!snap) {
    return null
  }
  if (scope.nodeType === 9) {
    return { snap, start: 0, end: snap.nodes.length }
  }
  const scopeDense = getNodeDense(snap, scope as Element)
  if (scopeDense === undefined) {
    return null
  }
  return {
    snap,
    start: scopeDense + 1,
    end: snap.subtreeEnd[scopeDense]!,
  }
}

function matchAllDomFallback(
  engine: EngineState,
  scope: EngineContext,
  buckets: CompiledRuleBuckets,
  scratchArms: CompiledRuleArm[],
  seenStamp: Uint32Array,
  stampRef: { value: number },
  matches: Element[][],
): number {
  const nodes = Array.from(engine.byTag('*', scope))
  const total = nodes.length
  for (let d = 0; d < total; d++) {
    const el = nodes[d]!
    collectCandidateArmsDom(el, buckets, scratchArms)
    if (scratchArms.length === 0) {
      continue
    }
    const stamp = nextStamp(seenStamp, stampRef.value)
    stampRef.value = stamp
    for (let i = 0, len = scratchArms.length; i < len; i++) {
      const arm = scratchArms[i]!
      if (seenStamp[arm.index] === stamp) {
        continue
      }
      if (evalArmDom(engine, arm, el, undefined, -1) === 1) {
        seenStamp[arm.index] = stamp
        const bucket = matches[arm.index]!
        bucket[bucket.length] = el
      }
    }
  }
  return total
}

/**
 * Compiles multiple CSS selectors into a rightmost-key indexed `SelectorSet`
 * with pure-SoA integer dispatch and ancestor Bloom prefiltering.
 */
export function compileSelectorSet(
  engine: EngineState,
  selectors: readonly string[],
): SelectorSet {
  const buckets = buildRuleBuckets(selectors)
  const ruleCount = buckets.selectors.length
  const seenStamp = new Uint32Array(ruleCount)
  const stampRef = { value: 0 }
  const scratchArms: CompiledRuleArm[] = []
  let cachedSnap: SoaSnapshot | null = null
  let cachedGen = -1
  let cachedResolved: ResolvedSnapBuckets | null = null

  const getResolved = (snap: SoaSnapshot): ResolvedSnapBuckets => {
    if (
      cachedSnap === snap &&
      cachedGen === snap.generation &&
      cachedResolved !== null
    ) {
      return cachedResolved
    }
    cachedSnap = snap
    cachedGen = snap.generation
    cachedResolved = buildResolvedSnapBuckets(buckets, snap)
    return cachedResolved
  }

  const matchElement = (element: Element): number[] => {
    if (!element || element.nodeType !== 1 || ruleCount === 0) {
      return []
    }
    const doc = element.ownerDocument || engine.doc
    const snap = doc ? getOrBuildSoaSnapshot(engine, doc) : undefined
    const denseIdx =
      snap !== undefined ? (getNodeDense(snap, element) ?? -1) : -1
    collectCandidateArmsDom(element, buckets, scratchArms)
    const stamp = nextStamp(seenStamp, stampRef.value)
    stampRef.value = stamp
    const matched: number[] = []
    for (let i = 0, len = scratchArms.length; i < len; i++) {
      const arm = scratchArms[i]!
      if (seenStamp[arm.index] === stamp) {
        continue
      }
      if (evalArmDom(engine, arm, element, snap, denseIdx) === 1) {
        seenStamp[arm.index] = stamp
        matched[matched.length] = arm.index
      }
    }
    for (let i = 1, len = matched.length; i < len; i++) {
      const val = matched[i]!
      let j = i - 1
      while (j >= 0 && matched[j]! > val) {
        matched[j + 1] = matched[j]!
        j--
      }
      matched[j + 1] = val
    }
    return matched
  }

  const cascade = (element: Element): CascadeMatch[] => {
    if (!element || element.nodeType !== 1 || ruleCount === 0) {
      return []
    }
    const doc = element.ownerDocument || engine.doc
    const snap = doc ? getOrBuildSoaSnapshot(engine, doc) : undefined
    const denseIdx =
      snap !== undefined ? (getNodeDense(snap, element) ?? -1) : -1
    collectCandidateArmsDom(element, buckets, scratchArms)
    const bestByIndex = new Map<number, CascadeMatch>()
    for (let i = 0, len = scratchArms.length; i < len; i++) {
      const arm = scratchArms[i]!
      if (evalArmDom(engine, arm, element, snap, denseIdx) === 1) {
        const existing = bestByIndex.get(arm.index)
        if (
          !existing ||
          compareSpecificity(arm.specificity, existing.specificity) > 0
        ) {
          bestByIndex.set(arm.index, {
            index: arm.index,
            selector: arm.selector,
            specificity: arm.specificity,
          })
        }
      }
    }
    const ordered: CascadeMatch[] = []
    bestByIndex.forEach(item => {
      insertSortedCascade(ordered, item)
    })
    return ordered
  }

  const matchAll = (context?: EngineContext | null): SelectorSetResult => {
    const scope: EngineContext = context || engine.doc
    const matches: Element[][] = []
    for (let r = 0; r < ruleCount; r++) {
      matches[r] = []
    }
    if (ruleCount === 0) {
      return {
        matches,
        matchedRuleCount: 0,
        elementsScanned: 0,
        bloomPruned: 0,
      }
    }
    const range = resolveSnapRange(engine, scope)
    let bloomPruned = 0
    let elementsScanned = 0
    if (range) {
      const resolved = getResolved(range.snap)
      elementsScanned = range.end - range.start
      for (let d = range.start; d < range.end; d++) {
        bloomPruned += scanSnapNode(
          engine,
          range.snap,
          d,
          resolved,
          seenStamp,
          stampRef,
          matches,
        )
      }
    } else {
      elementsScanned = matchAllDomFallback(
        engine,
        scope,
        buckets,
        scratchArms,
        seenStamp,
        stampRef,
        matches,
      )
    }

    let matchedRuleCount = 0
    for (let r = 0; r < ruleCount; r++) {
      if (matches[r]!.length > 0) {
        matchedRuleCount++
      }
    }
    return {
      matches,
      matchedRuleCount,
      elementsScanned,
      bloomPruned,
    }
  }

  return {
    size: ruleCount,
    selectors: buckets.selectors,
    matchElement,
    cascade,
    matchAll,
  }
}
