import {
  ancestorBloomMayMatch,
  ensureAncestorBlooms,
} from '../cache/soa/bloom.mts'
import {
  getClassBucket,
  getIdBucket,
  getTagBucket,
} from '../cache/soa/buckets.mts'
import { lowerBoundByEnterKey } from '../cache/soa/euler/euler.mts'
import { isShadowRoot } from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import { lowerBound } from '../select/soa/scan.mts'
import { scanElemSoa } from '../select/soa/elem-cache.mts'
import { runSoaMode, scanDocSoa } from '../select/soa/exec.mts'
import { refreshOrCompileOwnPlan } from '../select/soa/own-plan.mts'
import { isSoaEnabled } from '../select/soa/select.mts'
import type { PreparedSoa } from '../select/soa/select.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import type { CompiledRuleArm, CompiledRuleBuckets } from './compile.mts'
import type { CascadeMatch } from './index.mts'
import type { SnapRange } from './snap-resolve.mts'
import { compareSpecificity } from './specificity.mts'

const EMPTY_BUCKET = new Int32Array(0)

function armKeyBucket(
  snap: SoaSnapshot,
  arm: CompiledRuleArm,
): Int32Array | null {
  if (arm.bucketKind === 'id') {
    const id = snap.idIds.get(arm.bucketKey)
    return id !== undefined
      ? (getIdBucket(snap, id) ?? EMPTY_BUCKET)
      : EMPTY_BUCKET
  }
  if (arm.bucketKind === 'class') {
    const cid = snap.classIds.get(arm.bucketKey)
    return cid !== undefined
      ? (getClassBucket(snap, cid) ?? EMPTY_BUCKET)
      : EMPTY_BUCKET
  }
  if (arm.bucketKind === 'tag') {
    const tid = snap.tagIds.get(arm.bucketKey)
    return tid !== undefined
      ? (getTagBucket(snap, tid) ?? EMPTY_BUCKET)
      : EMPTY_BUCKET
  }
  return null
}

let lastPrefilterPruned = 0

function bucketRangeForArm(
  snap: SoaSnapshot,
  bucket: Int32Array,
  start: number,
  scopeDense: number,
  isEuler: boolean,
): { lo: number; hi: number } {
  if (isEuler) {
    if (scopeDense >= 0 && snap.enterKey !== null && snap.exitKey !== null) {
      return {
        lo: lowerBoundByEnterKey(
          bucket,
          snap.enterKey,
          snap.enterKey[scopeDense]!,
          true,
        ),
        hi: lowerBoundByEnterKey(
          bucket,
          snap.enterKey,
          snap.exitKey[scopeDense]!,
          false,
        ),
      }
    }
    return { lo: 0, hi: bucket.length }
  }
  return { lo: start === 0 ? 0 : lowerBound(bucket, start), hi: bucket.length }
}

function armHasCandidate(
  snap: SoaSnapshot,
  arm: CompiledRuleArm,
  bucket: Int32Array,
  start: number,
  end: number,
  scopeDense: number,
  isEuler: boolean,
  prunedRef: { value: number },
): boolean {
  const checkBloom = arm.ancestorBloomLo !== 0 || arm.ancestorBloomHi !== 0
  const { lo, hi } = bucketRangeForArm(snap, bucket, start, scopeDense, isEuler)
  for (let j = lo; j < hi; j++) {
    const d = bucket[j]!
    if (!isEuler && d >= end) {
      break
    }
    if (
      checkBloom &&
      !ancestorBloomMayMatch(
        snap.ancestorBloomLo,
        snap.ancestorBloomHi,
        d,
        arm.ancestorBloomLo,
        arm.ancestorBloomHi,
      )
    ) {
      prunedRef.value++
      continue
    }
    return true
  }
  return false
}

function prefilterRuleWithBloom(
  snap: SoaSnapshot,
  arms: CompiledRuleArm[],
  start: number,
  end: number,
  scopeDense = -1,
  isEuler = false,
): boolean {
  const prunedRef = { value: 0 }
  let anyPossible = false
  for (let i = 0, len = arms.length; i < len; i++) {
    const arm = arms[i]!
    const bucket = armKeyBucket(snap, arm)
    if (bucket === null) {
      anyPossible = true
      continue
    }
    if (bucket.length === 0) {
      prunedRef.value++
      continue
    }
    if (
      armHasCandidate(
        snap,
        arm,
        bucket,
        start,
        end,
        scopeDense,
        isEuler,
        prunedRef,
      )
    ) {
      anyPossible = true
      break
    }
  }
  lastPrefilterPruned = prunedRef.value
  return anyPossible
}

export function toElementArray(res: ArrayLike<Element>): Element[] {
  if (Array.isArray(res)) {
    return res
  }
  const out: Element[] = []
  for (let i = 0, len = res.length; i < len; i++) {
    out[i] = res[i]!
  }
  return out
}

/**
 * Shallow-clones match groups so callers receive independent arrays.
 */
export function cloneMatchGroups(groups: Element[][]): Element[][] {
  const len = groups.length
  const out: Element[][] = []
  for (let i = 0; i < len; i++) {
    const g = groups[i]!
    out[i] = g.length === 0 ? [] : g.slice()
  }
  return out
}

/**
 * Partitions compiled rule arms by source rule index.
 */
export function groupArmsByRule(
  arms: CompiledRuleArm[],
  ruleCount: number,
): CompiledRuleArm[][] {
  const byRule: CompiledRuleArm[][] = []
  for (let r = 0; r < ruleCount; r++) {
    byRule[r] = []
  }
  for (let i = 0, len = arms.length; i < len; i++) {
    const arm = arms[i]!
    const list = byRule[arm.index]!
    list[list.length] = arm
  }
  return byRule
}

function evalRuleWithOwnPlan(
  engine: EngineState,
  snap: SoaSnapshot,
  sel: string,
  scope: EngineContext,
  isDoc: boolean,
  ownPlans: Array<PreparedSoa | null | undefined>,
  ruleIdx: number,
  readonlyView: boolean,
): Element[] | undefined {
  const prepared =
    refreshOrCompileOwnPlan(
      engine,
      snap,
      sel,
      isDoc,
      scope,
      ownPlans[ruleIdx],
    ) ?? null
  ownPlans[ruleIdx] = prepared
  if (prepared === null) {
    return undefined
  }
  return (
    isDoc
      ? scanDocSoa(engine, snap, prepared, false, readonlyView)
      : scanElemSoa(
          engine,
          snap,
          prepared,
          scope as Element,
          false,
          runSoaMode,
          readonlyView,
        )
  ) as Element[] | undefined
}

/**
 * Evaluates a subset of rule indices in a `SelectorSet` against a validated
 * SoA snapshot range, updating `matches[r]` in place and returning the count of
 * Bloom-pruned branches.
 */
export function evalSnapRuleSubsetFast(
  engine: EngineState,
  scope: EngineContext,
  range: SnapRange,
  buckets: CompiledRuleBuckets,
  armsByRule: CompiledRuleArm[][],
  matches: Element[][],
  ownPlans: Array<PreparedSoa | null | undefined>,
  ruleIndices: readonly number[],
  readonlyView = false,
): number {
  if (buckets.deps.usesAncestorBloom) {
    ensureAncestorBlooms(range.snap)
  }
  let bloomPruned = 0
  const isDoc =
    scope === engine.doc || scope.nodeType === 9 || isShadowRoot(scope)
  const soaOk = isSoaEnabled(engine) && (isDoc || scope.nodeType === 1)
  for (let i = 0, len = ruleIndices.length; i < len; i++) {
    const r = ruleIndices[i]!
    const possible = prefilterRuleWithBloom(
      range.snap,
      armsByRule[r]!,
      range.start,
      range.end,
      range.scopeDense,
      range.isEuler,
    )
    bloomPruned += lastPrefilterPruned
    if (!possible) {
      matches[r] = []
      continue
    }
    const sel = buckets.selectors[r]!
    const soaOut = soaOk
      ? evalRuleWithOwnPlan(
          engine,
          range.snap,
          sel,
          scope,
          isDoc,
          ownPlans,
          r,
          readonlyView,
        )
      : undefined
    matches[r] =
      soaOut !== undefined ? soaOut : toElementArray(engine.select(sel, scope))
  }
  return bloomPruned
}

/**
 * Evaluates all rules in a `SelectorSet` against an already-validated SoA
 * snapshot range, skipping dead keys and ancestor-Bloom-pruned rules in O(1)
 * and using the set's own `PreparedSoa[]` array (ZERO per-rule `takeRecords()`
 * and ZERO `resolvedPlans` Map thrashing).
 */
export function evalSnapRulesFast(
  engine: EngineState,
  scope: EngineContext,
  range: SnapRange,
  buckets: CompiledRuleBuckets,
  armsByRule: CompiledRuleArm[][],
  matches: Element[][],
  ownPlans: Array<PreparedSoa | null | undefined>,
  readonlyView = false,
): number {
  if (buckets.deps.usesAncestorBloom) {
    ensureAncestorBlooms(range.snap)
  }
  let bloomPruned = 0
  const ruleCount = buckets.selectors.length
  const isDoc =
    scope === engine.doc || scope.nodeType === 9 || isShadowRoot(scope)
  const soaOk = isSoaEnabled(engine) && (isDoc || scope.nodeType === 1)
  for (let r = 0; r < ruleCount; r++) {
    const possible = prefilterRuleWithBloom(
      range.snap,
      armsByRule[r]!,
      range.start,
      range.end,
      range.scopeDense,
      range.isEuler,
    )
    bloomPruned += lastPrefilterPruned
    if (!possible) {
      continue
    }
    const sel = buckets.selectors[r]!
    const soaOut = soaOk
      ? evalRuleWithOwnPlan(
          engine,
          range.snap,
          sel,
          scope,
          isDoc,
          ownPlans,
          r,
          readonlyView,
        )
      : undefined
    matches[r] =
      soaOut !== undefined ? soaOut : toElementArray(engine.select(sel, scope))
  }
  return bloomPruned
}

export let lastFlatMatchedRules = 0

/**
 * Evaluates all rules directly into flat CSR buffers (`elements`, `offsets`,
 * `counts`) with ZERO `Element[][]` group allocations.
 */
export function evalSnapRulesFlat(
  engine: EngineState,
  scope: EngineContext,
  range: SnapRange,
  buckets: CompiledRuleBuckets,
  armsByRule: CompiledRuleArm[][],
  ownPlans: Array<PreparedSoa | null | undefined>,
  elements: Element[],
  offsets: Uint32Array,
  counts: Uint32Array,
): number {
  if (buckets.deps.usesAncestorBloom) {
    ensureAncestorBlooms(range.snap)
  }
  let bloomPruned = 0
  let matchedRules = 0
  let cursor = 0
  const ruleCount = buckets.selectors.length
  const isDoc =
    scope === engine.doc || scope.nodeType === 9 || isShadowRoot(scope)
  const soaOk = isSoaEnabled(engine) && (isDoc || scope.nodeType === 1)
  for (let r = 0; r < ruleCount; r++) {
    offsets[r] = cursor
    const possible = prefilterRuleWithBloom(
      range.snap,
      armsByRule[r]!,
      range.start,
      range.end,
      range.scopeDense,
      range.isEuler,
    )
    bloomPruned += lastPrefilterPruned
    if (!possible) {
      counts[r] = 0
      continue
    }
    const sel = buckets.selectors[r]!
    const soaList = soaOk
      ? evalRuleWithOwnPlan(
          engine,
          range.snap,
          sel,
          scope,
          isDoc,
          ownPlans,
          r,
          true,
        )
      : undefined
    if (soaList !== undefined) {
      const len = soaList.length
      counts[r] = len
      if (len > 0) {
        matchedRules++
        for (let i = 0; i < len; i++) {
          elements[cursor++] = soaList[i]!
        }
      }
      continue
    }
    const before = cursor
    engine.select(sel, scope, el => {
      elements[cursor++] = el
    })
    const len = cursor - before
    counts[r] = len
    if (len > 0) {
      matchedRules++
    }
  }
  elements.length = cursor
  lastFlatMatchedRules = matchedRules
  return bloomPruned
}

/**
 * Counts how many rule buckets produced at least one match.
 */
export function countNonEmpty(matches: Element[][]): number {
  let count = 0
  for (let r = 0, len = matches.length; r < len; r++) {
    if (matches[r]!.length > 0) {
      count++
    }
  }
  return count
}

export function emptyMatchGroups(ruleCount: number): Element[][] {
  const matches: Element[][] = []
  for (let r = 0; r < ruleCount; r++) {
    matches[r] = []
  }
  return matches
}

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13
}

export function forEachClassToken(
  raw: string,
  cb: (tok: string) => void,
): void {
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

export function insertSortedCascade(
  list: CascadeMatch[],
  item: CascadeMatch,
): void {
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
