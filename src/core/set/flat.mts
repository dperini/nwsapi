import { getDomHookVersion } from '../cache/soa/hook-ring.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { PreparedSoa } from '../select/soa/select.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import type { CompiledRuleArm, CompiledRuleBuckets } from './compile.mts'
import { evalSnapRulesFlat, lastFlatMatchedRules } from './fast.mts'
import type { SelectorSetFlatResult, SelectorSetResult } from './index.mts'
import { captureGranularSig, matchesGranularSig } from './resolve.mts'
import type { GranularGenSig } from './resolve.mts'
import { resolveSnapRange } from './snap-resolve.mts'

export function emptyFlatResult(ruleCount: number): SelectorSetFlatResult {
  return {
    elements: [],
    offsets: new Uint32Array(ruleCount),
    counts: new Uint32Array(ruleCount),
    matchedRuleCount: 0,
    elementsScanned: 0,
    bloomPruned: 0,
  }
}

export function copyFlatInto(
  src: SelectorSetFlatResult,
  out: SelectorSetFlatResult,
  ruleCount: number,
): SelectorSetFlatResult {
  const srcEls = src.elements
  const dstEls = out.elements
  const total = srcEls.length
  for (let i = 0; i < total; i++) {
    dstEls[i] = srcEls[i]!
  }
  dstEls.length = total
  if (out.offsets.length !== ruleCount) {
    out.offsets = new Uint32Array(ruleCount)
  }
  if (out.counts.length !== ruleCount) {
    out.counts = new Uint32Array(ruleCount)
  }
  out.offsets.set(src.offsets)
  out.counts.set(src.counts)
  out.matchedRuleCount = src.matchedRuleCount
  out.elementsScanned = src.elementsScanned
  out.bloomPruned = src.bloomPruned
  return out
}

export function cloneFlatResult(
  src: SelectorSetFlatResult,
  ruleCount: number,
): SelectorSetFlatResult {
  return copyFlatInto(src, emptyFlatResult(ruleCount), ruleCount)
}

export function buildSelectorSetFlatResult(
  res: SelectorSetResult,
): SelectorSetFlatResult {
  const { matches } = res
  const matchCount = matches.length
  const offsets = new Uint32Array(matchCount)
  const counts = new Uint32Array(matchCount)
  const elements: Element[] = []
  let cursor = 0
  for (let i = 0; i < matchCount; i++) {
    offsets[i] = cursor
    const group = matches[i]!
    const gLen = group.length
    counts[i] = gLen
    for (let j = 0; j < gLen; j++) {
      elements[cursor++] = group[j]!
    }
  }
  return {
    elements,
    offsets,
    counts,
    matchedRuleCount: res.matchedRuleCount,
    elementsScanned: res.elementsScanned,
    bloomPruned: res.bloomPruned,
  }
}

function getActiveHookVer(engine: EngineState, usesDynamic: boolean): number {
  return engine.Config['DOM_HOOKS'] &&
    !engine.Config.LEGACY &&
    !engine.hasExtensions &&
    !usesDynamic
    ? getDomHookVersion()
    : -1
}

export function createFlatEvaluator(
  engine: EngineState,
  buckets: CompiledRuleBuckets,
  armsByRule: CompiledRuleArm[][],
  getOwnPlans: (
    snap: SoaSnapshot,
    scope: EngineContext,
  ) => Array<PreparedSoa | null | undefined>,
  computeFallback: (scope: EngineContext) => SelectorSetResult,
) {
  const { deps } = buckets
  const ruleCount = buckets.selectors.length
  let hookVer = -1
  let hookCfgGen = -1
  let hookScope: EngineContext | null = null
  let hookRes: SelectorSetFlatResult | null = null
  let cachedSnap: SoaSnapshot | null = null
  let cachedScope: EngineContext | null = null
  let cachedCfgGen = -1
  let cachedSig: GranularGenSig | null = null
  let cachedRes: SelectorSetFlatResult | null = null

  const saveHookCache = (
    ver: number,
    scope: EngineContext,
    res: SelectorSetFlatResult,
  ): void => {
    if (ver !== -1) {
      hookVer = ver
      hookCfgGen = engine.configGen
      hookScope = scope
      hookRes = res
    }
  }

  const computeInto = (
    scope: EngineContext,
    range: NonNullable<ReturnType<typeof resolveSnapRange>>,
    intoOut: SelectorSetFlatResult | null,
  ): SelectorSetFlatResult => {
    const elements: Element[] = intoOut !== null ? intoOut.elements : []
    const offsets =
      intoOut !== null && intoOut.offsets.length === ruleCount
        ? intoOut.offsets
        : new Uint32Array(ruleCount)
    const counts =
      intoOut !== null && intoOut.counts.length === ruleCount
        ? intoOut.counts
        : new Uint32Array(ruleCount)
    const bloomPruned = evalSnapRulesFlat(
      engine,
      scope,
      range,
      buckets,
      armsByRule,
      getOwnPlans(range.snap, scope),
      elements,
      offsets,
      counts,
    )
    if (intoOut !== null) {
      intoOut.offsets = offsets
      intoOut.counts = counts
      intoOut.matchedRuleCount = lastFlatMatchedRules
      intoOut.elementsScanned = range.scanned
      intoOut.bloomPruned = bloomPruned
      return intoOut
    }
    return {
      elements,
      offsets,
      counts,
      matchedRuleCount: lastFlatMatchedRules,
      elementsScanned: range.scanned,
      bloomPruned,
    }
  }

  const tryGetCachedFlat = (
    scope: EngineContext,
    ver: number,
    range: ReturnType<typeof resolveSnapRange>,
  ): SelectorSetFlatResult | null => {
    if (
      !range ||
      engine.hasExtensions ||
      cachedRes === null ||
      cachedSnap !== range.snap ||
      cachedScope !== scope ||
      cachedCfgGen !== engine.configGen ||
      cachedSig === null ||
      !matchesGranularSig(range.snap, deps, cachedSig)
    ) {
      return null
    }
    saveHookCache(ver, scope, cachedRes)
    return cachedRes
  }

  const deliver = (
    res: SelectorSetFlatResult,
    intoOut: SelectorSetFlatResult | null,
  ): SelectorSetFlatResult =>
    intoOut !== null ? copyFlatInto(res, intoOut, ruleCount) : res

  const hitHookCache = (
    ver: number,
    scope: EngineContext,
  ): SelectorSetFlatResult | null =>
    ver !== -1 &&
    ver === hookVer &&
    engine.configGen === hookCfgGen &&
    scope === hookScope
      ? hookRes
      : null

  return (
    context: EngineContext | null | undefined,
    intoOut: SelectorSetFlatResult | null,
  ): SelectorSetFlatResult => {
    const scope: EngineContext = context || engine.doc
    if (ruleCount === 0) {
      return deliver(emptyFlatResult(0), intoOut)
    }
    const ver = getActiveHookVer(engine, deps.usesDynamicPseudo)
    const fastHit = hitHookCache(ver, scope)
    if (fastHit !== null) {
      return deliver(fastHit, intoOut)
    }
    const range = resolveSnapRange(engine, scope)
    const cached = tryGetCachedFlat(scope, ver, range)
    if (cached !== null) {
      return deliver(cached, intoOut)
    }
    if (!range) {
      return deliver(
        buildSelectorSetFlatResult(computeFallback(scope)),
        intoOut,
      )
    }
    const res = computeInto(scope, range, intoOut)
    if (!deps.usesDynamicPseudo && !engine.hasExtensions) {
      const toCache = intoOut === null ? res : cloneFlatResult(res, ruleCount)
      cachedSnap = range.snap
      cachedScope = scope
      cachedCfgGen = engine.configGen
      cachedSig = captureGranularSig(range.snap, deps)
      cachedRes = toCache
      saveHookCache(ver, scope, toCache)
    }
    return res
  }
}
