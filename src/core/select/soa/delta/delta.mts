import {
  getClassBucket,
  getTagBucket,
  hasOverflowClass,
  MAX_CLASS_BITS,
  MAX_CLASS_BITS_TOTAL,
} from '../../../cache/soa/buckets.mts'
import { lowerBoundByEnterKey } from '../../../cache/soa/euler/euler.mts'
import { getNodeDense } from '../../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../../cache/soa/snapshot.mts'
import type { EngineState } from '../../../state/types.mts'
import type { PreparedMode, PreparedSoa } from '../cache.mts'
import {
  ensureDeltaMatchedDense,
  lowerBoundInt32From,
  spliceDenseRange,
  spliceDenseSingle,
} from './dense.mts'
import {
  applyMatchedRangeUpdate,
  applyTailCut,
  patchRangeExactNodes,
  patchSingleExactNode,
  spliceMatchedSingle,
  tryPureTailAppend,
} from './exact.mts'
export { buildExactMode, computeCombScope } from './dense.mts'
import { matchesArm, pickSmallestBucket } from '../match.mts'
import type { SoaExecCtx } from '../match.mts'
import type { Arm, ResolvedStep } from '../plan/plan.mts'

const EMPTY_NODES: Element[] = []
const EMPTY_INT32 = new Int32Array(0)

function clearSubCaches(snap: SoaSnapshot, prepared: PreparedSoa): void {
  let freed = 0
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

function refreshExactModeBucket(
  snap: SoaSnapshot,
  mode: Extract<PreparedMode, { kind: 'exact' }>,
): boolean {
  if (mode.srcTagId !== undefined) {
    mode.bucket = getTagBucket(snap, mode.srcTagId) ?? EMPTY_INT32
    return true
  }
  if (mode.srcClassId !== undefined) {
    mode.bucket = getClassBucket(snap, mode.srcClassId) ?? EMPTY_INT32
    return true
  }
  if (mode.srcAttrIdx !== undefined) {
    mode.bucket =
      mode.srcAttrExact !== undefined
        ? (mode.srcAttrIdx.byExact?.get(mode.srcAttrExact) ?? EMPTY_INT32)
        : mode.srcAttrIdx.dense
  }
  return true
}

function refreshArmBucket(
  engine: EngineState,
  snap: SoaSnapshot,
  mode: Extract<
    PreparedMode,
    { kind: 'simple1' | 'attrOnly' | 'bucket' | 'spanned' }
  >,
  spansNeedRefresh: boolean,
): boolean {
  const lastStep = mode.arm.steps[mode.arm.steps.length - 1]!
  const stripped = lastStep.strippedAttrPred
  if (stripped !== undefined) {
    mode.bucket = stripped.attrIdx.byExact?.get(stripped.value) ?? EMPTY_INT32
  } else {
    const next = pickSmallestBucket(engine, snap, lastStep)
    if (next === null) {
      return false
    }
    mode.bucket = next
  }
  if (mode.kind === 'spanned' && spansNeedRefresh) {
    mode.spansDirty = true
  }
  return true
}

function refreshModeBucket(
  engine: EngineState,
  snap: SoaSnapshot,
  mode: PreparedMode,
  spansNeedRefresh: boolean,
): boolean {
  switch (mode.kind) {
    case 'exact':
      return refreshExactModeBucket(snap, mode)
    case 'simple1':
    case 'attrOnly':
    case 'bucket':
    case 'spanned':
      return refreshArmBucket(engine, snap, mode, spansNeedRefresh)
    case 'hasChild': {
      mode.bucket = pickSmallestBucket(engine, snap, mode.arm.steps[0]!)
      return true
    }
    case 'bitset':
    case 'bitsetUnion':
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
    if (mode.srcAttrExact !== undefined) {
      return attrIdx.valuesByDense?.[d] === mode.srcAttrExact
    }
    return attrIdx.presence[d] === 1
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

function lowerBoundNodesFrom(
  snap: SoaSnapshot,
  nodes: Element[],
  targetDense: number,
  startLo: number,
): number {
  const enterKey = snap.enterKey
  let lo = startLo
  let hi = nodes.length
  if (enterKey !== null) {
    const targetKey = enterKey[targetDense]!
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const d = getNodeDense(snap, nodes[mid]!)!
      if (enterKey[d]! < targetKey) {
        lo = mid + 1
      } else {
        hi = mid
      }
    }
    return lo
  }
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

function findSingleInsertPos(
  snap: SoaSnapshot,
  matchedNodes: Element[],
  dense: Int32Array | null,
  d: number,
): number {
  if (dense === null) {
    return lowerBoundNodesFrom(snap, matchedNodes, d, 0)
  }
  const enterKey = snap.enterKey
  return enterKey !== null
    ? lowerBoundByEnterKey(dense, enterKey, enterKey[d]!, false)
    : lowerBoundInt32From(dense, d, 0)
}

function patchSingleMatchedNode(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  matchedNodes: Element[],
  d: number,
  nowMatches: boolean,
): void {
  if (
    prepared.mode.kind === 'exact' &&
    !prepared.mode.pureIdSingle &&
    patchSingleExactNode(
      snap,
      prepared,
      matchedNodes,
      prepared.mode.bucket,
      d,
      nowMatches,
    )
  ) {
    return
  }
  const oldLen = matchedNodes.length
  const dense = ensureDeltaMatchedDense(engine, snap, prepared, matchedNodes)
  const pos = findSingleInsertPos(snap, matchedNodes, dense, d)
  const wasPresent =
    pos < oldLen &&
    (dense !== null
      ? dense[pos] === d
      : getNodeDense(snap, matchedNodes[pos]!) === d)
  if (nowMatches === wasPresent) {
    return
  }
  if (nowMatches) {
    const next = spliceMatchedSingle(matchedNodes, pos, snap.nodes[d]!)
    prepared.matchedNodes = next
    prepared.matchedNodesShared = false
    prepared.firstNode = next[0]!
    snap.matchedDenseBytes += 8
  } else if (oldLen === 1) {
    prepared.matchedNodes = EMPTY_NODES
    prepared.matchedNodesShared = false
    prepared.firstNode = null
    snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes - 8)
  } else {
    const next = spliceMatchedSingle(matchedNodes, pos, null)
    prepared.matchedNodes = next
    prepared.matchedNodesShared = false
    prepared.firstNode = next[0]!
    snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes - 8)
  }
  if (dense !== null) {
    spliceDenseSingle(snap, prepared, dense, pos, d, nowMatches)
  }
}

function rangeMatchesIdentical(
  matchedNodes: Element[],
  idxLo: number,
  delta: Element[],
): boolean {
  for (let i = 0, len = delta.length; i < len; i++) {
    if (matchedNodes[idxLo + i] !== delta[i]) {
      return false
    }
  }
  return true
}

function patchRangeMatchedNodes(
  exec: SoaExecCtx,
  prepared: PreparedSoa,
  matchedNodes: Element[],
  lo: number,
  hi: number,
): void {
  const { engine, snap } = exec
  const { mode } = prepared
  if (
    mode.kind === 'exact' &&
    !mode.pureIdSingle &&
    snap.isDenseOrdered &&
    patchRangeExactNodes(snap, prepared, matchedNodes, mode.bucket, lo, hi)
  ) {
    return
  }
  const { nodes } = snap
  const delta: Element[] = []
  const deltaDense: number[] = []
  for (let d = lo; d < hi; d++) {
    if (matchesPreparedAt(exec, mode, d)) {
      delta[delta.length] = nodes[d]!
      deltaDense[deltaDense.length] = d
    }
  }
  if (tryPureTailAppend(snap, prepared, matchedNodes, lo, delta, deltaDense)) {
    return
  }
  const oldLen = matchedNodes.length
  const deltaLen = delta.length
  const dense = ensureDeltaMatchedDense(engine, snap, prepared, matchedNodes)
  const idxLo =
    dense !== null
      ? lowerBoundInt32From(dense, lo, 0)
      : lowerBoundNodesFrom(snap, matchedNodes, lo, 0)
  const idxHi =
    dense !== null
      ? lowerBoundInt32From(dense, hi, idxLo)
      : lowerBoundNodesFrom(snap, matchedNodes, hi, idxLo)
  const removedCount = idxHi - idxLo
  if (
    removedCount === deltaLen &&
    rangeMatchesIdentical(matchedNodes, idxLo, delta)
  ) {
    return
  }
  const newLen = oldLen - removedCount + deltaLen
  snap.matchedDenseBytes = Math.max(
    0,
    snap.matchedDenseBytes + (newLen - oldLen) * 8,
  )
  if (dense !== null) {
    spliceDenseRange(snap, prepared, dense, idxLo, idxHi, deltaDense)
  }
  applyMatchedRangeUpdate(
    prepared,
    matchedNodes,
    idxLo,
    idxHi,
    oldLen,
    newLen,
    delta,
  )
}

/**
 * Lazily flushes pending tail cuts, bucket refreshes, and subtree-range
 * mutations `[dirtyLo, dirtyHi)` on `prepared` in O(subtree + log M) without
 * evicting the plan or rescanning the entire document. Returns `false` if the
 * plan must be evicted and rebuilt.
 */
export function flushPreparedDirty(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
): boolean {
  const tailCut = prepared.dirtyTailCut
  const lo = prepared.dirtyLo
  const hi = Math.min(prepared.dirtyHi, snap.nodes.length)
  const bucketDirty = prepared.bucketDirty
  const spansNeedRefresh = prepared.spansNeedRefresh
  if (tailCut < 0 && hi <= lo && !bucketDirty) {
    prepared.dirtyLo = 0
    prepared.dirtyHi = 0
    prepared.spansNeedRefresh = false
    return true
  }
  if (!refreshModeBucket(engine, snap, prepared.mode, spansNeedRefresh)) {
    return false
  }
  clearSubCaches(snap, prepared)
  prepared.dirtyTailCut = -1
  prepared.dirtyLo = 0
  prepared.dirtyHi = 0
  prepared.bucketDirty = false
  prepared.spansNeedRefresh = false
  if (tailCut >= 0) {
    applyTailCut(snap, prepared, tailCut)
  }
  if (hi <= lo) {
    return true
  }
  const matchedNodes = prepared.matchedNodes
  if (matchedNodes === null) {
    prepared.firstNode = undefined
    return true
  }
  const exec: SoaExecCtx = { engine, snap, formFlags: prepared.formFlags }
  if (hi === lo + 1) {
    const nowMatches = matchesPreparedAt(exec, prepared.mode, lo)
    patchSingleMatchedNode(engine, snap, prepared, matchedNodes, lo, nowMatches)
  } else {
    patchRangeMatchedNodes(exec, prepared, matchedNodes, lo, hi)
  }
  return true
}
