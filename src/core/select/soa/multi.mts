import { matchesArm, pickSmallestBucket } from './match.mts'
import type { SoaExecCtx } from './match.mts'
import type { Arm, ResolvedStep } from './plan/plan.mts'
import { lowerBound, scanBucketRange } from './scan.mts'

interface MultiArmCursors {
  buckets: Int32Array[]
  pos: number[]
  ends: number[]
  cArms: Array<Arm<ResolvedStep>>
  k: number
}

function collectMultiArmCursors(
  ctx: SoaExecCtx,
  arms: Array<Arm<ResolvedStep>>,
  start: number,
  end: number,
): MultiArmCursors | null {
  const nodeCount = ctx.snap.nodes.length
  const buckets: Int32Array[] = []
  const pos: number[] = []
  const ends: number[] = []
  const cArms: Array<Arm<ResolvedStep>> = []
  let sumRange = 0
  for (let a = 0, len = arms.length; a < len; a++) {
    const arm = arms[a]!
    const b = pickSmallestBucket(
      ctx.engine,
      ctx.snap,
      arm.steps[arm.steps.length - 1]!,
    )
    if (!b) {
      return null
    }
    const lo = start === 0 ? 0 : lowerBound(b, start)
    const hi = end === nodeCount ? b.length : lowerBound(b, end)
    if (lo < hi) {
      const k = buckets.length
      buckets[k] = b
      pos[k] = lo
      ends[k] = hi
      cArms[k] = arm
      sumRange += hi - lo
    }
  }
  return sumRange >= (end - start) >>> 1
    ? null
    : { buckets, pos, ends, cArms, k: buckets.length }
}

function findMinCursorIdx(
  cur: MultiArmCursors,
  sentinel: number,
  enterKey: Float64Array | null,
): number {
  const { buckets, pos, ends, k } = cur
  if (enterKey !== null) {
    let minD = sentinel
    let minKey = Infinity
    for (let c = 0; c < k; c++) {
      const p = pos[c]!
      if (p < ends[c]!) {
        const v = buckets[c]![p]!
        const vk = enterKey[v]!
        if (vk < minKey) {
          minKey = vk
          minD = v
        }
      }
    }
    return minD
  }
  let minD = sentinel
  for (let c = 0; c < k; c++) {
    const p = pos[c]!
    if (p < ends[c]!) {
      const v = buckets[c]![p]!
      if (v < minD) {
        minD = v
      }
    }
  }
  return minD
}

function stepMultiArmCursors(
  ctx: SoaExecCtx,
  cur: MultiArmCursors,
  minD: number,
  firstOnly: boolean,
  results: Element[] | null,
): Element | null {
  const { buckets, pos, ends, cArms, k } = cur
  const { nodes } = ctx.snap
  let matched = false
  for (let c = 0; c < k; c++) {
    const p = pos[c]!
    if (p < ends[c]! && buckets[c]![p] === minD) {
      pos[c] = p + 1
      if (!matched && matchesArm(ctx, minD, cArms[c]!)) {
        if (firstOnly) {
          return nodes[minD]!
        }
        results![results!.length] = nodes[minD]!
        matched = true
      }
    }
  }
  return null
}

/**
 * Merges and scans per-arm index buckets across `[start, end)`, returning
 * `undefined` when a dense range scan is cheaper.
 */
export function scanMultiArmBuckets(
  ctx: SoaExecCtx,
  arms: Array<Arm<ResolvedStep>>,
  start: number,
  end: number,
  firstOnly: boolean,
): Element[] | Element | null | undefined {
  const cur = collectMultiArmCursors(ctx, arms, start, end)
  if (!cur) {
    return undefined
  }
  const results: Element[] | null = firstOnly ? null : []
  if (cur.k <= 1) {
    const hit =
      cur.k === 1
        ? scanBucketRange(
            ctx,
            cur.cArms[0]!,
            cur.buckets[0]!,
            cur.pos[0]!,
            cur.ends[0]!,
            firstOnly,
            results,
          )
        : null
    return firstOnly ? hit : results!
  }
  const nodeCount = ctx.snap.nodes.length
  const enterKey = ctx.snap.enterKey
  for (;;) {
    const minD = findMinCursorIdx(cur, nodeCount, enterKey)
    if (minD === nodeCount) {
      return firstOnly ? null : results!
    }
    const hit = stepMultiArmCursors(ctx, cur, minD, firstOnly, results)
    if (hit) {
      return hit
    }
  }
}
