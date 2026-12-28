import { getAttrExactBucket } from '../../cache/soa/attr/attr.mts'
import { MAX_CLASS_BITS } from '../../cache/soa/buckets.mts'
import {
  getClassBucket,
  getIdBucket,
  getTagBucket,
} from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineState } from '../../state/types.mts'
import type { ResolvedAttrPred, ResolvedStep } from './plan/plan.mts'

let emptyBucket: Int32Array | null = null

function getEmptyBucket(): Int32Array {
  return emptyBucket || (emptyBucket = new Int32Array(0))
}

function pickBetter(
  best: Int32Array | null,
  cand: Int32Array | undefined,
): Int32Array | null {
  return cand && (!best || cand.length < best.length) ? cand : best
}

function pickClassBuckets(
  snap: SoaSnapshot,
  step: ResolvedStep,
  best: Int32Array | null,
): Int32Array | null {
  let mask = step.posMask
  while (mask !== 0) {
    const lsb = mask & -mask
    best = pickBetter(best, getClassBucket(snap, 31 - Math.clz32(lsb)))
    if (best && best.length === 0) {
      return best
    }
    mask ^= lsb
  }
  let maskHi = step.posMaskHi
  while (maskHi !== 0) {
    const lsb = maskHi & -maskHi
    best = pickBetter(
      best,
      getClassBucket(snap, MAX_CLASS_BITS + (31 - Math.clz32(lsb))),
    )
    if (best && best.length === 0) {
      return best
    }
    maskHi ^= lsb
  }
  const extra = step.extraPosClasses
  if (extra !== null) {
    for (let i = 0, len = extra.length; i < len; i++) {
      best = pickBetter(
        best,
        getClassBucket(snap, extra[i]!) || getEmptyBucket(),
      )
      if (best && best.length === 0) {
        return best
      }
    }
  }
  return best
}

function pickAttrBuckets(
  engine: EngineState,
  snap: SoaSnapshot,
  preds: ResolvedAttrPred[] | null,
  best: Int32Array | null,
): Int32Array | null {
  if (preds === null) {
    return best
  }
  for (let i = 0, len = preds.length; i < len; i++) {
    const p = preds[i]!
    const cand =
      p.op === '=' && !p.htmlCI && !p.forceCI
        ? getAttrExactBucket(engine, snap, p.name, p.value) || getEmptyBucket()
        : p.attrIdx.dense
    best = pickBetter(best, cand)
    if (best && best.length === 0) {
      return best
    }
  }
  return best
}

/**
 * Picks the smallest candidate dense-index bucket for `step`, or `null`.
 */
export function pickSmallestBucket(
  engine: EngineState,
  snap: SoaSnapshot,
  step: ResolvedStep,
): Int32Array | null {
  let best =
    step.idId > 0 ? getIdBucket(snap, step.idId) || getEmptyBucket() : null
  if (best && best.length === 0) {
    return best
  }
  if (step.tagId > 0) {
    best = pickBetter(best, getTagBucket(snap, step.tagId) || getEmptyBucket())
    if (best && best.length === 0) {
      return best
    }
  }
  best = pickClassBuckets(snap, step, best)
  if (best && best.length === 0) {
    return best
  }
  if (step.isLink && step.linkHrefIdx !== null) {
    best = pickBetter(best, step.linkHrefIdx.dense)
    if (best && best.length === 0) {
      return best
    }
  }
  return pickAttrBuckets(engine, snap, step.attrPreds, best)
}

function countPositivePreds(s: ResolvedStep): number {
  let count = (s.idId > 0 ? 1 : 0) + (s.tagId > 0 ? 1 : 0)
  if (s.posMask !== 0) {
    count += (s.posMask & (s.posMask - 1)) === 0 ? 1 : 2
  }
  if (s.posMaskHi !== 0) {
    count += (s.posMaskHi & (s.posMaskHi - 1)) === 0 ? 1 : 2
  }
  if (s.extraPosClasses !== null) {
    count += s.extraPosClasses.length
  }
  if (s.attrPreds !== null) {
    count += s.attrPreds.length
  }
  return count
}

function hasNoNegOrSpecialPreds(s: ResolvedStep): boolean {
  return (
    s.negMask === 0 &&
    s.negMaskHi === 0 &&
    s.negTagIds === null &&
    s.negIdIds === null &&
    s.extraNegTables === null &&
    s.pos === null &&
    s.negAttrIdxs === null &&
    s.negAttrPreds === null &&
    s.hasChild === null &&
    s.formMask === 0 &&
    s.negFormMask === 0 &&
    !s.isRoot &&
    !s.isLink
  )
}

/**
 * Returns `true` when `s`'s chosen bucket already equals its exact matches.
 */
export function isExactBucketStep(s: ResolvedStep): boolean {
  if (!hasNoNegOrSpecialPreds(s) || countPositivePreds(s) !== 1) {
    return false
  }
  if (s.attrPreds !== null) {
    const p = s.attrPreds[0]!
    return p.op === '' || (p.op === '=' && !p.htmlCI && !p.forceCI)
  }
  return true
}

/**
 * Returns `true` when `s` only uses `tagId`, 60-bit `posMask`/`negMask`, and
 * `formMask`.
 */
export function isSimpleStep(s: ResolvedStep): boolean {
  return (
    s.idId === 0 &&
    s.negTagIds === null &&
    s.negIdIds === null &&
    s.extraPosTables === null &&
    s.extraNegTables === null &&
    s.attrPreds === null &&
    s.negAttrIdxs === null &&
    s.negAttrPreds === null &&
    s.hasChild === null &&
    s.pos === null &&
    s.negFormMask === 0 &&
    !s.isRoot &&
    !s.isLink
  )
}

/**
 * Returns `true` when `s` is eligible for non-recursive fast-chain scanning.
 */
export function isFastChainStep(s: ResolvedStep): boolean {
  return (
    s.idId === 0 &&
    s.negTagIds === null &&
    s.negIdIds === null &&
    s.attrPreds === null &&
    s.negAttrIdxs === null &&
    s.negAttrPreds === null &&
    s.hasChild === null &&
    s.extraNegTables === null &&
    s.negFormMask === 0 &&
    !s.isRoot &&
    !s.isLink &&
    (s.extraPosTables === null || s.extraPosTables.length <= 1)
  )
}

/**
 * Returns `true` when `s` is simple aside from a single existence attribute
 * predicate.
 */
export function isAttrOnlyStep(s: ResolvedStep): boolean {
  return (
    s.idId === 0 &&
    s.negTagIds === null &&
    s.negIdIds === null &&
    s.extraPosTables === null &&
    s.extraNegTables === null &&
    s.negAttrIdxs === null &&
    s.negAttrPreds === null &&
    s.hasChild === null &&
    s.pos === null &&
    s.negFormMask === 0 &&
    !s.isRoot &&
    !s.isLink &&
    s.attrPreds !== null &&
    s.attrPreds.length === 1 &&
    s.attrPreds[0]!.op === ''
  )
}
