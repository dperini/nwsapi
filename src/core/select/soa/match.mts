import { matchesResolvedAttrPredicate } from '../../cache/soa/attr.mts'
import { ancestorBloomMayMatch } from '../../cache/soa/bloom.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineState } from '../../state/types.mts'
import type { Arm, PosSpec, ResolvedAttrPred, ResolvedStep } from './plan.mts'

export {
  isAttrOnlyStep,
  isExactBucketStep,
  isFastChainStep,
  isSimpleStep,
  pickSmallestBucket,
} from './bucket.mts'

export interface SoaExecCtx {
  engine: EngineState
  snap: SoaSnapshot
  formFlags: Uint8Array | null
}

/**
 * Evaluates a `:nth-child` / `:nth-last-child` / `:only-child` positional spec.
 */
export function matchesPos(
  snap: SoaSnapshot,
  idx: number,
  pos: PosSpec,
): boolean {
  const [mode, a, b] = pos
  if (mode === 2) {
    return snap.childCount[idx] === 1
  }
  const n = mode
    ? snap.childCount[idx]! - snap.childIndex[idx]! + 1
    : snap.childIndex[idx]!
  if (a === 0) {
    return n === b
  }
  if (a > 0) {
    return (
      n >= b &&
      ((a & (a - 1)) === 0 ? ((n - b) & (a - 1)) === 0 : (n - b) % a === 0)
    )
  }
  return n <= b && (b - n) % -a === 0
}

function matchesExtraTables(
  idx: number,
  tables: Uint8Array[],
  expected: 0 | 1,
): boolean {
  for (let i = 0, len = tables.length; i < len; i++) {
    if (tables[i]![idx] !== expected) {
      return false
    }
  }
  return true
}

function matchesAttrPreds(
  snap: SoaSnapshot,
  idx: number,
  preds: ResolvedAttrPred[],
): boolean {
  for (let i = 0, len = preds.length; i < len; i++) {
    const p = preds[i]!
    if (
      !matchesResolvedAttrPredicate(
        snap,
        idx,
        p.attrIdx,
        p.valuesByDense,
        p.op,
        p.value,
        p.valueLower,
        p.htmlCI,
      )
    ) {
      return false
    }
  }
  return true
}

function matchesNegAttrs(
  idx: number,
  idxs: ResolvedStep['negAttrIdxs'],
): boolean {
  for (let i = 0, len = idxs!.length; i < len; i++) {
    if (idxs![i]!.presence[idx] !== 0) {
      return false
    }
  }
  return true
}

function matchesFastFields(
  ctx: SoaExecCtx,
  idx: number,
  s: ResolvedStep,
): boolean {
  const { snap, formFlags } = ctx
  if (s.tagId !== 0 && snap.tagId[idx] !== s.tagId) {
    return false
  }
  if (s.idId !== 0 && snap.idId[idx] !== s.idId) {
    return false
  }
  if (s.posMask !== 0 && (snap.classBits[idx]! & s.posMask) !== s.posMask) {
    return false
  }
  if (s.negMask !== 0 && (snap.classBits[idx]! & s.negMask) !== 0) {
    return false
  }
  if (
    s.posMaskHi !== 0 &&
    (snap.classBitsHi[idx]! & s.posMaskHi) !== s.posMaskHi
  ) {
    return false
  }
  if (s.negMaskHi !== 0 && (snap.classBitsHi[idx]! & s.negMaskHi) !== 0) {
    return false
  }
  return s.formMask === 0 || (formFlags![idx]! & s.formMask) === s.formMask
}

function matchesSlowFields(
  ctx: SoaExecCtx,
  idx: number,
  s: ResolvedStep,
): boolean {
  const { snap } = ctx
  if (s.pos !== null && !matchesPos(snap, idx, s.pos)) {
    return false
  }
  if (
    s.extraPosTables !== null &&
    !matchesExtraTables(idx, s.extraPosTables, 1)
  ) {
    return false
  }
  if (
    s.extraNegTables !== null &&
    !matchesExtraTables(idx, s.extraNegTables, 0)
  ) {
    return false
  }
  if (s.attrPreds !== null && !matchesAttrPreds(snap, idx, s.attrPreds)) {
    return false
  }
  return s.negAttrIdxs === null || matchesNegAttrs(idx, s.negAttrIdxs)
}

/**
 * Evaluates fast and slow scalar predicates of `s` (excluding `hasChild`).
 */
export function matchesStepBase(
  ctx: SoaExecCtx,
  idx: number,
  s: ResolvedStep,
): boolean {
  return matchesFastFields(ctx, idx, s) && matchesSlowFields(ctx, idx, s)
}

function matchesHasChild(
  ctx: SoaExecCtx,
  idx: number,
  hasChild: ResolvedStep[],
): boolean {
  const { firstChildIdx, nextSiblingIdx } = ctx.snap
  const first = firstChildIdx[idx]!
  if (first < 0) {
    return false
  }
  for (let i = 0, len = hasChild.length; i < len; i++) {
    const childStep = hasChild[i]!
    let matched = false
    for (let c = first; c >= 0; c = nextSiblingIdx[c]!) {
      if (matchesStepBase(ctx, c, childStep)) {
        matched = true
        break
      }
    }
    if (!matched) {
      return false
    }
  }
  return true
}

function matchesStep(ctx: SoaExecCtx, idx: number, s: ResolvedStep): boolean {
  return (
    matchesStepBase(ctx, idx, s) &&
    (s.hasChild === null || matchesHasChild(ctx, idx, s.hasChild))
  )
}

function matchStep(
  ctx: SoaExecCtx,
  cur: number,
  steps: ResolvedStep[],
  combs: number[],
  idx: number,
): boolean {
  const step = steps[idx]!
  const comb = combs[idx]!
  const links =
    comb === 0 || comb === 1 ? ctx.snap.parentIdx : ctx.snap.prevSiblingIdx
  if (comb === 1 || comb === 2) {
    const next = links[cur]!
    return (
      next >= 0 &&
      matchesStep(ctx, next, step) &&
      (idx === 0 || matchStep(ctx, next, steps, combs, idx - 1))
    )
  }
  for (let next = links[cur]!; next >= 0; next = links[next]!) {
    if (
      matchesStep(ctx, next, step) &&
      (idx === 0 || matchStep(ctx, next, steps, combs, idx - 1))
    ) {
      return true
    }
  }
  return false
}

/**
 * Evaluates a full combinator arm against dense node `idx`, pruning dead
 * descendant chains in O(1) via `snap.ancestorBloomLo/Hi`.
 */
export function matchesArm(
  ctx: SoaExecCtx,
  idx: number,
  arm: Arm<ResolvedStep>,
): boolean {
  const { steps, combs } = arm
  const last = steps.length - 1
  if (!matchesStep(ctx, idx, steps[last]!)) {
    return false
  }
  if (last === 0) {
    return true
  }
  const bLo = arm.ancestorBloomLo ?? 0
  const bHi = arm.ancestorBloomHi ?? 0
  if (
    (bLo !== 0 || bHi !== 0) &&
    ctx.snap.ancestorBloomReady &&
    !ancestorBloomMayMatch(
      ctx.snap.ancestorBloomLo,
      ctx.snap.ancestorBloomHi,
      idx,
      bLo,
      bHi,
    )
  ) {
    return false
  }
  return matchStep(ctx, idx, steps, combs, last - 1)
}

function sortNumericAsc(arr: number[]): void {
  if (arr.length > 32) {
    arr.sort((a, b) => a - b)
    return
  }
  for (let i = 1, len = arr.length; i < len; i++) {
    const v = arr[i]!
    let j = i - 1
    while (j >= 0 && arr[j]! > v) {
      arr[j + 1] = arr[j]!
      j--
    }
    arr[j + 1] = v
  }
}

function collectUniqueParentElements(
  nodes: Element[],
  matched: number[],
  needsSort: boolean,
  firstOnly: boolean,
): Element[] | Element | null {
  const len = matched.length
  if (len === 0) {
    return firstOnly ? null : []
  }
  if (firstOnly) {
    let best = matched[0]!
    for (let i = 1; needsSort && i < len; i++) {
      if (matched[i]! < best) {
        best = matched[i]!
      }
    }
    return nodes[best]!
  }
  if (!needsSort) {
    const out: Element[] = []
    out.length = len
    for (let i = 0; i < len; i++) {
      out[i] = nodes[matched[i]!]!
    }
    return out
  }
  sortNumericAsc(matched)
  const out: Element[] = []
  for (let i = 0, prev = -1; i < len; i++) {
    const p = matched[i]!
    if (p !== prev) {
      out[out.length] = nodes[p]!
      prev = p
    }
  }
  return out
}

/**
 * Evaluates a single `:has(> childStep)` step by scanning `childBucket[lo..hi)`
 * and deduplicating matching parent indices in document order.
 */
export function scanHasChildBucket(
  ctx: SoaExecCtx,
  step: ResolvedStep,
  childBucket: Int32Array,
  start: number,
  lo: number,
  hi: number,
  firstOnly: boolean,
): Element[] | Element | null {
  const childStep = step.hasChild![0]!
  const { nodes, parentIdx } = ctx.snap
  const matched: number[] = []
  let lastP = -1
  let needsSort = false
  for (let i = lo; i < hi; i++) {
    const c = childBucket[i]!
    const p = parentIdx[c]!
    if (p < start || p === lastP) {
      continue
    }
    if (matchesStepBase(ctx, c, childStep) && matchesStepBase(ctx, p, step)) {
      if (p < lastP) {
        needsSort = true
      }
      matched[matched.length] = p
      lastP = p
    }
  }
  return collectUniqueParentElements(nodes, matched, needsSort, firstOnly)
}
