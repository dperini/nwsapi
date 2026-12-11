import {
  getClassBucket,
  hasOverflowClass,
  MAX_CLASS_BITS,
  MAX_CLASS_BITS_TOTAL,
} from '../../cache/soa/buckets.mts'
import { getNodeDense } from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineState } from '../../state/types.mts'
import type { PreparedMode, PreparedSoa } from './cache.mts'
import { matchesArm, pickSmallestBucket } from './match.mts'
import type { SoaExecCtx } from './match.mts'
import type { Arm, ResolvedStep } from './plan.mts'

const EMPTY_NODES: Element[] = []
const EMPTY_INT32 = new Int32Array(0)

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

/**
 * Classifies how far a single-node class/attribute mutation can propagate for
 * `mode`: `0` = self `[d, d+1)`, `1` = subtree `[d, subtreeEnd[d])`, `2` =
 * evict.
 */
export function computeCombScope(
  mode: PreparedMode,
  strippedExact: boolean,
): 0 | 1 | 2 {
  if (strippedExact) {
    return 2
  }
  if (
    mode.kind === 'empty' ||
    mode.kind === 'hasChild' ||
    mode.kind === 'spanned'
  ) {
    return 2
  }
  if (mode.kind === 'exact') {
    return mode.pureIdSingle ? 2 : 0
  }
  if (
    mode.kind === 'bitset' ||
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

function clearSubCaches(snap: SoaSnapshot, prepared: PreparedSoa): void {
  let freed = 0
  if (prepared.matchedDense !== null) {
    freed += prepared.matchedDense.byteLength
    prepared.matchedDense = null
  }
  if (prepared.elemCache !== null) {
    prepared.elemCache.forEach(list => {
      freed += list.length * 8
    })
    prepared.elemCache = null
  }
  if (freed > 0) {
    snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes - freed)
  }
  prepared.lastElemCtx = null
  prepared.lastElemNodes = null
  prepared.elemFirstCache = null
  prepared.lastElemFirstCtx = null
  prepared.lastElemFirstNode = undefined
}

function refreshModeBucket(
  engine: EngineState,
  snap: SoaSnapshot,
  mode: PreparedMode,
): boolean {
  switch (mode.kind) {
    case 'exact': {
      if (mode.srcClassId !== undefined) {
        mode.bucket = getClassBucket(snap, mode.srcClassId) ?? EMPTY_INT32
        return true
      }
      if (mode.srcAttrIdx !== undefined) {
        mode.bucket =
          mode.srcAttrExact !== undefined
            ? (mode.srcAttrIdx.byExact?.get(mode.srcAttrExact) ?? EMPTY_INT32)
            : mode.srcAttrIdx.dense
        return true
      }
      return true
    }
    case 'simple1':
    case 'attrOnly':
    case 'bucket': {
      const lastStep = mode.arm.steps[mode.arm.steps.length - 1]!
      const next = pickSmallestBucket(engine, snap, lastStep)
      if (next === null) {
        return false
      }
      mode.bucket = next
      return true
    }
    case 'bitset':
    case 'dense':
    case 'multi':
      return true
    default:
      return false
  }
}

function matchesExactAt(
  snap: SoaSnapshot,
  mode: Extract<PreparedMode, { kind: 'exact' }>,
  d: number,
): boolean {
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
    if (mode.srcAttrExact !== undefined) {
      return attrIdx.valuesByDense?.[d] === mode.srcAttrExact
    }
    return attrIdx.presence[d] === 1
  }
  const b = mode.bucket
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

function matchesPreparedAt(
  exec: SoaExecCtx,
  mode: PreparedMode,
  d: number,
): boolean {
  switch (mode.kind) {
    case 'exact':
      return matchesExactAt(exec.snap, mode, d)
    case 'bitset':
      return matchesBitsetAt(mode, d)
    case 'simple1':
    case 'attrOnly':
    case 'bucket':
    case 'dense':
      return matchesArm(exec, d, mode.arm)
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

function lowerBoundNodesFrom(
  snap: SoaSnapshot,
  nodes: Element[],
  targetDense: number,
  startLo: number,
): number {
  let lo = startLo
  let hi = nodes.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const d = getNodeDense(snap, nodes[mid]!)!
    if (d < targetDense) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

function patchSingleMatchedNode(
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  matchedNodes: Element[],
  d: number,
  nowMatches: boolean,
): void {
  const oldLen = matchedNodes.length
  const pos = lowerBoundNodesFrom(snap, matchedNodes, d, 0)
  const wasPresent =
    pos < oldLen && getNodeDense(snap, matchedNodes[pos]!) === d
  if (nowMatches === wasPresent) {
    return
  }
  if (nowMatches) {
    const el = snap.nodes[d]!
    // oxlint-disable-next-line unicorn/no-new-array -- pre-sized dense result array
    const next = new Array<Element>(oldLen + 1)
    for (let i = 0; i < pos; i++) {
      next[i] = matchedNodes[i]!
    }
    next[pos] = el
    for (let i = pos; i < oldLen; i++) {
      next[i + 1] = matchedNodes[i]!
    }
    prepared.matchedNodes = next
    prepared.firstNode = next[0]!
    snap.matchedDenseBytes += 8
    return
  }
  if (oldLen === 1) {
    prepared.matchedNodes = EMPTY_NODES
    prepared.firstNode = null
    snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes - 8)
    return
  }
  // oxlint-disable-next-line unicorn/no-new-array -- pre-sized dense result array
  const next = new Array<Element>(oldLen - 1)
  for (let i = 0; i < pos; i++) {
    next[i] = matchedNodes[i]!
  }
  for (let i = pos + 1; i < oldLen; i++) {
    next[i - 1] = matchedNodes[i]!
  }
  prepared.matchedNodes = next
  prepared.firstNode = next[0]!
  snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes - 8)
}

function patchRangeMatchedNodes(
  exec: SoaExecCtx,
  prepared: PreparedSoa,
  matchedNodes: Element[],
  lo: number,
  hi: number,
): void {
  const { snap } = exec
  const { mode } = prepared
  const { nodes } = snap
  const delta: Element[] = []
  for (let d = lo; d < hi; d++) {
    if (matchesPreparedAt(exec, mode, d)) {
      delta[delta.length] = nodes[d]!
    }
  }
  const oldLen = matchedNodes.length
  const idxLo = lowerBoundNodesFrom(snap, matchedNodes, lo, 0)
  const idxHi = lowerBoundNodesFrom(snap, matchedNodes, hi, idxLo)
  const removedCount = idxHi - idxLo
  const deltaLen = delta.length
  if (removedCount === deltaLen) {
    let same = true
    for (let i = 0; i < deltaLen; i++) {
      if (matchedNodes[idxLo + i] !== delta[i]) {
        same = false
        break
      }
    }
    if (same) {
      return
    }
  }
  const newLen = oldLen - removedCount + deltaLen
  const byteDelta = (newLen - oldLen) * 8
  snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes + byteDelta)
  if (newLen === 0) {
    prepared.matchedNodes = EMPTY_NODES
    prepared.firstNode = null
    return
  }
  // oxlint-disable-next-line unicorn/no-new-array -- pre-sized dense result array
  const next = new Array<Element>(newLen)
  for (let i = 0; i < idxLo; i++) {
    next[i] = matchedNodes[i]!
  }
  for (let i = 0; i < deltaLen; i++) {
    next[idxLo + i] = delta[i]!
  }
  const tailOffset = idxLo + deltaLen
  for (let i = idxHi; i < oldLen; i++) {
    next[tailOffset + (i - idxHi)] = matchedNodes[i]!
  }
  prepared.matchedNodes = next
  prepared.firstNode = next[0]!
}

/**
 * Lazily flushes a pending subtree-range mutation `[dirtyLo, dirtyHi)` on
 * `prepared` in O(subtree + log M) without evicting the plan or rescanning the
 * entire document. Returns `false` if the plan must be evicted and rebuilt.
 */
export function flushPreparedDirty(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
): boolean {
  const lo = prepared.dirtyLo
  const hi = Math.min(prepared.dirtyHi, snap.nodes.length)
  if (hi <= lo) {
    prepared.dirtyLo = 0
    prepared.dirtyHi = 0
    return true
  }
  if (!refreshModeBucket(engine, snap, prepared.mode)) {
    return false
  }
  clearSubCaches(snap, prepared)
  prepared.dirtyLo = 0
  prepared.dirtyHi = 0
  const matchedNodes = prepared.matchedNodes
  if (matchedNodes === null) {
    prepared.firstNode = undefined
    return true
  }
  const exec: SoaExecCtx = { engine, snap, formFlags: prepared.formFlags }
  if (hi === lo + 1) {
    const nowMatches = matchesPreparedAt(exec, prepared.mode, lo)
    patchSingleMatchedNode(snap, prepared, matchedNodes, lo, nowMatches)
  } else {
    patchRangeMatchedNodes(exec, prepared, matchedNodes, lo, hi)
  }
  return true
}
