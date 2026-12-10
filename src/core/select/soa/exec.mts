import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineState } from '../../state/types.mts'
import { pickSmallestBucket, scanHasChildBucket } from './match.mts'
import type { SoaExecCtx } from './match.mts'
import { scanMultiArmBuckets } from './multi.mts'
import type { Arm, ResolvedStep } from './plan.mts'
import {
  lowerBound,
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

export function copyNodes(nodes: Element[]): Element[] {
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
      mode.attr.presence,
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
  const childStep = step.hasChild?.[0]
  if (childStep && step.hasChild!.length === 1) {
    const childBucket = pickSmallestBucket(exec.engine, exec.snap, childStep)
    if (childBucket && (!bucket || childBucket.length < bucket.length)) {
      const lo = lowerBound(childBucket, start + 1)
      const hi =
        end === exec.snap.nodes.length
          ? childBucket.length
          : lowerBound(childBucket, end)
      return scanHasChildBucket(
        exec,
        step,
        childBucket,
        start,
        lo,
        hi,
        firstOnly,
      )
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
    case 'hasChild':
      return runHasChildMode(exec, mode.arm, mode.bucket, start, end, firstOnly)
    case 'spanned':
      return scanBySpans(
        exec,
        mode.arm,
        mode.bucket,
        mode.spans,
        start,
        end,
        firstOnly,
      )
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

function cacheMatchedResult(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  results: Element[],
): void {
  const len = results.length
  if (len === 0) {
    prepared.matchedNodes = EMPTY_NODES
    prepared.firstNode = null
    return
  }
  prepared.firstNode = results[0]!
  const totalBytes = len * 8
  const maxBytes = Math.min(
    engine.Config.CACHE_BYTES || MAX_MATCHED_DENSE_BYTES,
    MAX_MATCHED_DENSE_BYTES,
  )
  if (totalBytes > maxBytes || snap.matchedDenseBytes + totalBytes > maxBytes) {
    return
  }
  prepared.matchedNodes = results.slice()
  snap.matchedDenseBytes += totalBytes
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
  const exec: SoaExecCtx = { engine, snap, formFlags: prepared.formFlags }
  return runSoaMode(exec, mode, 0, end, false, firstOnly)
}

/**
 * Evaluates a document-rooted `PreparedSoa`, consulting and populating
 * `matchedNodes`/`firstNode` caches.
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
    return readonlyView ? matchedNodes : copyNodes(matchedNodes)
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
  cacheMatchedResult(engine, snap, prepared, out as Element[])
  return readonlyView && prepared.matchedNodes !== null
    ? prepared.matchedNodes
    : out
}
