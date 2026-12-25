import { getClassBucket, getTagBucket } from '../../../cache/soa/buckets.mts'
import { lowerBoundByEnterKey } from '../../../cache/soa/euler/euler.mts'
import {
  PLAN_FLAG_BUCKET_DIRTY,
  PLAN_FLAG_MATCHED_SHARED,
  PLAN_FLAG_SPANS_NEED_REFRESH,
} from '../../../cache/soa/evict/evict.mts'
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
import { matchesPreparedAt } from './match-at.mts'
export { buildExactMode, computeCombScope } from './dense.mts'
export { matchesPreparedAt } from './match-at.mts'
import { pickSmallestBucket } from '../match.mts'
import type { SoaExecCtx } from '../match.mts'

const EMPTY_NODES: Element[] = []
const EMPTY_INT32 = new Int32Array(0)
const deltaExecScratch: SoaExecCtx = {
  engine: null as unknown as EngineState,
  snap: null as unknown as SoaSnapshot,
  formFlags: null,
}
let deltaExecInUse = false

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
    if (
      (prepared.flags & PLAN_FLAG_MATCHED_SHARED) === 0 &&
      matchedNodes !== EMPTY_NODES
    ) {
      matchedNodes.splice(pos, 0, snap.nodes[d]!)
      prepared.firstNode = matchedNodes[0]!
      snap.matchedDenseBytes += 8
    } else {
      const next = spliceMatchedSingle(matchedNodes, pos, snap.nodes[d]!)
      prepared.matchedNodes = next
      prepared.flags &= ~PLAN_FLAG_MATCHED_SHARED
      prepared.firstNode = next[0]!
      snap.matchedDenseBytes += 8
    }
  } else if (oldLen === 1) {
    prepared.matchedNodes = EMPTY_NODES
    prepared.flags &= ~PLAN_FLAG_MATCHED_SHARED
    prepared.firstNode = null
    snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes - 8)
  } else if (
    (prepared.flags & PLAN_FLAG_MATCHED_SHARED) === 0 &&
    matchedNodes !== EMPTY_NODES
  ) {
    matchedNodes.splice(pos, 1)
    prepared.firstNode = matchedNodes[0]!
    snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes - 8)
  } else {
    const next = spliceMatchedSingle(matchedNodes, pos, null)
    prepared.matchedNodes = next
    prepared.flags &= ~PLAN_FLAG_MATCHED_SHARED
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

function flushDirtyEulerAndRange(
  exec: SoaExecCtx,
  prepared: PreparedSoa,
  eulerSlots: number[] | null,
  lo: number,
  hi: number,
): void {
  const { engine, snap } = exec
  if (eulerSlots !== null) {
    const alive = snap.slotAlive
    for (let i = 0, len = eulerSlots.length; i < len; i++) {
      const slot = eulerSlots[i]!
      if (slot >= 0 && slot < snap.nodes.length) {
        const isAlive = alive === null || alive[slot] === 1
        const nowMatches =
          isAlive && matchesPreparedAt(exec, prepared.mode, slot)
        patchSingleMatchedNode(
          engine,
          snap,
          prepared,
          prepared.matchedNodes!,
          slot,
          nowMatches,
        )
      }
    }
  }
  if (hi === lo + 1) {
    const alive = snap.slotAlive
    const isAlive = alive === null || alive[lo] === 1
    const nowMatches = isAlive && matchesPreparedAt(exec, prepared.mode, lo)
    patchSingleMatchedNode(
      engine,
      snap,
      prepared,
      prepared.matchedNodes!,
      lo,
      nowMatches,
    )
  } else if (hi > lo) {
    patchRangeMatchedNodes(exec, prepared, prepared.matchedNodes!, lo, hi)
  }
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
  const eulerSlots = prepared.dirtyEulerSlots
  if (
    tailCut < 0 &&
    hi <= lo &&
    eulerSlots === null &&
    (prepared.flags & PLAN_FLAG_BUCKET_DIRTY) === 0
  ) {
    prepared.dirtyLo = 0
    prepared.dirtyHi = 0
    prepared.flags &= ~PLAN_FLAG_SPANS_NEED_REFRESH
    return true
  }
  if (
    !refreshModeBucket(
      engine,
      snap,
      prepared.mode,
      (prepared.flags & PLAN_FLAG_SPANS_NEED_REFRESH) !== 0,
    )
  ) {
    return false
  }
  clearSubCaches(snap, prepared)
  prepared.dirtyTailCut = -1
  prepared.dirtyLo = 0
  prepared.dirtyHi = 0
  prepared.dirtyEulerSlots = null
  prepared.flags &= ~(PLAN_FLAG_BUCKET_DIRTY | PLAN_FLAG_SPANS_NEED_REFRESH)
  if (tailCut >= 0) {
    applyTailCut(snap, prepared, tailCut)
  }
  if (hi <= lo && eulerSlots === null) {
    return true
  }
  if (prepared.matchedNodes === null) {
    prepared.firstNode = undefined
    return true
  }
  const useScratch = !deltaExecInUse
  const exec: SoaExecCtx = useScratch
    ? ((deltaExecInUse = true),
      (deltaExecScratch.engine = engine),
      (deltaExecScratch.snap = snap),
      (deltaExecScratch.formFlags = prepared.formFlags),
      deltaExecScratch)
    : { engine, snap, formFlags: prepared.formFlags }
  try {
    flushDirtyEulerAndRange(exec, prepared, eulerSlots, lo, hi)
  } finally {
    if (useScratch) {
      deltaExecScratch.engine = null as unknown as EngineState
      deltaExecScratch.snap = null as unknown as SoaSnapshot
      deltaExecScratch.formFlags = null
      deltaExecInUse = false
    }
  }
  return true
}
