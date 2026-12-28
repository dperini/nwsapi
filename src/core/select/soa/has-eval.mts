import { NATIVE_SOA_MAX_SCRATCH } from '../../unicode/constants.generated.mts'
import type { ResolvedHasRel, ResolvedStep } from './plan/plan.mts'
import { matchesStepBase } from './match.mts'
import type { SoaExecCtx } from './match.mts'

const MAX_RETAINED_SCRATCH = NATIVE_SOA_MAX_SCRATCH
let hasStampBuf = new Uint32Array(256)
let hasStampCur = 0
let eulerWalkStack = new Int32Array(64)

function nextHasStamp(minLen: number): Uint32Array {
  if (minLen > MAX_RETAINED_SCRATCH) {
    hasStampCur = 1
    return new Uint32Array(minLen)
  }
  if (hasStampBuf.length < minLen) {
    hasStampBuf = new Uint32Array(
      Math.min(MAX_RETAINED_SCRATCH, Math.max(minLen, hasStampBuf.length * 2)),
    )
    hasStampCur = 1
    return hasStampBuf
  }
  hasStampCur = (hasStampCur + 1) >>> 0
  if (hasStampCur === 0) {
    hasStampBuf.fill(0)
    hasStampCur = 1
  }
  return hasStampBuf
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

function pickFirstUniqueParent(
  nodes: Element[],
  matched: number[],
  needsSort: boolean,
  enterKey: Float64Array | null,
): Element {
  let best = matched[0]!
  if (!needsSort) {
    return nodes[best]!
  }
  const len = matched.length
  if (enterKey !== null) {
    let bestKey = enterKey[best]!
    for (let i = 1; i < len; i++) {
      const m = matched[i]!
      const mk = enterKey[m]!
      if (mk < bestKey) {
        bestKey = mk
        best = m
      }
    }
  } else {
    for (let i = 1; i < len; i++) {
      if (matched[i]! < best) {
        best = matched[i]!
      }
    }
  }
  return nodes[best]!
}

function collectUniqueParentElements(
  nodes: Element[],
  matched: number[],
  needsSort: boolean,
  firstOnly: boolean,
  enterKey: Float64Array | null,
): Element[] | Element | null {
  const len = matched.length
  if (len === 0) {
    return firstOnly ? null : []
  }
  if (firstOnly) {
    return pickFirstUniqueParent(nodes, matched, needsSort, enterKey)
  }
  if (!needsSort) {
    const out: Element[] = []
    for (let i = 0; i < len; i++) {
      out[i] = nodes[matched[i]!]!
    }
    return out
  }
  if (enterKey !== null) {
    matched.sort((a, b) => enterKey[a]! - enterKey[b]!)
  } else {
    sortNumericAsc(matched)
  }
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

function matchDescendantsForward(
  ctx: SoaExecCtx,
  cur: number,
  steps: ResolvedStep[],
  combs: number[],
  nextStep: number,
): boolean {
  const { snap } = ctx
  if (snap.isDenseOrdered) {
    const end = snap.subtreeEnd[cur]!
    for (let d = cur + 1; d < end; d++) {
      if (matchHasChainForward(ctx, d, steps, combs, nextStep)) {
        return true
      }
    }
    return false
  }
  const { firstChildIdx, nextSiblingIdx } = snap
  let child = firstChildIdx[cur]!
  if (child < 0) {
    return false
  }
  let top = 0
  let stack = eulerWalkStack
  while (true) {
    if (matchHasChainForward(ctx, child, steps, combs, nextStep)) {
      return true
    }
    const nextSib = nextSiblingIdx[child]!
    const fc = firstChildIdx[child]!
    if (fc >= 0) {
      if (nextSib >= 0) {
        if (top >= stack.length) {
          const grown = new Int32Array(stack.length * 2)
          grown.set(stack)
          stack = grown
          if (grown.length <= MAX_RETAINED_SCRATCH) {
            eulerWalkStack = grown
          }
        }
        stack[top++] = nextSib
      }
      child = fc
      continue
    }
    if (nextSib >= 0) {
      child = nextSib
      continue
    }
    if (top === 0) {
      return false
    }
    child = stack[--top]!
  }
}

function matchCombForward(
  ctx: SoaExecCtx,
  cur: number,
  comb: number,
  steps: ResolvedStep[],
  combs: number[],
  nextStep: number,
): boolean {
  const { snap } = ctx
  if (comb === 1) {
    const { firstChildIdx, nextSiblingIdx } = snap
    for (let c = firstChildIdx[cur]!; c >= 0; c = nextSiblingIdx[c]!) {
      if (matchHasChainForward(ctx, c, steps, combs, nextStep)) {
        return true
      }
    }
    return false
  }
  if (comb === 2) {
    const next = snap.nextSiblingIdx[cur]!
    return next >= 0 && matchHasChainForward(ctx, next, steps, combs, nextStep)
  }
  if (comb === 3) {
    const { nextSiblingIdx } = snap
    for (let c = nextSiblingIdx[cur]!; c >= 0; c = nextSiblingIdx[c]!) {
      if (matchHasChainForward(ctx, c, steps, combs, nextStep)) {
        return true
      }
    }
    return false
  }
  return matchDescendantsForward(ctx, cur, steps, combs, nextStep)
}

function matchHasChainForward(
  ctx: SoaExecCtx,
  cur: number,
  steps: ResolvedStep[],
  combs: number[],
  stepIdx: number,
): boolean {
  if (!matchesStepBase(ctx, cur, steps[stepIdx]!)) {
    return false
  }
  if (stepIdx === steps.length - 1) {
    return true
  }
  return matchCombForward(ctx, cur, combs[stepIdx]!, steps, combs, stepIdx + 1)
}

/**
 * Evaluates all `:has(<rel>)` clauses on `step` top-down against node `idx`.
 */
export function matchesHasChild(
  ctx: SoaExecCtx,
  idx: number,
  hasChild: ResolvedHasRel[][],
): boolean {
  for (let i = 0, len = hasChild.length; i < len; i++) {
    const branches = hasChild[i]!
    let matchedClause = false
    for (let b = 0, bLen = branches.length; b < bLen; b++) {
      const rel = branches[b]!
      if (matchCombForward(ctx, idx, rel.leadComb, rel.steps, rel.combs, 0)) {
        matchedClause = true
        break
      }
    }
    if (!matchedClause) {
      return false
    }
  }
  return true
}

function walkDirectInternalBack(
  ctx: SoaExecCtx,
  w: number,
  steps: ResolvedStep[],
  combs: number[],
): number {
  const { parentIdx, prevSiblingIdx } = ctx.snap
  let cur = w
  for (let j = steps.length - 2; j >= 0; j--) {
    cur = combs[j] === 1 ? parentIdx[cur]! : prevSiblingIdx[cur]!
    if (cur < 0 || !matchesStepBase(ctx, cur, steps[j]!)) {
      return -1
    }
  }
  return cur
}

function scanHasDirectBottomUp(
  ctx: SoaExecCtx,
  step: ResolvedStep,
  rel: ResolvedHasRel,
  childBucket: Int32Array,
  start: number,
  end: number,
  lo: number,
  hi: number,
  firstOnly: boolean,
): Element[] | Element | null {
  const { nodes, parentIdx, prevSiblingIdx, enterKey } = ctx.snap
  const lastStep = rel.steps[rel.steps.length - 1]!
  const leadLinks = rel.leadComb === 1 ? parentIdx : prevSiblingIdx
  const matched: number[] = []
  let lastP = -1
  let lastKey = -1
  let needsSort = false
  for (let i = lo; i < hi; i++) {
    const w = childBucket[i]!
    if (!matchesStepBase(ctx, w, lastStep)) {
      continue
    }
    const cur = walkDirectInternalBack(ctx, w, rel.steps, rel.combs)
    if (cur < 0) {
      continue
    }
    const p = leadLinks[cur]!
    if (
      p < 0 ||
      p === lastP ||
      (enterKey === null && (p < start || p >= end))
    ) {
      continue
    }
    if (!matchesStepBase(ctx, p, step)) {
      continue
    }
    if (enterKey !== null) {
      const pk = enterKey[p]!
      if (lastP >= 0 && pk < lastKey) {
        needsSort = true
      }
      lastKey = pk
    } else if (p < lastP) {
      needsSort = true
    }
    matched[matched.length] = p
    lastP = p
  }
  return collectUniqueParentElements(
    nodes,
    matched,
    needsSort,
    firstOnly,
    enterKey,
  )
}

function scanHasWalkBottomUp(
  ctx: SoaExecCtx,
  step: ResolvedStep,
  rel: ResolvedHasRel,
  childBucket: Int32Array,
  start: number,
  end: number,
  lo: number,
  hi: number,
  firstOnly: boolean,
): Element[] | Element | null {
  const { nodes, parentIdx, prevSiblingIdx, enterKey } = ctx.snap
  const lastStep = rel.steps[rel.steps.length - 1]!
  const walkLinks = rel.leadComb === 0 ? parentIdx : prevSiblingIdx
  const stampBuf = nextHasStamp(nodes.length)
  const stamp = hasStampCur
  const matched: number[] = []
  for (let i = lo; i < hi; i++) {
    const w = childBucket[i]!
    if (!matchesStepBase(ctx, w, lastStep)) {
      continue
    }
    const cur = walkDirectInternalBack(ctx, w, rel.steps, rel.combs)
    if (cur < 0) {
      continue
    }
    for (let s = walkLinks[cur]!; s >= 0; s = walkLinks[s]!) {
      if ((enterKey === null && s < start) || stampBuf[s] === stamp) {
        break
      }
      stampBuf[s] = stamp
      if ((enterKey !== null || s < end) && matchesStepBase(ctx, s, step)) {
        matched[matched.length] = s
      }
    }
  }
  return collectUniqueParentElements(nodes, matched, true, firstOnly, enterKey)
}

/**
 * Evaluates a single `:has(<rel>)` step bottom-up from the rightmost witness
 * bucket `childBucket[lo..hi)` when `<rel>` uses direct (`>`/`+`) internal
 * hops. Returns `undefined` when top-down evaluation is required.
 */
export function scanHasChildBucket(
  ctx: SoaExecCtx,
  step: ResolvedStep,
  childBucket: Int32Array,
  start: number,
  end: number,
  lo: number,
  hi: number,
  firstOnly: boolean,
): Element[] | Element | null | undefined {
  const branches = step.hasChild![0]!
  if (branches.length !== 1) {
    return undefined
  }
  const rel = branches[0]!
  const { combs } = rel
  for (let j = 0, cLen = combs.length; j < cLen; j++) {
    const c = combs[j]!
    if (c !== 1 && c !== 2) {
      return undefined
    }
  }
  return rel.leadComb === 1 || rel.leadComb === 2
    ? scanHasDirectBottomUp(
        ctx,
        step,
        rel,
        childBucket,
        start,
        end,
        lo,
        hi,
        firstOnly,
      )
    : scanHasWalkBottomUp(
        ctx,
        step,
        rel,
        childBucket,
        start,
        end,
        lo,
        hi,
        firstOnly,
      )
}
