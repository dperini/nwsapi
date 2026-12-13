import {
  ancestorBloomMayMatch,
  ensureAncestorBlooms,
} from '../cache/soa/bloom.mts'
import { readClassString } from '../cache/soa/buckets.mts'
import { compactEulerToDense } from '../cache/soa/euler/euler.mts'
import {
  asciiLower,
  getNodeDense,
  getOrBuildSoaSnapshot,
  isShadowRoot,
  resolveElementRoot,
} from '../cache/soa/snapshot.mts'
import type { SoaRoot, SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { buildRuleBuckets } from './compile.mts'
import type { CompiledRuleArm, CompiledRuleBuckets } from './compile.mts'
import {
  cloneMatchGroups,
  countNonEmpty,
  emptyMatchGroups,
  evalSnapRulesFast,
  forEachClassToken,
  groupArmsByRule,
  insertSortedCascade,
} from './fast.mts'
import {
  buildResolvedSnapBuckets,
  captureGranularSig,
  collectResolvedCandidateArms,
  evalResolvedArm,
  matchesGranularSig,
  nextStamp,
} from './resolve.mts'
import type {
  GranularGenSig,
  ResolvedSimpleArm,
  ResolvedSnapBuckets,
} from './resolve.mts'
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
  matchAllReadonly: (context?: EngineContext | null) => SelectorSetResult
}

function formatSetResult(
  res: SelectorSetResult,
  readonlyView: boolean,
): SelectorSetResult {
  if (readonlyView) {
    return res
  }
  return {
    matches: cloneMatchGroups(res.matches),
    matchedRuleCount: res.matchedRuleCount,
    elementsScanned: res.elementsScanned,
    bloomPruned: res.bloomPruned,
  }
}

function emptySetResult(): SelectorSetResult {
  return {
    matches: [],
    matchedRuleCount: 0,
    elementsScanned: 0,
    bloomPruned: 0,
  }
}

function appendRuleArms(
  out: CompiledRuleArm[],
  list: CompiledRuleArm[] | undefined,
): void {
  if (!list) {
    return
  }
  for (let i = 0, len = list.length; i < len; i++) {
    out[out.length] = list[i]!
  }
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
      appendRuleArms(out, buckets.byId.get(id))
    }
  }
  if (buckets.byClass.size > 0) {
    const rawClass = readClassString(el)
    if (rawClass) {
      forEachClassToken(rawClass, tok => {
        appendRuleArms(out, buckets.byClass.get(tok))
      })
    }
  }
  if (buckets.byTag.size > 0) {
    appendRuleArms(out, buckets.byTag.get(asciiLower(el.localName)))
  }
  appendRuleArms(out, buckets.universal)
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
    (arm.ancestorBloomLo !== 0 || arm.ancestorBloomHi !== 0)
  ) {
    ensureAncestorBlooms(snap)
    if (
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
  }
  return engine.matchPublic(arm.branch, el) ? 1 : 0
}

function resolveSnapRange(
  engine: EngineState,
  scope: EngineContext,
): { snap: SoaSnapshot; start: number; end: number; scanned: number } | null {
  const isRoot = scope.nodeType === 9 || isShadowRoot(scope)
  const root: SoaRoot | null = isRoot
    ? (scope as SoaRoot)
    : scope.nodeType === 1
      ? resolveElementRoot(scope as Element) || engine.doc
      : null
  const snap = root ? getOrBuildSoaSnapshot(engine, root) : undefined
  if (!snap) {
    return null
  }
  if (isRoot) {
    return { snap, start: 0, end: snap.nodes.length, scanned: snap.liveCount }
  }
  if (!snap.isDenseOrdered) {
    compactEulerToDense(snap)
  }
  const scopeDense = getNodeDense(snap, scope as Element)
  if (scopeDense === undefined) {
    return null
  }
  const start = scopeDense + 1
  const end = snap.subtreeEnd[scopeDense]!
  return {
    snap,
    start,
    end,
    scanned: end - start,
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
 * with pure-SoA integer dispatch, granular generation invalidation, and
 * ancestor Bloom prefiltering.
 */
export function compileSelectorSet(
  engine: EngineState,
  selectors: readonly string[],
): SelectorSet {
  const buckets = buildRuleBuckets(selectors)
  const { deps } = buckets
  const ruleCount = buckets.selectors.length
  const armsByRule = groupArmsByRule(buckets.arms, ruleCount)
  const seenStamp = new Uint32Array(ruleCount)
  const stampRef = { value: 0 }
  const scratchArms: CompiledRuleArm[] = []
  const scratchResolved: ResolvedSimpleArm[] = []

  // Cached resolved integer buckets for zero-DOM-read matchElement / cascade
  let resolvedSnap: SoaSnapshot | null = null
  let resolvedNodesRef: Element[] | null = null
  let resolvedTagCount = -1
  let resolvedIdCount = -1
  let resolvedClassCount = -1
  let resolvedFormFlags: Uint8Array | null = null
  let resolvedAttrIndex: SoaSnapshot['attrIndex'] = null
  let resolvedAttrSize = -1
  let resolvedOverflowRef: SoaSnapshot['overflowMembership'] = null
  let resolvedBuckets: ResolvedSnapBuckets | null = null

  // Reusable stamp-indexed scratch for zero-Map cascade()
  const cascadeStamp = new Uint32Array(ruleCount)
  const cascadeBestArm: Array<CompiledRuleArm | null> =
    Array.from<CompiledRuleArm | null>({ length: ruleCount }).fill(null)
  const cascadeHitIdxs: number[] = []
  let cascadeStampCur = 0

  // Cached matchAll result with granular generation signature
  let cachedResSnap: SoaSnapshot | null = null
  let cachedResScope: EngineContext | null = null
  let cachedResSig: GranularGenSig | null = null
  let cachedRes: SelectorSetResult | null = null

  const getResolvedBuckets = (snap: SoaSnapshot): ResolvedSnapBuckets => {
    const attrSize = snap.attrIndex ? snap.attrIndex.size : -1
    if (
      resolvedBuckets !== null &&
      resolvedSnap === snap &&
      resolvedNodesRef === snap.nodes &&
      resolvedTagCount === snap.tagIds.size &&
      resolvedIdCount === snap.idIds.size &&
      resolvedClassCount === snap.classIds.size &&
      resolvedFormFlags === snap.formFlags &&
      resolvedAttrIndex === snap.attrIndex &&
      resolvedAttrSize === attrSize &&
      resolvedOverflowRef === snap.overflowMembership
    ) {
      if (deps.usesAncestorBloom) {
        ensureAncestorBlooms(snap)
      }
      return resolvedBuckets
    }
    resolvedBuckets = buildResolvedSnapBuckets(engine, buckets, snap)
    resolvedSnap = snap
    resolvedNodesRef = snap.nodes
    resolvedTagCount = snap.tagIds.size
    resolvedIdCount = snap.idIds.size
    resolvedClassCount = snap.classIds.size
    resolvedFormFlags = snap.formFlags
    resolvedAttrIndex = snap.attrIndex
    resolvedAttrSize = snap.attrIndex ? snap.attrIndex.size : -1
    resolvedOverflowRef = snap.overflowMembership
    return resolvedBuckets
  }

  const recordCascadeScratch = (stamp: number, arm: CompiledRuleArm): void => {
    const idx = arm.index
    if (cascadeStamp[idx] !== stamp) {
      cascadeStamp[idx] = stamp
      cascadeBestArm[idx] = arm
      cascadeHitIdxs[cascadeHitIdxs.length] = idx
      return
    }
    const existing = cascadeBestArm[idx]!
    if (compareSpecificity(arm.specificity, existing.specificity) > 0) {
      cascadeBestArm[idx] = arm
    }
  }

  const collectMatchesForElement = (
    element: Element,
    snap: SoaSnapshot | undefined,
    denseIdx: number,
    stamp: number,
    matched: number[],
  ): void => {
    if (snap !== undefined && denseIdx >= 0) {
      const resolved = getResolvedBuckets(snap)
      collectResolvedCandidateArms(resolved, snap, denseIdx, scratchResolved)
      for (let i = 0, len = scratchResolved.length; i < len; i++) {
        const r = scratchResolved[i]!
        if (
          seenStamp[r.arm.index] !== stamp &&
          evalResolvedArm(engine, r, snap, denseIdx) === 1
        ) {
          seenStamp[r.arm.index] = stamp
          matched[matched.length] = r.arm.index
        }
      }
      return
    }
    collectCandidateArmsDom(element, buckets, scratchArms)
    for (let i = 0, len = scratchArms.length; i < len; i++) {
      const arm = scratchArms[i]!
      if (
        seenStamp[arm.index] !== stamp &&
        evalArmDom(engine, arm, element, snap, denseIdx) === 1
      ) {
        seenStamp[arm.index] = stamp
        matched[matched.length] = arm.index
      }
    }
  }

  const matchElement = (element: Element): number[] => {
    if (!element || element.nodeType !== 1 || ruleCount === 0) {
      return []
    }
    const root = resolveElementRoot(element) || engine.doc
    const snap = root ? getOrBuildSoaSnapshot(engine, root) : undefined
    const denseIdx =
      snap !== undefined ? (getNodeDense(snap, element) ?? -1) : -1
    const stamp = nextStamp(seenStamp, stampRef.value)
    stampRef.value = stamp
    const matched: number[] = []
    collectMatchesForElement(element, snap, denseIdx, stamp, matched)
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
    const root = resolveElementRoot(element) || engine.doc
    const snap = root ? getOrBuildSoaSnapshot(engine, root) : undefined
    const denseIdx =
      snap !== undefined ? (getNodeDense(snap, element) ?? -1) : -1
    cascadeStampCur = nextStamp(cascadeStamp, cascadeStampCur)
    const stamp = cascadeStampCur
    cascadeHitIdxs.length = 0
    if (snap !== undefined && denseIdx >= 0) {
      const resolved = getResolvedBuckets(snap)
      collectResolvedCandidateArms(resolved, snap, denseIdx, scratchResolved)
      for (let i = 0, len = scratchResolved.length; i < len; i++) {
        const r = scratchResolved[i]!
        if (evalResolvedArm(engine, r, snap, denseIdx) === 1) {
          recordCascadeScratch(stamp, r.arm)
        }
      }
    } else {
      collectCandidateArmsDom(element, buckets, scratchArms)
      for (let i = 0, len = scratchArms.length; i < len; i++) {
        const arm = scratchArms[i]!
        if (evalArmDom(engine, arm, element, snap, denseIdx) === 1) {
          recordCascadeScratch(stamp, arm)
        }
      }
    }
    const ordered: CascadeMatch[] = []
    for (let i = 0, len = cascadeHitIdxs.length; i < len; i++) {
      const arm = cascadeBestArm[cascadeHitIdxs[i]!]!
      insertSortedCascade(ordered, {
        index: arm.index,
        selector: arm.selector,
        specificity: arm.specificity,
      })
    }
    return ordered
  }

  const evalMatchAllInternal = (
    context: EngineContext | null | undefined,
    readonlyView: boolean,
  ): SelectorSetResult => {
    const scope: EngineContext = context || engine.doc
    if (ruleCount === 0) {
      return emptySetResult()
    }
    const range = resolveSnapRange(engine, scope)
    if (
      range &&
      cachedRes !== null &&
      cachedResSnap === range.snap &&
      cachedResScope === scope &&
      cachedResSig !== null &&
      matchesGranularSig(range.snap, deps, cachedResSig)
    ) {
      return formatSetResult(cachedRes, readonlyView)
    }
    const matches = emptyMatchGroups(ruleCount)
    const bloomPruned = range
      ? evalSnapRulesFast(
          engine,
          scope,
          range,
          buckets,
          armsByRule,
          matches,
          true,
        )
      : 0
    const elementsScanned = range
      ? range.scanned
      : matchAllDomFallback(
          engine,
          scope,
          buckets,
          scratchArms,
          seenStamp,
          stampRef,
          matches,
        )
    const res: SelectorSetResult = {
      matches,
      matchedRuleCount: countNonEmpty(matches),
      elementsScanned,
      bloomPruned,
    }
    if (range && !deps.usesDynamicPseudo) {
      cachedResSnap = range.snap
      cachedResScope = scope
      cachedResSig = captureGranularSig(range.snap, deps)
      cachedRes = res
    }
    return formatSetResult(res, readonlyView)
  }

  const matchAll = (context?: EngineContext | null): SelectorSetResult =>
    evalMatchAllInternal(context, false)

  const matchAllReadonly = (
    context?: EngineContext | null,
  ): SelectorSetResult => evalMatchAllInternal(context, true)

  return {
    size: ruleCount,
    selectors: buckets.selectors,
    matchElement,
    cascade,
    matchAll,
    matchAllReadonly,
  }
}
