import {
  applyMutations,
  getNodeDense,
  getSoaSnapshot,
} from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot, SoaStateCell } from '../../cache/soa/snapshot.mts'
import type { AttrIndex } from '../../cache/soa/attr.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import { pickSmallestBucket, scanHasChildBucket } from './match.mts'
import type { SoaExecCtx } from './match.mts'
import { scanMultiArmBuckets } from './multi.mts'
import type { Arm, ResolvedStep } from './plan.mts'
import { buildPreparedSoa } from './prepare.mts'
import {
  lowerBound,
  scanAttrPresence1,
  scanBucketRange,
  scanBySpans,
  scanDenseRange,
  scanExactBucket,
  scanSimple1,
} from './scan.mts'

const RESOLVED_PLAN_LIMIT = 256
const MAX_MATCHED_DENSE_BYTES = 524288

export type PreparedMode =
  | { kind: 'empty' }
  | { kind: 'exact'; bucket: Int32Array; pureIdSingle: boolean }
  | { kind: 'hasChild'; arm: Arm<ResolvedStep>; bucket: Int32Array | null }
  | {
      kind: 'spanned'
      arm: Arm<ResolvedStep>
      bucket: Int32Array
      spans: number[]
    }
  | {
      kind: 'attrOnly'
      arm: Arm<ResolvedStep>
      bucket: Int32Array
      attr: AttrIndex
    }
  | { kind: 'simple1'; arm: Arm<ResolvedStep>; bucket: Int32Array }
  | { kind: 'bucket'; arm: Arm<ResolvedStep>; bucket: Int32Array }
  | { kind: 'dense'; arm: Arm<ResolvedStep> }
  | { kind: 'multi'; arms: Array<Arm<ResolvedStep>> }

export interface PreparedSoa {
  mode: PreparedMode
  formFlags: Uint8Array | null
  matchedDense: Int32Array | null
  matchedNodes: Element[] | null
}

const EMPTY_NODES: Element[] = []
let emptyDense: Int32Array | null = null

function getEmptyDense(): Int32Array {
  return emptyDense || (emptyDense = new Int32Array(0))
}

function copyNodes(nodes: Element[]): Element[] {
  const len = nodes.length
  return len === 0 ? [] : len === 1 ? [nodes[0]!] : nodes.slice()
}

function isSoaEnabled(engine: EngineState): boolean {
  return (
    !engine.Config.LEGACY &&
    engine.HTML_DOCUMENT &&
    !engine.QUIRKS_MODE &&
    !engine.hasExtensions
  )
}

function cacheResolvedPlan(
  snap: SoaSnapshot,
  key: string,
  prepared: PreparedSoa | null,
): void {
  let plans = snap.resolvedPlans as Map<string, PreparedSoa | null> | null
  if (!plans) {
    plans = new snap.MapCtor<string, PreparedSoa | null>()
    snap.resolvedPlans = plans
  } else if (plans.size >= RESOLVED_PLAN_LIMIT) {
    const oldestKey = plans.keys().next().value!
    const oldest = plans.get(oldestKey)
    if (oldest) {
      if (oldest.matchedNodes !== null) {
        snap.matchedDenseBytes -= oldest.matchedNodes.length * 8
      }
      if (oldest.matchedDense !== null) {
        snap.matchedDenseBytes -= oldest.matchedDense.byteLength
      }
    }
    plans.delete(oldestKey)
  }
  plans.set(key, prepared)
  snap.lastPlanSel = key
  snap.lastPlanVal = prepared
}

function getReadySnap(
  engine: EngineState,
  ctx: EngineContext,
  isDoc: boolean,
): SoaSnapshot | undefined {
  if (
    !engine.primordials.MapCtor ||
    !isSoaEnabled(engine) ||
    (!isDoc && ctx.nodeType !== 1)
  ) {
    return undefined
  }
  const doc = isDoc ? (ctx as Document) : ctx.ownerDocument
  return doc ? getSoaSnapshot(engine, doc) : undefined
}

function getPreparedForSnap(
  engine: EngineState,
  snap: SoaSnapshot,
  sel: string,
  docRooted: boolean,
  ctx: EngineContext,
): PreparedSoa | undefined {
  const key = engine.Config.IDS_DUPES ? sel : (docRooted ? '\0' : '\x01') + sel
  let prepared =
    snap.lastPlanSel === key
      ? (snap.lastPlanVal as PreparedSoa | null)
      : (snap.resolvedPlans?.get(key) as PreparedSoa | null | undefined)
  if (prepared === undefined) {
    prepared = buildPreparedSoa(engine, snap, sel, ctx, docRooted)
    if (prepared === undefined) {
      return undefined
    }
    cacheResolvedPlan(snap, key, prepared)
  } else if (snap.lastPlanSel !== key) {
    snap.lastPlanSel = key
    snap.lastPlanVal = prepared
  }
  if (!prepared) {
    return undefined
  }
  if (prepared.formFlags !== null) {
    const doc = docRooted ? (ctx as Document) : ctx.ownerDocument!
    if (doc.designMode === 'on') {
      return undefined
    }
  }
  return prepared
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

function runSoaMode(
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
  const { mode } = prepared
  const needDense =
    mode.kind !== 'empty' &&
    mode.kind !== 'exact' &&
    mode.kind !== 'multi' &&
    mode.arm.steps.length === 1
  if (len === 0) {
    prepared.matchedNodes = EMPTY_NODES
    if (needDense) {
      prepared.matchedDense = getEmptyDense()
    }
    return
  }
  const totalBytes = len * (needDense ? 12 : 8)
  const maxBytes = Math.min(
    engine.Config.CACHE_BYTES || MAX_MATCHED_DENSE_BYTES,
    MAX_MATCHED_DENSE_BYTES,
  )
  if (totalBytes > maxBytes || snap.matchedDenseBytes + totalBytes > maxBytes) {
    return
  }
  prepared.matchedNodes = results.slice()
  if (needDense) {
    const dense = new Int32Array(len)
    for (let i = 0; i < len; i++) {
      dense[i] = getNodeDense(snap, results[i]!)!
    }
    prepared.matchedDense = dense
  }
  snap.matchedDenseBytes += totalBytes
}

function scanDocSoa(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  firstOnly: boolean,
): Element[] | Element | null {
  const { mode, matchedNodes } = prepared
  if (matchedNodes !== null) {
    if (firstOnly) {
      return matchedNodes.length > 0 ? matchedNodes[0]! : null
    }
    return copyNodes(matchedNodes)
  }
  if (mode.kind === 'empty') {
    if (!firstOnly) {
      prepared.matchedNodes = EMPTY_NODES
    }
    return firstOnly ? null : []
  }
  let out: Element[] | Element | null
  if (mode.kind === 'exact') {
    const capOne = mode.pureIdSingle && !engine.Config.IDS_DUPES
    out = scanExactBucket(
      snap.nodes,
      mode.bucket,
      0,
      snap.nodes.length,
      firstOnly,
      capOne,
    )
  } else {
    const end = snap.nodes.length
    if (end === 0) {
      return firstOnly ? null : []
    }
    const exec: SoaExecCtx = { engine, snap, formFlags: prepared.formFlags }
    out = runSoaMode(exec, mode, 0, end, false, firstOnly)
  }
  if (!firstOnly) {
    cacheMatchedResult(engine, snap, prepared, out as Element[])
  }
  return out
}

function scanElemSoa(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  ctx: Element,
  firstOnly: boolean,
): Element[] | Element | null | undefined {
  const rootDense = getNodeDense(snap, ctx)
  if (rootDense === undefined) {
    return undefined
  }
  const { mode, matchedDense } = prepared
  const start = rootDense + 1
  const end = snap.subtreeEnd[rootDense]!
  if (start >= end || mode.kind === 'empty') {
    return firstOnly ? null : []
  }
  if (mode.kind === 'exact') {
    return scanExactBucket(
      snap.nodes,
      mode.bucket,
      start,
      end,
      firstOnly,
      false,
    )
  }
  if (
    matchedDense !== null &&
    mode.kind !== 'multi' &&
    mode.arm.steps.length === 1
  ) {
    return scanExactBucket(
      snap.nodes,
      matchedDense,
      start,
      end,
      firstOnly,
      false,
    )
  }
  const exec: SoaExecCtx = { engine, snap, formFlags: prepared.formFlags }
  return runSoaMode(exec, mode, start, end, false, firstOnly)
}

function scanSoa(
  engine: EngineState,
  sel: string,
  ctx: EngineContext,
  firstOnly: boolean,
): Element[] | Element | null | undefined {
  const isDoc = ctx === engine.doc || ctx.nodeType === 9
  const snap = getReadySnap(engine, ctx, isDoc)
  if (!snap) {
    return undefined
  }
  const prepared = getPreparedForSnap(engine, snap, sel, isDoc, ctx)
  if (!prepared) {
    return undefined
  }
  return isDoc
    ? scanDocSoa(engine, snap, prepared, firstOnly)
    : scanElemSoa(engine, snap, prepared, ctx as Element, firstOnly)
}

function getInlinePrepared(
  engine: EngineState,
  sel: string,
  ctx: EngineContext,
): PreparedSoa | undefined {
  if (
    ctx !== engine.doc ||
    engine.soaLastDoc !== ctx ||
    !isSoaEnabled(engine)
  ) {
    return undefined
  }
  const cell = engine.soaLastState as SoaStateCell | undefined
  if (cell === undefined || cell.current.kind !== 'ready') {
    return undefined
  }
  const records = cell.current.observer.takeRecords()
  if (records.length > 0) {
    applyMutations(cell, records)
    return undefined
  }
  const snap = cell.current.snapshot
  const key = engine.Config.IDS_DUPES ? sel : '\0' + sel
  if (snap.lastPlanSel !== key) {
    return undefined
  }
  const prepared = snap.lastPlanVal as PreparedSoa | null
  return prepared &&
    prepared.matchedNodes !== null &&
    (prepared.formFlags === null || (ctx as Document).designMode !== 'on')
    ? prepared
    : undefined
}

/**
 * Runs a SoA-accelerated `select` query, returning `undefined` to fall back.
 */
export function selectSoa(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): Element[] | undefined {
  const prepared = getInlinePrepared(engine, selector, context)
  if (prepared !== undefined) {
    return copyNodes(prepared.matchedNodes!)
  }
  return scanSoa(engine, selector, context, false) as Element[] | undefined
}

/**
 * Runs a SoA-accelerated `first` query, returning `undefined` to fall back.
 */
export function firstSoa(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): Element | null | undefined {
  const prepared = getInlinePrepared(engine, selector, context)
  if (prepared !== undefined) {
    const nodes = prepared.matchedNodes!
    return nodes.length > 0 ? nodes[0]! : null
  }
  return scanSoa(engine, selector, context, true) as Element | null | undefined
}
