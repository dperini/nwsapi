import { MAX_CLASS_BITS } from '../../../cache/soa/buckets.mts'
import { getNodeDense } from '../../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../../cache/soa/snapshot.mts'
import type { EngineState } from '../../../state/types.mts'
import type { PreparedMode, PreparedSoa } from '../cache.mts'
import type { Arm, ResolvedStep } from '../plan/plan.mts'

const EMPTY_INT32 = new Int32Array(0)
const MAX_DELTA_DENSE_BYTES = 524288

export function lowerBoundInt32From(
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

export function ensureDeltaMatchedDense(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  matchedNodes: Element[],
): Int32Array | null {
  let dense = prepared.matchedDense
  if (dense !== null) {
    if (dense.length === matchedNodes.length) {
      return dense
    }
    snap.matchedDenseBytes = Math.max(
      0,
      snap.matchedDenseBytes - dense.byteLength,
    )
    prepared.matchedDense = null
  }
  const len = matchedNodes.length
  if (len < 4) {
    return null
  }
  const bytes = len * 4
  const maxBytes = Math.min(
    engine.Config.CACHE_BYTES || MAX_DELTA_DENSE_BYTES,
    MAX_DELTA_DENSE_BYTES,
  )
  if (snap.matchedDenseBytes + bytes > maxBytes) {
    return null
  }
  const cap = len + Math.max(8, len >>> 2)
  dense = new Int32Array(new ArrayBuffer(cap * 4), 0, len)
  for (let i = 0; i < len; i++) {
    dense[i] = getNodeDense(snap, matchedNodes[i]!)!
  }
  prepared.matchedDense = dense
  snap.matchedDenseBytes += bytes
  return dense
}

export function spliceDenseSingle(
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  dense: Int32Array,
  pos: number,
  d: number,
  add: boolean,
): void {
  const oldLen = dense.length
  if (add) {
    const nextLen = oldLen + 1
    if (dense.byteOffset === 0 && nextLen * 4 <= dense.buffer.byteLength) {
      const view = new Int32Array(dense.buffer, 0, nextLen)
      if (pos < oldLen) {
        view.copyWithin(pos + 1, pos, oldLen)
      }
      view[pos] = d
      prepared.matchedDense = view
    } else {
      const cap = nextLen + Math.max(8, nextLen >>> 2)
      const view = new Int32Array(new ArrayBuffer(cap * 4), 0, nextLen)
      if (pos > 0) {
        view.set(dense.subarray(0, pos), 0)
      }
      view[pos] = d
      if (pos < oldLen) {
        view.set(dense.subarray(pos), pos + 1)
      }
      prepared.matchedDense = view
    }
    snap.matchedDenseBytes += 4
    return
  }
  const nextLen = oldLen - 1
  if (nextLen === 0) {
    prepared.matchedDense = EMPTY_INT32
  } else {
    if (pos + 1 < oldLen) {
      dense.copyWithin(pos, pos + 1, oldLen)
    }
    prepared.matchedDense = dense.subarray(0, nextLen)
  }
  snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes - 4)
}

export function spliceDenseRange(
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  dense: Int32Array,
  idxLo: number,
  idxHi: number,
  deltaDense: number[],
): void {
  const oldLen = dense.length
  const deltaLen = deltaDense.length
  const newLen = oldLen - (idxHi - idxLo) + deltaLen
  const byteDelta = (newLen - oldLen) * 4
  snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes + byteDelta)
  if (newLen === 0) {
    prepared.matchedDense = EMPTY_INT32
    return
  }
  if (dense.byteOffset === 0 && newLen * 4 <= dense.buffer.byteLength) {
    const view = new Int32Array(dense.buffer, 0, newLen)
    if (idxHi < oldLen && idxLo + deltaLen !== idxHi) {
      view.copyWithin(idxLo + deltaLen, idxHi, oldLen)
    }
    for (let i = 0; i < deltaLen; i++) {
      view[idxLo + i] = deltaDense[i]!
    }
    prepared.matchedDense = view
    return
  }
  const cap = newLen + Math.max(8, newLen >>> 2)
  const view = new Int32Array(new ArrayBuffer(cap * 4), 0, newLen)
  if (idxLo > 0) {
    view.set(dense.subarray(0, idxLo), 0)
  }
  for (let i = 0; i < deltaLen; i++) {
    view[idxLo + i] = deltaDense[i]!
  }
  if (idxHi < oldLen) {
    view.set(dense.subarray(idxHi), idxLo + deltaLen)
  }
  prepared.matchedDense = view
}

function armCombScope(arm: Arm<ResolvedStep>): 0 | 1 | 2 {
  const { steps, combs } = arm
  for (let i = 0, len = steps.length; i < len; i++) {
    if (steps[i]!.hasChild !== null) {
      return 2
    }
  }
  if (steps.length === 1) {
    return 0
  }
  for (let i = 0, len = combs.length; i < len; i++) {
    if (combs[i]! > 1) {
      return 2
    }
  }
  return 1
}

function multiArmCombScope(arms: Array<Arm<ResolvedStep>>): 0 | 1 | 2 {
  let scope: 0 | 1 | 2 = 0
  for (let i = 0, len = arms.length; i < len; i++) {
    const s = armCombScope(arms[i]!)
    if (s > scope) {
      scope = s
      if (scope === 2) {
        return 2
      }
    }
  }
  return scope
}

export function buildExactMode(
  lastStep: ResolvedStep,
  bucket: Int32Array,
): Extract<PreparedMode, { kind: 'exact' }> {
  if (lastStep.idId > 0) {
    return { kind: 'exact', bucket, pureIdSingle: true }
  }
  if (lastStep.tagId > 0) {
    return {
      kind: 'exact',
      bucket,
      pureIdSingle: false,
      srcTagId: lastStep.tagId,
    }
  }
  if (lastStep.posMask !== 0) {
    return {
      kind: 'exact',
      bucket,
      pureIdSingle: false,
      srcClassId: 31 - Math.clz32(lastStep.posMask),
    }
  }
  if (lastStep.posMaskHi !== 0) {
    return {
      kind: 'exact',
      bucket,
      pureIdSingle: false,
      srcClassId: MAX_CLASS_BITS + (31 - Math.clz32(lastStep.posMaskHi)),
    }
  }
  if (
    lastStep.extraPosClasses !== null &&
    lastStep.extraPosClasses.length > 0
  ) {
    return {
      kind: 'exact',
      bucket,
      pureIdSingle: false,
      srcClassId: lastStep.extraPosClasses[0]!,
    }
  }
  if (lastStep.attrPreds !== null && lastStep.attrPreds.length > 0) {
    const p = lastStep.attrPreds[0]!
    return {
      kind: 'exact',
      bucket,
      pureIdSingle: false,
      srcAttrIdx: p.attrIdx,
      srcAttrExact: p.op === '=' ? p.value : undefined,
    }
  }
  return { kind: 'exact', bucket, pureIdSingle: false }
}

export function computeCombScope(
  mode: PreparedMode,
  prunedArm: boolean,
): 0 | 1 | 2 {
  if (prunedArm || mode.kind === 'empty' || mode.kind === 'hasChild') {
    return 2
  }
  if (mode.kind === 'spanned') {
    return armCombScope(mode.arm)
  }
  if (mode.kind === 'exact') {
    return mode.pureIdSingle ? 2 : 0
  }
  if (
    mode.kind === 'bitset' ||
    mode.kind === 'bitsetUnion' ||
    mode.kind === 'simple1' ||
    mode.kind === 'attrOnly'
  ) {
    return 0
  }
  if (mode.kind === 'multi') {
    return multiArmCombScope(mode.arms)
  }
  return armCombScope(mode.arm)
}
