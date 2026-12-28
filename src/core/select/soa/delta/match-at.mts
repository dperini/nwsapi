import {
  hasOverflowClass,
  MAX_CLASS_BITS,
  MAX_CLASS_BITS_TOTAL,
} from '../../../cache/soa/buckets.mts'
import { lowerBoundByEnterKey } from '../../../cache/soa/euler/euler.mts'
import type { SoaSnapshot } from '../../../cache/soa/snapshot.mts'
import type { PreparedMode } from '../cache.mts'
import { matchesArm } from '../match.mts'
import type { SoaExecCtx } from '../match.mts'
import type { Arm, ResolvedStep } from '../plan/plan.mts'

function matchesExactAt(
  snap: SoaSnapshot,
  mode: Extract<PreparedMode, { kind: 'exact' }>,
  d: number,
): boolean {
  if (mode.srcTagId !== undefined) {
    return snap.tagId[d] === mode.srcTagId
  }
  const cid = mode.srcClassId
  if (cid !== undefined) {
    if (cid < MAX_CLASS_BITS) {
      return (snap.classBits[d]! & (1 << cid)) !== 0
    }
    if (cid < MAX_CLASS_BITS_TOTAL) {
      return (snap.classBitsHi[d]! & (1 << (cid - MAX_CLASS_BITS))) !== 0
    }
    return hasOverflowClass(snap, d, cid)
  }
  const attrIdx = mode.srcAttrIdx
  if (attrIdx !== undefined) {
    return mode.srcAttrExact !== undefined
      ? attrIdx.valuesByDense?.[d] === mode.srcAttrExact
      : (attrIdx.presenceBits[d >>> 5]! & (1 << (d & 31))) !== 0
  }
  const b = mode.bucket
  const enterKey = snap.enterKey
  if (enterKey !== null) {
    const lo = lowerBoundByEnterKey(b, enterKey, enterKey[d]!, false)
    return lo < b.length && b[lo] === d
  }
  let lo = 0
  let hi = b.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (b[mid]! < d) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo < b.length && b[lo] === d
}

function matchesBitsetAt(
  mode: Extract<PreparedMode, { kind: 'bitset' }>,
  d: number,
): boolean {
  const w = d >>> 5
  const mask = (1 << (d & 31)) >>> 0
  const pos = mode.posBitsets
  for (let i = 0, len = pos.length; i < len; i++) {
    if ((pos[i]![w]! & mask) === 0) {
      return false
    }
  }
  const neg = mode.negBitsets
  if (neg !== null) {
    for (let i = 0, len = neg.length; i < len; i++) {
      if ((neg[i]![w]! & mask) !== 0) {
        return false
      }
    }
  }
  return true
}

function matchesBitsetUnionAt(bitsets: Uint32Array[], d: number): boolean {
  const w = d >>> 5
  const mask = (1 << (d & 31)) >>> 0
  for (let i = 0, len = bitsets.length; i < len; i++) {
    if ((bitsets[i]![w]! & mask) !== 0) {
      return true
    }
  }
  return false
}

function matchesArmWithStripped(
  exec: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  d: number,
): boolean {
  const sp = arm.steps[arm.steps.length - 1]!.strippedAttrPred
  if (sp !== undefined && sp.attrIdx.valuesByDense?.[d] !== sp.value) {
    return false
  }
  return matchesArm(exec, d, arm)
}

export function matchesPreparedAt(
  exec: SoaExecCtx,
  mode: PreparedMode,
  d: number,
): boolean {
  switch (mode.kind) {
    case 'empty':
      return false
    case 'exact':
      return matchesExactAt(exec.snap, mode, d)
    case 'bitset':
      return matchesBitsetAt(mode, d)
    case 'bitsetUnion':
      return matchesBitsetUnionAt(mode.bitsets, d)
    case 'simple1':
    case 'attrOnly':
    case 'bucket':
    case 'spanned':
    case 'dense':
    case 'hasChild':
      return matchesArmWithStripped(exec, mode.arm, d)
    case 'multi': {
      const { arms } = mode
      for (let i = 0, len = arms.length; i < len; i++) {
        if (matchesArm(exec, d, arms[i]!)) {
          return true
        }
      }
      return false
    }
    default:
      return false
  }
}
