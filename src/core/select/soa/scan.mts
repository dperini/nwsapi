import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import {
  isFastChainStep,
  isSimpleStep,
  matchesArm,
  matchesPos,
} from './match.mts'
import type { SoaExecCtx } from './match.mts'
import type { Arm, ResolvedStep } from './plan.mts'

/**
 * Returns the first index in sorted `arr` whose value is `>= target`.
 */
export function lowerBound(arr: Int32Array, target: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid]! < target) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

/**
 * Scans `bucket[lo..hi)` for a simple 1-step selector.
 */
export function scanSimple1(
  ctx: SoaExecCtx,
  s: ResolvedStep,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  const { snap, formFlags } = ctx
  const { nodes, tagId, classBits } = snap
  const t = s.tagId
  const pm = s.posMask
  const m = pm | s.negMask
  const fm = s.formMask
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (
      (t === 0 || tagId[d] === t) &&
      (m === 0 || (classBits[d]! & m) === pm) &&
      (fm === 0 || (formFlags![d]! & fm) === fm)
    ) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}

/**
 * Scans `bucket[lo..hi)` checking attribute `presence[d] === 1` inline.
 */
export function scanAttrPresence1(
  ctx: SoaExecCtx,
  s: ResolvedStep,
  presence: Uint8Array,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  const { snap, formFlags } = ctx
  const { nodes, tagId, classBits } = snap
  const t = s.tagId
  const pm = s.posMask
  const m = pm | s.negMask
  const fm = s.formMask
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (
      presence[d] === 1 &&
      (t === 0 || tagId[d] === t) &&
      (m === 0 || (classBits[d]! & m) === pm) &&
      (fm === 0 || (formFlags![d]! & fm) === fm)
    ) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}

function scanSimple2Direct(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  const { snap, formFlags } = ctx
  const { nodes, tagId, classBits, parentIdx, prevSiblingIdx } = snap
  const links = arm.combs[0] === 1 ? parentIdx : prevSiblingIdx
  const s0 = arm.steps[0]!
  const s1 = arm.steps[1]!
  const t0 = s0.tagId
  const pm0 = s0.posMask
  const m0 = pm0 | s0.negMask
  const fm0 = s0.formMask
  const t1 = s1.tagId
  const pm1 = s1.posMask
  const m1 = pm1 | s1.negMask
  const fm1 = s1.formMask
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    const p = links[d]!
    if (
      p >= 0 &&
      (t1 === 0 || tagId[d] === t1) &&
      (classBits[d]! & m1) === pm1 &&
      (fm1 === 0 || (formFlags![d]! & fm1) === fm1) &&
      (t0 === 0 || tagId[p] === t0) &&
      (classBits[p]! & m0) === pm0 &&
      (fm0 === 0 || (formFlags![p]! & fm0) === fm0)
    ) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}

function scanSimple2Chain(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  const { snap, formFlags } = ctx
  const { nodes, tagId, classBits, parentIdx, prevSiblingIdx } = snap
  const links = arm.combs[0] === 0 ? parentIdx : prevSiblingIdx
  const s0 = arm.steps[0]!
  const s1 = arm.steps[1]!
  const t0 = s0.tagId
  const pm0 = s0.posMask
  const m0 = pm0 | s0.negMask
  const fm0 = s0.formMask
  const t1 = s1.tagId
  const pm1 = s1.posMask
  const m1 = pm1 | s1.negMask
  const fm1 = s1.formMask
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (
      (t1 !== 0 && tagId[d] !== t1) ||
      (classBits[d]! & m1) !== pm1 ||
      (fm1 !== 0 && (formFlags![d]! & fm1) !== fm1)
    ) {
      continue
    }
    for (let p = links[d]!; p >= 0; p = links[p]!) {
      if (
        (t0 === 0 || tagId[p] === t0) &&
        (classBits[p]! & m0) === pm0 &&
        (fm0 === 0 || (formFlags![p]! & fm0) === fm0)
      ) {
        if (firstOnly) {
          return nodes[d]!
        }
        results![results!.length] = nodes[d]!
        break
      }
    }
  }
  return null
}

function matchChainStep(
  d: number,
  tagId: Int32Array,
  classBits: Int32Array,
  formFlags: Uint8Array | null,
  snap: SoaSnapshot,
  s: ResolvedStep,
): boolean {
  const t = s.tagId
  if (t !== 0 && tagId[d] !== t) {
    return false
  }
  const pm = s.posMask
  if ((classBits[d]! & (pm | s.negMask)) !== pm) {
    return false
  }
  const fm = s.formMask
  if (fm !== 0 && (formFlags![d]! & fm) !== fm) {
    return false
  }
  const ext = s.extraPosTables
  if (ext !== null && ext[0]![d] !== 1) {
    return false
  }
  return s.pos === null || matchesPos(snap, d, s.pos)
}

function scanDirectChain(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  const { snap, formFlags } = ctx
  const { nodes, tagId, classBits, parentIdx, prevSiblingIdx } = snap
  const { steps, combs } = arm
  const last = steps.length - 1
  const sLast = steps[last]!
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (!matchChainStep(d, tagId, classBits, formFlags, snap, sLast)) {
      continue
    }
    let cur = d
    let j = last - 1
    for (; j >= 0; j--) {
      cur = combs[j] === 1 ? parentIdx[cur]! : prevSiblingIdx[cur]!
      if (
        cur < 0 ||
        !matchChainStep(cur, tagId, classBits, formFlags, snap, steps[j]!)
      ) {
        break
      }
    }
    if (j < 0) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}

function scanDescendantChain(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  const { snap, formFlags } = ctx
  const { nodes, tagId, classBits, parentIdx, prevSiblingIdx } = snap
  const { steps, combs } = arm
  const last = steps.length - 1
  const links = last === 1 && combs[0] === 3 ? prevSiblingIdx : parentIdx
  const sLast = steps[last]!
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (!matchChainStep(d, tagId, classBits, formFlags, snap, sLast)) {
      continue
    }
    let p = links[d]!
    let j = last - 1
    while (j >= 0 && p >= 0) {
      if (matchChainStep(p, tagId, classBits, formFlags, snap, steps[j]!)) {
        j--
      }
      p = links[p]!
    }
    if (j < 0) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}

function fastChainKind(steps: ResolvedStep[], combs: number[]): -1 | 0 | 1 {
  const len = steps.length
  if (len < 2 || len > 4) {
    return -1
  }
  for (let i = 0; i < len; i++) {
    if (!isFastChainStep(steps[i]!)) {
      return -1
    }
  }
  if (len === 2 && combs[0] === 3) {
    return 0
  }
  let allDirect = true
  let allDesc = true
  for (let i = 0, cLen = combs.length; i < cLen; i++) {
    const c = combs[i]!
    if (c !== 1 && c !== 2) {
      allDirect = false
    }
    if (c !== 0) {
      allDesc = false
    }
  }
  return allDirect ? 1 : allDesc ? 0 : -1
}

function scanFastChain(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null | undefined {
  const kind = fastChainKind(arm.steps, arm.combs)
  if (kind === 1) {
    return scanDirectChain(ctx, arm, bucket, lo, hi, firstOnly, results)
  }
  if (kind === 0) {
    return scanDescendantChain(ctx, arm, bucket, lo, hi, firstOnly, results)
  }
  return undefined
}

/**
 * Scans `bucket[lo..hi)` against `arm`, specializing 1-step and 2/3/4-step
 * fast-chain shapes.
 */
export function scanBucketRange(
  ctx: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  const { steps, combs } = arm
  if (steps.length === 1 && isSimpleStep(steps[0]!)) {
    return scanSimple1(ctx, steps[0]!, bucket, lo, hi, firstOnly, results)
  }
  if (
    steps.length === 2 &&
    isSimpleStep(steps[0]!) &&
    isSimpleStep(steps[1]!)
  ) {
    const comb = combs[0]!
    return comb === 1 || comb === 2
      ? scanSimple2Direct(ctx, arm, bucket, lo, hi, firstOnly, results)
      : scanSimple2Chain(ctx, arm, bucket, lo, hi, firstOnly, results)
  }
  const fast = scanFastChain(ctx, arm, bucket, lo, hi, firstOnly, results)
  if (fast !== undefined) {
    return fast
  }
  const { nodes } = ctx.snap
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (matchesArm(ctx, d, arm)) {
      if (firstOnly) {
        return nodes[d]!
      }
      results![results!.length] = nodes[d]!
    }
  }
  return null
}

/**
 * Returns every element in `bucket` within `[start, end)`, fast-pathing
 * document-rooted `lo === 0` slices.
 */
export function scanExactBucket(
  nodes: Element[],
  bucket: Int32Array,
  start: number,
  end: number,
  firstOnly: boolean,
  capOne: boolean,
): Element[] | Element | null {
  const lo = start === 0 ? 0 : lowerBound(bucket, start)
  const hi = end === nodes.length ? bucket.length : lowerBound(bucket, end)
  const len = hi - lo
  if (firstOnly) {
    return len > 0 ? nodes[bucket[lo]!]! : null
  }
  if (capOne || len <= 1) {
    return len > 0 ? [nodes[bucket[lo]!]!] : []
  }
  // oxlint-disable-next-line unicorn/no-new-array -- pre-sized dense result array
  const out = new Array<Element>(len)
  if (lo === 0) {
    for (let i = 0; i < len; i++) {
      out[i] = nodes[bucket[i]!]!
    }
  } else {
    for (let i = 0; i < len; i++) {
      out[i] = nodes[bucket[lo + i]!]!
    }
  }
  return out
}

/**
 * Scans `bucket` only within precomputed ancestor subtree `spans`, clamping to
 * `[start, end)` when element-rooted.
 */
export function scanBySpans(
  exec: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
  spans: number[],
  start: number,
  end: number,
  firstOnly: boolean,
): Element[] | Element | null {
  const docRooted = start === 0 && end === exec.snap.nodes.length
  const results: Element[] | null = firstOnly ? null : []
  for (let i = 0, len = spans.length; i < len; i += 2) {
    const sLo = spans[i]!
    const sHi = spans[i + 1]!
    if (!docRooted) {
      if (sLo >= end) {
        break
      }
      if (sHi <= start) {
        continue
      }
    }
    const lo = lowerBound(bucket, docRooted || sLo > start ? sLo : start)
    const hi = lowerBound(bucket, docRooted || sHi < end ? sHi : end)
    const hit =
      lo < hi
        ? scanBucketRange(exec, arm, bucket, lo, hi, firstOnly, results)
        : null
    if (hit) {
      return hit
    }
  }
  return firstOnly ? null : results!
}

/**
 * Scans dense node indices `[start, end)` against `arms` when no index bucket
 * exists or merging is unprofitable.
 */
export function scanDenseRange(
  ctx: SoaExecCtx,
  arms: Array<Arm<ResolvedStep>>,
  start: number,
  end: number,
  firstOnly: boolean,
): Element[] | Element | null {
  const { nodes } = ctx.snap
  const armCount = arms.length
  const results: Element[] | null = firstOnly ? null : []
  for (let i = start; i < end; i++) {
    for (let a = 0; a < armCount; a++) {
      if (matchesArm(ctx, i, arms[a]!)) {
        if (firstOnly) {
          return nodes[i]!
        }
        results![results!.length] = nodes[i]!
        break
      }
    }
  }
  return firstOnly ? null : results!
}
