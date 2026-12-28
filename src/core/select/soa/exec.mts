import {
  countIntersectedBitsets,
  countUnionBitsets,
  scanIntersectedBitsets,
  scanUnionBitsets,
} from '../../cache/soa/bitset/bitset.mts'
import { PLAN_FLAG_MATCHED_SHARED } from '../../cache/soa/evict/evict.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineState } from '../../state/types.mts'
import { pickSmallestBucket, scanHasChildBucket } from './match.mts'
import type { SoaExecCtx } from './match.mts'
import { scanMultiArmBuckets } from './multi.mts'
import type { Arm, ResolvedStep } from './plan/plan.mts'
import { findBestAncestorSpans } from './prepare.mts'
import {
  lowerBound,
  lowerBoundFrom,
  scanAttrPresence1,
  scanBucketRange,
  scanBySpans,
  scanDenseRange,
  scanExactBucket,
  scanSimple1,
} from './scan.mts'
import type { PreparedMode, PreparedSoa } from './select.mts'

const MAX_MATCHED_DENSE_BYTES = 524288
const EMPTY_NODES: Element[] = []
const docExecScratch: SoaExecCtx = {
  engine: null as unknown as EngineState,
  snap: null as unknown as SoaSnapshot,
  formFlags: null,
}
let docExecInUse = false

export function copyNodes(nodes: readonly Element[]): Element[] {
  const len = nodes.length
  return len === 0 ? [] : len === 1 ? [nodes[0]!] : nodes.slice()
}

function runBucketRangeMode(
  exec: SoaExecCtx,
  mode: Extract<PreparedMode, { kind: 'attrOnly' | 'simple1' | 'bucket' }>,
  start: number,
  end: number,
  firstOnly: boolean,
): Element[] | Element | null {
  const { arm, bucket } = mode
  const lo = start === 0 ? 0 : lowerBound(bucket, start)
  const hi =
    end === exec.snap.nodes.length ? bucket.length : lowerBound(bucket, end)
  if (lo >= hi) {
    return firstOnly ? null : []
  }
  const results: Element[] | null = firstOnly ? null : []
  let hit: Element | null
  if (mode.kind === 'attrOnly' && bucket !== mode.attr.dense) {
    hit = scanAttrPresence1(
      exec,
      arm.steps[0]!,
      mode.attr.presenceBits,
      bucket,
      lo,
      hi,
      firstOnly,
      results,
    )
  } else if (mode.kind !== 'bucket') {
    hit = scanSimple1(exec, arm.steps[0]!, bucket, lo, hi, firstOnly, results)
  } else {
    hit = scanBucketRange(exec, arm, bucket, lo, hi, firstOnly, results)
  }
  return firstOnly ? hit : results!
}

function runHasChildMode(
  exec: SoaExecCtx,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array | null,
  start: number,
  end: number,
  firstOnly: boolean,
): Element[] | Element | null {
  const step = arm.steps[0]!
  const branches = step.hasChild?.[0]
  const rel =
    branches && step.hasChild!.length === 1 && branches.length === 1
      ? branches[0]
      : undefined
  if (rel) {
    const witnessStep = rel.steps[rel.steps.length - 1]!
    const witnessBucket = pickSmallestBucket(
      exec.engine,
      exec.snap,
      witnessStep,
    )
    if (
      witnessBucket &&
      (!bucket || witnessBucket.length <= bucket.length * 2)
    ) {
      const lo = start === 0 ? 0 : lowerBound(witnessBucket, start)
      const hi =
        end === exec.snap.nodes.length
          ? witnessBucket.length
          : lowerBound(witnessBucket, end)
      const res = scanHasChildBucket(
        exec,
        step,
        witnessBucket,
        start,
        end,
        lo,
        hi,
        firstOnly,
      )
      if (res !== undefined) {
        return res
      }
    }
  }
  if (!bucket) {
    return scanDenseRange(exec, [arm], start, end, firstOnly)
  }
  return runBucketRangeMode(
    exec,
    { kind: 'bucket', arm, bucket },
    start,
    end,
    firstOnly,
  )
}

function runSpannedMode(
  exec: SoaExecCtx,
  mode: Extract<PreparedMode, { kind: 'spanned' }>,
  start: number,
  end: number,
  firstOnly: boolean,
): Element[] | Element | null {
  if (mode.spansDirty) {
    const nextSpans = findBestAncestorSpans(
      exec.engine,
      exec.snap,
      mode.arm,
      mode.bucket,
    )
    mode.spans = nextSpans ?? [0, exec.snap.nodes.length]
    mode.spansDirty = false
  }
  return scanBySpans(
    exec,
    mode.arm,
    mode.bucket,
    mode.spans,
    start,
    end,
    firstOnly,
  )
}

/**
 * Executes a resolved `PreparedMode` over dense index range `[start, end)`.
 */
export function runSoaMode(
  exec: SoaExecCtx,
  mode: PreparedMode,
  start: number,
  end: number,
  capOne: boolean,
  firstOnly: boolean,
): Element[] | Element | null {
  switch (mode.kind) {
    case 'empty':
      return firstOnly ? null : []
    case 'exact':
      return scanExactBucket(
        exec.snap.nodes,
        mode.bucket,
        start,
        end,
        firstOnly,
        capOne,
      )
    case 'bitset':
      return scanIntersectedBitsets(
        exec.snap.nodes,
        mode.posBitsets,
        mode.negBitsets,
        start,
        end,
        firstOnly,
      )
    case 'bitsetUnion':
      return scanUnionBitsets(
        exec.snap.nodes,
        mode.bitsets,
        start,
        end,
        firstOnly,
      )
    case 'hasChild':
      return runHasChildMode(exec, mode.arm, mode.bucket, start, end, firstOnly)
    case 'spanned':
      return runSpannedMode(exec, mode, start, end, firstOnly)
    case 'attrOnly':
    case 'simple1':
    case 'bucket':
      return runBucketRangeMode(exec, mode, start, end, firstOnly)
    case 'dense':
      return scanDenseRange(exec, [mode.arm], start, end, firstOnly)
    case 'multi': {
      const merged = scanMultiArmBuckets(exec, mode.arms, start, end, firstOnly)
      return merged !== undefined
        ? merged
        : scanDenseRange(exec, mode.arms, start, end, firstOnly)
    }
    default: {
      const exhaustive: never = mode
      return exhaustive
    }
  }
}

/**
 * Zero-allocation count of entries in `bucket` within `[start, end)`.
 */
export function countExactBucket(
  bucket: Int32Array,
  totalNodes: number,
  start: number,
  end: number,
  capOne: boolean,
): number {
  const lo = start === 0 ? 0 : lowerBound(bucket, start)
  const hi =
    end === totalNodes ? bucket.length : lowerBoundFrom(bucket, end, lo)
  const len = hi - lo
  return capOne && len > 1 ? 1 : len
}

/**
 * Zero-allocation count for `empty`, `exact`, and `bitset` modes, returning
 * `-1` when full materialization is required.
 */
export function countModeFast(
  engine: EngineState,
  snap: SoaSnapshot,
  mode: PreparedMode,
  start: number,
  end: number,
  docRooted: boolean,
): number {
  if (mode.kind === 'empty') {
    return 0
  }
  if (mode.kind === 'exact') {
    return countExactBucket(
      mode.bucket,
      snap.nodes.length,
      start,
      end,
      docRooted && mode.pureIdSingle && !engine.Config.IDS_DUPES,
    )
  }
  if (mode.kind === 'bitset') {
    return countIntersectedBitsets(mode.posBitsets, mode.negBitsets, start, end)
  }
  if (mode.kind === 'bitsetUnion') {
    return countUnionBitsets(mode.bitsets, start, end)
  }
  return -1
}

function cacheMatchedResult(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  results: Element[],
): boolean {
  const len = results.length
  if (len === 0) {
    prepared.matchedNodes = EMPTY_NODES
    prepared.firstNode = null
    return true
  }
  prepared.firstNode = results[0]!
  const totalBytes = len * 8
  const maxBytes = Math.min(
    engine.Config.CACHE_BYTES || MAX_MATCHED_DENSE_BYTES,
    MAX_MATCHED_DENSE_BYTES,
  )
  if (totalBytes > maxBytes || snap.matchedDenseBytes + totalBytes > maxBytes) {
    return false
  }
  prepared.matchedNodes = results
  snap.matchedDenseBytes += totalBytes
  return true
}

function evalDocSoaFresh(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  firstOnly: boolean,
): Element[] | Element | null {
  const { mode } = prepared
  if (mode.kind === 'exact') {
    return scanExactBucket(
      snap.nodes,
      mode.bucket,
      0,
      snap.nodes.length,
      firstOnly,
      mode.pureIdSingle && !engine.Config.IDS_DUPES,
    )
  }
  const end = snap.nodes.length
  if (end === 0) {
    return firstOnly ? null : []
  }
  const useScratch = !docExecInUse
  let exec: SoaExecCtx
  if (useScratch) {
    docExecInUse = true
    docExecScratch.engine = engine
    docExecScratch.snap = snap
    docExecScratch.formFlags = prepared.formFlags
    exec = docExecScratch
  } else {
    exec = { engine, snap, formFlags: prepared.formFlags }
  }
  try {
    return runSoaMode(exec, mode, 0, end, false, firstOnly)
  } finally {
    if (useScratch) {
      docExecScratch.engine = null as unknown as EngineState
      docExecScratch.snap = null as unknown as SoaSnapshot
      docExecScratch.formFlags = null
      docExecInUse = false
    }
  }
}

/**
 * Evaluates a document-rooted `PreparedSoa`, consulting and populating
 * `matchedNodes`/`firstNode` caches without double-copying on cache fill.
 */
export function scanDocSoa(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  firstOnly: boolean,
  readonlyView: boolean,
): Element[] | Element | null {
  const { mode, matchedNodes } = prepared
  if (matchedNodes !== null) {
    if (firstOnly) {
      return matchedNodes.length > 0 ? matchedNodes[0]! : null
    }
    if (readonlyView) {
      prepared.flags |= PLAN_FLAG_MATCHED_SHARED
      return matchedNodes
    }
    return copyNodes(matchedNodes)
  }
  if (firstOnly && prepared.firstNode !== undefined) {
    return prepared.firstNode
  }
  if (mode.kind === 'empty') {
    prepared.matchedNodes = EMPTY_NODES
    prepared.firstNode = null
    return firstOnly ? null : readonlyView ? EMPTY_NODES : []
  }
  const out = evalDocSoaFresh(engine, snap, prepared, firstOnly)
  if (firstOnly) {
    prepared.firstNode = out as Element | null
    return out
  }
  const arr = out as Element[]
  const cached = cacheMatchedResult(engine, snap, prepared, arr)
  if (readonlyView) {
    if (prepared.matchedNodes !== null) {
      prepared.flags |= PLAN_FLAG_MATCHED_SHARED
      return prepared.matchedNodes
    }
    return arr
  }
  return cached ? copyNodes(arr) : arr
}
