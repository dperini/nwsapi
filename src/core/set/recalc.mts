import { isDomHooksActive } from '../cache/soa/dom-hooks.mts'
import { getDomHookVersion } from '../cache/soa/hook-ring.mts'
import { resolveObserverCtor } from '../cache/soa/root.mts'
import { isShadowRoot, resolveElementRoot } from '../cache/soa/snapshot.mts'
import type { SoaRoot, SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { PreparedSoa } from '../select/soa/select.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import type { CompiledRuleArm, CompiledRuleBuckets } from './compile.mts'
import { evalSnapRuleSubsetFast, toElementArray } from './fast.mts'
import type { SelectorSetRecalcResult, SelectorSetResult } from './index.mts'
import {
  buildRuleInvalidationIndex,
  collectDirtyRulesFromHookRange,
  collectDirtyRulesFromRecords,
  diffElementLists,
} from './invalidation.mts'
import { nextStamp } from './resolve.mts'
import { resolveSnapRange, sortNumberArray } from './snap-resolve.mts'
import type { SnapRange } from './snap-resolve.mts'

interface RecalcScopeState {
  matches: Element[][]
  matchedRuleCount: number
  hookVer: number
  cfgGen: number
  obsVer: number
  observer: MutationObserver | null
  pendingRecords: MutationRecord[]
  pendingOverflow: boolean
}

function emptyRecalcResult(
  matches: Element[][],
  matchedRuleCount: number,
): SelectorSetRecalcResult {
  return {
    matches,
    matchedRuleCount,
    recomputedRuleCount: 0,
    dirtyRules: [],
    addedByRule: new Map<number, Element[]>(),
    removedByRule: new Map<number, Element[]>(),
    changed: false,
    elementsScanned: 0,
    bloomPruned: 0,
  }
}

function appendObserverRecords(
  st: RecalcScopeState,
  records: MutationRecord[],
): void {
  if (records.length === 0) {
    return
  }
  st.obsVer++
  if (st.pendingOverflow) {
    return
  }
  if (st.pendingRecords.length + records.length > 64) {
    st.pendingOverflow = true
    st.pendingRecords.length = 0
    return
  }
  for (let i = 0, len = records.length; i < len; i++) {
    st.pendingRecords[st.pendingRecords.length] = records[i]!
  }
}

function resolveRecalcRoot(
  engine: EngineState,
  scope: EngineContext,
): SoaRoot | null {
  if (scope.nodeType === 9 || isShadowRoot(scope)) {
    return scope as SoaRoot
  }
  if (scope.nodeType === 1) {
    return resolveElementRoot(scope as Element) || (engine.doc as SoaRoot)
  }
  return null
}

function ensureRecalcObserver(
  engine: EngineState,
  scope: EngineContext,
  st: RecalcScopeState,
  hooksActive: boolean,
): void {
  if (hooksActive) {
    if (st.observer !== null) {
      st.observer.disconnect()
      st.observer = null
      st.pendingRecords.length = 0
      st.pendingOverflow = false
    }
    return
  }
  if (st.observer !== null) {
    return
  }
  const root = resolveRecalcRoot(engine, scope)
  const ObserverCtor = root ? resolveObserverCtor(root) : null
  if (!ObserverCtor) {
    return
  }
  try {
    const obs = new ObserverCtor(records => {
      appendObserverRecords(st, records)
    })
    obs.observe(scope, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    })
    st.observer = obs
  } catch {
    st.observer = null
  }
}

function isRecalcClean(
  prev: RecalcScopeState,
  hooksActive: boolean,
  hookVer: number,
): boolean {
  if (hooksActive) {
    return prev.hookVer === hookVer
  }
  if (prev.observer === null) {
    return false
  }
  appendObserverRecords(prev, prev.observer.takeRecords())
  return prev.pendingRecords.length === 0 && !prev.pendingOverflow
}

function diffDirtyRules(
  prev: RecalcScopeState,
  dirtyRules: number[],
  oldSnapshots: Element[][],
): {
  addedByRule: Map<number, Element[]>
  removedByRule: Map<number, Element[]>
} {
  const addedByRule = new Map<number, Element[]>()
  const removedByRule = new Map<number, Element[]>()
  let matchedRuleCount = prev.matchedRuleCount
  for (let i = 0, len = dirtyRules.length; i < len; i++) {
    const r = dirtyRules[i]!
    const oldList = oldSnapshots[i]!
    const newList = prev.matches[r]!
    if (oldList.length === 0 && newList.length > 0) {
      matchedRuleCount++
    } else if (oldList.length > 0 && newList.length === 0) {
      matchedRuleCount--
    }
    const delta = diffElementLists(oldList, newList)
    if (delta !== null) {
      if (delta.added.length > 0) {
        addedByRule.set(r, delta.added)
      }
      if (delta.removed.length > 0) {
        removedByRule.set(r, delta.removed)
      }
    }
  }
  prev.matchedRuleCount = matchedRuleCount
  return { addedByRule, removedByRule }
}

/**
 * Creates the incremental `SelectorSet.recalc()` runner backed by
 * `RuleInvalidationIndex`.
 */
export function createRecalcRunner(
  engine: EngineState,
  buckets: CompiledRuleBuckets,
  armsByRule: CompiledRuleArm[][],
  getOwnPlans: (
    snap: SoaSnapshot,
    scope: EngineContext,
  ) => Array<PreparedSoa | null | undefined>,
  computeMatchAll: (
    scope: EngineContext,
    range: SnapRange | null,
  ) => SelectorSetResult,
): ((context?: EngineContext | null) => SelectorSetRecalcResult) & {
  dispose: () => void
} {
  const ruleCount = buckets.selectors.length
  const { deps } = buckets
  let invalidationIdx: ReturnType<typeof buildRuleInvalidationIndex> | null =
    null
  const getInvalidationIdx = () =>
    invalidationIdx ??
    (invalidationIdx = buildRuleInvalidationIndex(buckets.selectors))
  const recalcStampBuf = new Uint32Array(ruleCount)
  let recalcStampCur = 0
  let recalcStates: WeakMap<EngineContext, RecalcScopeState> | null = null
  const activeObservers = new Set<MutationObserver>()

  function tryIncremental(
    scope: EngineContext,
    prev: RecalcScopeState,
    hooksActive: boolean,
    hookVer: number,
  ): SelectorSetRecalcResult | null {
    ensureRecalcObserver(engine, scope, prev, hooksActive)
    if (isRecalcClean(prev, hooksActive, hookVer)) {
      return emptyRecalcResult(prev.matches.slice(), prev.matchedRuleCount)
    }
    const idx = getInvalidationIdx()
    recalcStampCur = nextStamp(recalcStampBuf, recalcStampCur)
    const dirtyRules: number[] = []
    const canIncremental = hooksActive
      ? collectDirtyRulesFromHookRange(
          idx,
          prev.hookVer,
          hookVer,
          recalcStampBuf,
          recalcStampCur,
          dirtyRules,
        )
      : prev.observer !== null &&
        !prev.pendingOverflow &&
        collectDirtyRulesFromRecords(
          idx,
          prev.pendingRecords,
          recalcStampBuf,
          recalcStampCur,
          dirtyRules,
        )
    if (!hooksActive) {
      prev.pendingRecords.length = 0
      prev.pendingOverflow = false
    }
    if (!canIncremental) {
      return null
    }
    if (dirtyRules.length === 0) {
      prev.hookVer = hookVer
      return emptyRecalcResult(prev.matches.slice(), prev.matchedRuleCount)
    }
    sortNumberArray(dirtyRules)
    const range = resolveSnapRange(engine, scope)
    const oldSnapshots: Element[][] = []
    for (let i = 0, len = dirtyRules.length; i < len; i++) {
      oldSnapshots[i] = prev.matches[dirtyRules[i]!]!
    }
    let bloomPruned = 0
    if (range) {
      bloomPruned = evalSnapRuleSubsetFast(
        engine,
        scope,
        range,
        buckets,
        armsByRule,
        prev.matches,
        getOwnPlans(range.snap, scope),
        dirtyRules,
        false,
      )
    } else {
      for (let i = 0, len = dirtyRules.length; i < len; i++) {
        const r = dirtyRules[i]!
        prev.matches[r] = toElementArray(
          engine.select(buckets.selectors[r]!, scope),
        )
      }
    }
    const { addedByRule, removedByRule } = diffDirtyRules(
      prev,
      dirtyRules,
      oldSnapshots,
    )
    prev.hookVer = hooksActive ? getDomHookVersion() : -1
    return {
      matches: prev.matches.slice(),
      matchedRuleCount: prev.matchedRuleCount,
      recomputedRuleCount: dirtyRules.length,
      dirtyRules,
      addedByRule,
      removedByRule,
      changed: addedByRule.size > 0 || removedByRule.size > 0,
      elementsScanned: range ? range.scanned : 0,
      bloomPruned,
    }
  }

  function runFull(
    scope: EngineContext,
    prev: RecalcScopeState | undefined,
    hooksActive: boolean,
  ): SelectorSetRecalcResult {
    const range = resolveSnapRange(engine, scope)
    const full = computeMatchAll(scope, range)
    const freshGroups = full.matches
    const addedByRule = new Map<number, Element[]>()
    const removedByRule = new Map<number, Element[]>()
    const dirtyRules: number[] = []
    for (let r = 0; r < ruleCount; r++) {
      dirtyRules[r] = r
      const delta = diffElementLists(
        prev ? prev.matches[r]! : [],
        freshGroups[r]!,
      )
      if (delta !== null) {
        if (delta.added.length > 0) {
          addedByRule.set(r, delta.added)
        }
        if (delta.removed.length > 0) {
          removedByRule.set(r, delta.removed)
        }
      }
    }
    const nextState: RecalcScopeState = prev ?? {
      matches: freshGroups,
      matchedRuleCount: full.matchedRuleCount,
      hookVer: -1,
      cfgGen: engine.configGen,
      obsVer: 1,
      observer: null,
      pendingRecords: [],
      pendingOverflow: false,
    }
    nextState.matches = freshGroups
    nextState.matchedRuleCount = full.matchedRuleCount
    nextState.hookVer = hooksActive ? getDomHookVersion() : -1
    nextState.cfgGen = engine.configGen
    nextState.pendingRecords.length = 0
    nextState.pendingOverflow = false
    ensureRecalcObserver(engine, scope, nextState, hooksActive)
    if (nextState.observer !== null) {
      activeObservers.add(nextState.observer)
    }
    if (prev === undefined) {
      recalcStates!.set(scope, nextState)
    }
    return {
      matches: freshGroups.slice(),
      matchedRuleCount: full.matchedRuleCount,
      recomputedRuleCount: ruleCount,
      dirtyRules,
      addedByRule,
      removedByRule,
      changed:
        prev === undefined
          ? full.matchedRuleCount > 0
          : addedByRule.size > 0 || removedByRule.size > 0,
      elementsScanned: full.elementsScanned,
      bloomPruned: full.bloomPruned,
    }
  }

  const runner = function recalc(
    context?: EngineContext | null,
  ): SelectorSetRecalcResult {
    const scope: EngineContext = context || engine.doc
    if (ruleCount === 0) {
      return emptyRecalcResult([], 0)
    }
    if (recalcStates === null) {
      recalcStates = new WeakMap<EngineContext, RecalcScopeState>()
    }
    const root = resolveRecalcRoot(engine, scope)
    const hooksActive = Boolean(
      engine.Config['DOM_HOOKS'] && isDomHooksActive(root),
    )
    const hookVer = hooksActive ? getDomHookVersion() : -1
    const prev = recalcStates.get(scope)
    if (
      prev !== undefined &&
      prev.cfgGen === engine.configGen &&
      !deps.usesDynamicPseudo &&
      !engine.hasExtensions
    ) {
      const inc = tryIncremental(scope, prev, hooksActive, hookVer)
      if (inc !== null) {
        return inc
      }
    }
    return runFull(scope, prev, hooksActive)
  } as ((context?: EngineContext | null) => SelectorSetRecalcResult) & {
    dispose: () => void
  }
  runner.dispose = () => {
    activeObservers.forEach(obs => {
      obs.disconnect()
    })
    activeObservers.clear()
    recalcStates = null
  }
  return runner
}
