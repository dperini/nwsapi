import { ensureAncestorBlooms } from '../cache/soa/bloom.mts'
import { getDomHookVersion } from '../cache/soa/hook-ring.mts'
import {
  getLastResolvedSnap,
  resolveSnapAndDense,
  resolveSnapRange,
  sortNumberArray,
} from './snap-resolve.mts'
import { isShadowRoot } from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { PreparedSoa } from '../select/soa/select.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { buildRuleBuckets } from './compile.mts'
import {
  collectCandidateArmsDom,
  evalArmDom,
  matchAllDomFallback,
} from './dom-fallback.mts'
import { createFlatEvaluator } from './flat.mts'
import type { CompiledRuleArm } from './compile.mts'
import {
  cloneMatchGroups,
  countNonEmpty,
  emptyMatchGroups,
  evalSnapRulesFast,
  groupArmsByRule,
  insertSortedCascade,
} from './fast.mts'
import { createRecalcRunner } from './recalc.mts'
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

export interface SelectorSetFlatResult {
  elements: Element[]
  offsets: Uint32Array
  counts: Uint32Array
  matchedRuleCount: number
  elementsScanned: number
  bloomPruned: number
}

export interface SelectorSetRecalcResult {
  matches: Element[][]
  matchedRuleCount: number
  recomputedRuleCount: number
  dirtyRules: number[]
  addedByRule: Map<number, Element[]>
  removedByRule: Map<number, Element[]>
  changed: boolean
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
  matchAllFlat: (context?: EngineContext | null) => SelectorSetFlatResult
  matchAllFlatInto: (
    out: SelectorSetFlatResult,
    context?: EngineContext | null,
  ) => SelectorSetFlatResult
  recalc: (context?: EngineContext | null) => SelectorSetRecalcResult
  dispose: () => void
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

  // Own per-rule PreparedSoa[] plan array (decoupled from 256-plan cap & full wipes)
  let ownPlansSnap: SoaSnapshot | null = null
  let ownPlansIndexRef: unknown = null
  let ownPlansCap = -1
  let ownPlansDense = true
  let ownPlansIsDoc = false
  let ownPlansCfgGen = -1
  const ownPlans: Array<PreparedSoa | null | undefined> = []
  for (let i = 0; i < ruleCount; i++) {
    ownPlans[i] = undefined
  }

  const getOwnPlans = (
    snap: SoaSnapshot,
    scope: EngineContext,
  ): Array<PreparedSoa | null | undefined> => {
    const isDoc =
      scope === engine.doc || scope.nodeType === 9 || isShadowRoot(scope)
    if (
      ownPlansSnap !== snap ||
      ownPlansIsDoc !== isDoc ||
      ownPlansCfgGen !== engine.configGen ||
      ownPlansCap !== snap.capacity ||
      ownPlansDense !== snap.isDenseOrdered ||
      (ownPlansIndexRef !== null && ownPlansIndexRef !== snap._planIndex)
    ) {
      ownPlansSnap = snap
      ownPlansIndexRef = snap._planIndex
      ownPlansCap = snap.capacity
      ownPlansDense = snap.isDenseOrdered
      ownPlansIsDoc = isDoc
      ownPlansCfgGen = engine.configGen
      for (let i = 0; i < ruleCount; i++) {
        ownPlans[i] = undefined
      }
    } else if (ownPlansIndexRef === null && snap._planIndex !== null) {
      ownPlansIndexRef = snap._planIndex
    }
    return ownPlans
  }

  // Cached matchAll result with granular generation signature
  let cachedResSnap: SoaSnapshot | null = null
  let cachedResScope: EngineContext | null = null
  let cachedResCfgGen = -1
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
    const denseIdx = resolveSnapAndDense(engine, element)
    const snap = getLastResolvedSnap()
    const stamp = nextStamp(seenStamp, stampRef.value)
    stampRef.value = stamp
    const matched: number[] = []
    collectMatchesForElement(element, snap, denseIdx, stamp, matched)
    sortNumberArray(matched)
    return matched
  }

  const cascade = (element: Element): CascadeMatch[] => {
    if (!element || element.nodeType !== 1 || ruleCount === 0) {
      return []
    }
    const denseIdx = resolveSnapAndDense(engine, element)
    const snap = getLastResolvedSnap()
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

  let cachedHookVer = -1
  let cachedHookCfgGen = -1
  let cachedHookScope: EngineContext | null = null
  let cachedHookRes: SelectorSetResult | null = null

  const computeMatchAll = (
    scope: EngineContext,
    range: ReturnType<typeof resolveSnapRange>,
  ): SelectorSetResult => {
    const matches = emptyMatchGroups(ruleCount)
    const bloomPruned = range
      ? evalSnapRulesFast(
          engine,
          scope,
          range,
          buckets,
          armsByRule,
          matches,
          getOwnPlans(range.snap, scope),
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
    return {
      matches,
      matchedRuleCount: countNonEmpty(matches),
      elementsScanned,
      bloomPruned,
    }
  }

  const tryGetCachedMatchAll = (
    scope: EngineContext,
    readonlyView: boolean,
    hookVer: number,
    range: ReturnType<typeof resolveSnapRange>,
  ): SelectorSetResult | null => {
    if (
      !range ||
      engine.hasExtensions ||
      cachedRes === null ||
      cachedResSnap !== range.snap ||
      cachedResScope !== scope ||
      cachedResCfgGen !== engine.configGen ||
      cachedResSig === null ||
      !matchesGranularSig(range.snap, deps, cachedResSig)
    ) {
      return null
    }
    const out = formatSetResult(cachedRes, readonlyView)
    if (hookVer !== -1 && readonlyView) {
      cachedHookVer = hookVer
      cachedHookCfgGen = engine.configGen
      cachedHookScope = scope
      cachedHookRes = out
    }
    return out
  }

  const isHookCacheable = (readonlyView: boolean): number =>
    readonlyView &&
    engine.Config['DOM_HOOKS'] &&
    !engine.Config.LEGACY &&
    !engine.hasExtensions &&
    !deps.usesDynamicPseudo
      ? getDomHookVersion()
      : -1

  const evalMatchAllInternal = (
    context: EngineContext | null | undefined,
    readonlyView: boolean,
  ): SelectorSetResult => {
    const scope: EngineContext = context || engine.doc
    if (ruleCount === 0) {
      return emptySetResult()
    }
    const hookVer = isHookCacheable(readonlyView)
    if (
      hookVer !== -1 &&
      hookVer === cachedHookVer &&
      engine.configGen === cachedHookCfgGen &&
      scope === cachedHookScope &&
      cachedHookRes !== null
    ) {
      return cachedHookRes
    }
    const range = resolveSnapRange(engine, scope)
    const cached = tryGetCachedMatchAll(scope, readonlyView, hookVer, range)
    if (cached !== null) {
      return cached
    }
    const res = computeMatchAll(scope, range)
    if (range && !deps.usesDynamicPseudo && !engine.hasExtensions) {
      cachedResSnap = range.snap
      cachedResScope = scope
      cachedResCfgGen = engine.configGen
      cachedResSig = captureGranularSig(range.snap, deps)
      cachedRes = res
      if (hookVer !== -1) {
        cachedHookVer = hookVer
        cachedHookCfgGen = engine.configGen
        cachedHookScope = scope
        cachedHookRes = res
      }
    }
    return formatSetResult(res, readonlyView)
  }

  const evalFlat = createFlatEvaluator(
    engine,
    buckets,
    armsByRule,
    getOwnPlans,
    scope => computeMatchAll(scope, null),
  )
  const recalc = createRecalcRunner(
    engine,
    buckets,
    armsByRule,
    getOwnPlans,
    computeMatchAll,
  )

  const matchAll = (context?: EngineContext | null): SelectorSetResult =>
    evalMatchAllInternal(context, false)
  const matchAllReadonly = (
    context?: EngineContext | null,
  ): SelectorSetResult => evalMatchAllInternal(context, true)
  const matchAllFlat = (
    context?: EngineContext | null,
  ): SelectorSetFlatResult => evalFlat(context, null)
  const matchAllFlatInto = (
    out: SelectorSetFlatResult,
    context?: EngineContext | null,
  ): SelectorSetFlatResult => evalFlat(context, out)
  return {
    size: ruleCount,
    selectors: buckets.selectors,
    matchElement,
    cascade,
    matchAll,
    matchAllReadonly,
    matchAllFlat,
    matchAllFlatInto,
    recalc,
    dispose: recalc.dispose,
  }
}
