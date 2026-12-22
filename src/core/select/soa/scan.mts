import { collectLivePreorder } from '../../cache/soa/euler/euler.mts'
import { isSimpleStep, matchesArm } from './match.mts'
import type { SoaExecCtx } from './match.mts'
import type { Arm, ResolvedStep } from './plan/plan.mts'
import { scanFastChain, scanSimple2Chain, scanSimple2Direct } from './chain.mts'
import { tryNativeSoaScanRange } from './native-scan.mts'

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
 * Monotonic lower-bound search starting from `startLo` (avoids restarting from
 * 0 across consecutive sorted spans).
 */
export function lowerBoundFrom(
  arr: Int32Array,
  target: number,
  startLo: number,
): number {
  let lo = startLo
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

function scanSimple1TagOrAll(
  nodes: Element[],
  tagId: Uint16Array | Int32Array,
  t: number,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  if (t === 0) {
    if (firstOnly) {
      return lo < hi ? nodes[bucket[lo]!]! : null
    }
    const out = results!
    for (let i = lo; i < hi; i++) {
      out[out.length] = nodes[bucket[i]!]!
    }
    return null
  }
  if (firstOnly) {
    for (let i = lo; i < hi; i++) {
      const d = bucket[i]!
      if (tagId[d] === t) {
        return nodes[d]!
      }
    }
    return null
  }
  const out = results!
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (tagId[d] === t) {
      out[out.length] = nodes[d]!
    }
  }
  return null
}

function scanSimple1Class(
  nodes: Element[],
  tagId: Uint16Array | Int32Array,
  classBits: Int32Array,
  t: number,
  m: number,
  pm: number,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  if (t === 0) {
    if (firstOnly) {
      for (let i = lo; i < hi; i++) {
        const d = bucket[i]!
        if ((classBits[d]! & m) === pm) {
          return nodes[d]!
        }
      }
      return null
    }
    const out = results!
    for (let i = lo; i < hi; i++) {
      const d = bucket[i]!
      if ((classBits[d]! & m) === pm) {
        out[out.length] = nodes[d]!
      }
    }
    return null
  }
  if (firstOnly) {
    for (let i = lo; i < hi; i++) {
      const d = bucket[i]!
      if (tagId[d] === t && (classBits[d]! & m) === pm) {
        return nodes[d]!
      }
    }
    return null
  }
  const out = results!
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (tagId[d] === t && (classBits[d]! & m) === pm) {
      out[out.length] = nodes[d]!
    }
  }
  return null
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
  const { nodes, tagId, classBits, classBitsHi } = snap
  const t = s.tagId
  const pm = s.posMask
  const m = pm | s.negMask
  const pmH = s.posMaskHi
  const mH = pmH | s.negMaskHi
  const fm = s.formMask
  if (mH === 0 && fm === 0) {
    return m === 0
      ? scanSimple1TagOrAll(nodes, tagId, t, bucket, lo, hi, firstOnly, results)
      : scanSimple1Class(
          nodes,
          tagId,
          classBits,
          t,
          m,
          pm,
          bucket,
          lo,
          hi,
          firstOnly,
          results,
        )
  }
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (
      (t === 0 || tagId[d] === t) &&
      (m === 0 || (classBits[d]! & m) === pm) &&
      (mH === 0 || (classBitsHi[d]! & mH) === pmH) &&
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
 * Scans `bucket[lo..hi)` checking 1-bit attribute `presenceBits` inline.
 */
export function scanAttrPresence1(
  ctx: SoaExecCtx,
  s: ResolvedStep,
  presenceBits: Uint32Array,
  bucket: Int32Array,
  lo: number,
  hi: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  const { snap, formFlags } = ctx
  const { nodes, tagId, classBits, classBitsHi } = snap
  const t = s.tagId
  const pm = s.posMask
  const m = pm | s.negMask
  const pmH = s.posMaskHi
  const mH = pmH | s.negMaskHi
  const fm = s.formMask
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (
      (presenceBits[d >>> 5]! & (1 << (d & 31))) !== 0 &&
      (t === 0 || tagId[d] === t) &&
      (m === 0 || (classBits[d]! & m) === pm) &&
      (mH === 0 || (classBitsHi[d]! & mH) === pmH) &&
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
  const hi =
    end === nodes.length ? bucket.length : lowerBoundFrom(bucket, end, lo)
  const len = hi - lo
  if (firstOnly) {
    return len > 0 ? nodes[bucket[lo]!]! : null
  }
  if (capOne || len <= 1) {
    return len > 0 ? [nodes[bucket[lo]!]!] : []
  }
  const out: Element[] = []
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
 * Scans `bucket` only within precomputed ancestor subtree `spans`, advancing
 * the `lowerBoundFrom` cursor monotonically across sorted spans.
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
  let cursor = 0
  const bLen = bucket.length
  for (let i = 0, len = spans.length; i < len && cursor < bLen; i += 2) {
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
    const lo = lowerBoundFrom(
      bucket,
      docRooted || sLo > start ? sLo : start,
      cursor,
    )
    const hi = lowerBoundFrom(bucket, docRooted || sHi < end ? sHi : end, lo)
    cursor = hi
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
  const { snap } = ctx
  const { nodes } = snap
  const armCount = arms.length
  const results: Element[] | null = firstOnly ? null : []
  if (!snap.isDenseOrdered) {
    const order = collectLivePreorder(snap, 0, false)
    for (let k = 0, oLen = order.length; k < oLen; k++) {
      const i = order[k]!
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
  if (armCount === 1) {
    const nativeHit = tryNativeSoaScanRange(
      ctx,
      arms[0]!,
      start,
      end,
      firstOnly,
    )
    if (nativeHit !== undefined) {
      return nativeHit
    }
  }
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
