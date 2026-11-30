import {
  computeAncestorSpans,
  getSoaSnapshot,
} from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import { getAttrIndex } from '../../cache/soa/attr.mts'
import type { AttrIndex } from '../../cache/soa/attr.mts'
import { getFormFlags } from '../../cache/soa/form.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import {
  isAttrOnlyStep,
  isExactBucketStep,
  isSimpleStep,
  pickSmallestBucket,
  scanHasChildBucket,
} from './match.mts'
import type { SoaExecCtx } from './match.mts'
import { scanMultiArmBuckets } from './multi.mts'
import { getEligiblePlan, resolveActiveArms } from './plan.mts'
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

const ANCESTOR_SPAN_LIMIT = 128
const RESOLVED_PLAN_LIMIT = 256

interface PreparedSoa {
  arms: Array<Arm<ResolvedStep>>
  formFlags: Uint8Array | null
  bucket: Int32Array | null
  matchedDense: Int32Array | null
  exact: boolean
  pureIdSingle: boolean
  spans: number[] | null
  singleSimple: boolean
  attrOnly: AttrIndex | null
}

function findBestAncestorSpans(
  engine: EngineState,
  snap: SoaSnapshot,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
): number[] | null {
  const { steps, combs } = arm
  if (steps.length <= 1 || bucket.length === 0) {
    return null
  }
  let bestAnc: Int32Array | null = null
  for (let j = steps.length - 2; j >= 0; j--) {
    if (combs[j]! <= 1) {
      const cand = pickSmallestBucket(engine, snap, steps[j]!)
      if (
        cand &&
        cand.length <= ANCESTOR_SPAN_LIMIT &&
        (!bestAnc || cand.length < bestAnc.length)
      ) {
        bestAnc = cand
        if (bestAnc.length === 0) {
          break
        }
      }
    }
  }
  if (!bestAnc) {
    return null
  }
  const { spans, total } = computeAncestorSpans(
    snap,
    bestAnc,
    0,
    snap.nodes.length,
  )
  return total < bucket.length ? spans : null
}

function buildSingleArmPrepared(
  engine: EngineState,
  snap: SoaSnapshot,
  arm: Arm<ResolvedStep>,
  formFlags: Uint8Array | null,
  ctx: EngineContext,
): PreparedSoa {
  const { steps } = arm
  const lastStep = steps[steps.length - 1]!
  const bucket = pickSmallestBucket(engine, snap, lastStep)
  const single = steps.length === 1
  const exact = single && bucket !== null && isExactBucketStep(lastStep)
  const pureIdSingle = exact && lastStep.idId > 0
  const capOne = pureIdSingle && !engine.Config.IDS_DUPES && ctx.nodeType === 9
  const matchedDense = exact && !capOne ? bucket : null
  const singleSimple = single && isSimpleStep(lastStep)
  const attrOnly =
    single && isAttrOnlyStep(lastStep)
      ? getAttrIndex(engine, snap, lastStep.attrPreds![0]!.name)
      : null
  const spans =
    bucket !== null && !exact
      ? findBestAncestorSpans(engine, snap, arm, bucket)
      : null
  return {
    arms: [arm],
    formFlags,
    bucket,
    matchedDense,
    exact,
    pureIdSingle,
    spans,
    singleSimple,
    attrOnly,
  }
}

function buildPreparedSoa(
  engine: EngineState,
  snap: SoaSnapshot,
  sel: string,
  ctx: EngineContext,
): PreparedSoa | null | undefined {
  const plan = getEligiblePlan(engine, sel, ctx)
  if (!plan) {
    return null
  }
  const formFlags = plan.usesForm ? getFormFlags(engine, snap) : null
  if (plan.usesForm && !formFlags) {
    return undefined
  }
  const arms = resolveActiveArms(engine, plan, snap)
  if (arms.length === 1) {
    return buildSingleArmPrepared(engine, snap, arms[0]!, formFlags, ctx)
  }
  return {
    arms,
    formFlags,
    bucket: null,
    matchedDense: arms.length === 0 ? new Int32Array(0) : null,
    exact: false,
    pureIdSingle: false,
    spans: null,
    singleSimple: false,
    attrOnly: null,
  }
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
    plans.delete(plans.keys().next().value!)
  }
  plans.set(key, prepared)
  snap.lastPlanSel = key
  snap.lastPlanVal = prepared
}

function getReadySnap(
  engine: EngineState,
  ctx: EngineContext,
): SoaSnapshot | undefined {
  const { nodeType } = ctx
  if (
    !engine.primordials.MapCtor ||
    engine.Config.LEGACY ||
    !engine.HTML_DOCUMENT ||
    engine.QUIRKS_MODE ||
    engine.hasExtensions ||
    (nodeType !== 9 && nodeType !== 1)
  ) {
    return undefined
  }
  const doc = nodeType === 9 ? (ctx as Document) : ctx.ownerDocument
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
    prepared = buildPreparedSoa(engine, snap, sel, ctx)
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

function tryScanHasChildBucket(
  ctx: SoaExecCtx,
  prepared: PreparedSoa,
  start: number,
  end: number,
  firstOnly: boolean,
): Element[] | Element | null | undefined {
  const step = prepared.arms[0]!.steps[0]!
  const childStep = step.hasChild?.[0]
  if (!childStep || step.hasChild!.length !== 1) {
    return undefined
  }
  const childBucket = pickSmallestBucket(ctx.engine, ctx.snap, childStep)
  const { bucket } = prepared
  if (!childBucket || (bucket && childBucket.length >= bucket.length)) {
    return undefined
  }
  const lo = lowerBound(childBucket, start + 1)
  const hi =
    end === ctx.snap.nodes.length
      ? childBucket.length
      : lowerBound(childBucket, end)
  return scanHasChildBucket(ctx, step, childBucket, start, lo, hi, firstOnly)
}

function scanSingleRange(
  exec: SoaExecCtx,
  prepared: PreparedSoa,
  start: number,
  end: number,
  firstOnly: boolean,
): Element[] | Element | null {
  const arm = prepared.arms[0]!
  const bucket = prepared.bucket!
  const lo = start === 0 ? 0 : lowerBound(bucket, start)
  const hi =
    end === exec.snap.nodes.length ? bucket.length : lowerBound(bucket, end)
  const results: Element[] | null = firstOnly ? null : []
  if (lo >= hi) {
    return firstOnly ? null : results!
  }
  const { attrOnly } = prepared
  let hit: Element | null
  if (attrOnly !== null && bucket !== attrOnly.dense) {
    hit = scanAttrPresence1(
      exec,
      arm.steps[0]!,
      attrOnly.presence,
      bucket,
      lo,
      hi,
      firstOnly,
      results,
    )
  } else if (prepared.singleSimple || attrOnly !== null) {
    hit = scanSimple1(exec, arm.steps[0]!, bucket, lo, hi, firstOnly, results)
  } else {
    hit = scanBucketRange(exec, arm, bucket, lo, hi, firstOnly, results)
  }
  return firstOnly ? hit : results!
}

function scanSingleArm(
  exec: SoaExecCtx,
  prepared: PreparedSoa,
  start: number,
  end: number,
  capOne: boolean,
  firstOnly: boolean,
): Element[] | Element | null {
  const arm = prepared.arms[0]!
  const { bucket } = prepared
  if (arm.steps.length === 1 && arm.steps[0]!.hasChild !== null) {
    const hasHit = tryScanHasChildBucket(exec, prepared, start, end, firstOnly)
    if (hasHit !== undefined) {
      return hasHit
    }
  }
  if (!bucket) {
    return scanDenseRange(exec, prepared.arms, start, end, firstOnly)
  }
  if (bucket.length === 0) {
    return firstOnly ? null : []
  }
  if (prepared.exact) {
    return scanExactBucket(
      exec.snap.nodes,
      bucket,
      start,
      end,
      firstOnly,
      capOne,
    )
  }
  if (prepared.spans !== null) {
    return scanBySpans(exec, arm, bucket, prepared.spans, start, end, firstOnly)
  }
  return scanSingleRange(exec, prepared, start, end, firstOnly)
}

function materializeDense(
  nodes: Element[],
  dense: Int32Array,
  firstOnly: boolean,
): Element[] | Element | null {
  const len = dense.length
  if (firstOnly) {
    return len > 0 ? nodes[dense[0]!]! : null
  }
  if (len === 0) {
    return []
  }
  if (len === 1) {
    return [nodes[dense[0]!]!]
  }
  // oxlint-disable-next-line unicorn/no-new-array -- pre-sized dense result array
  const out = new Array<Element>(len)
  for (let i = 0; i < len; i++) {
    out[i] = nodes[dense[i]!]!
  }
  return out
}

function cacheMatchedDense(
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  results: Element[],
): void {
  const len = results.length
  const dense = new Int32Array(len)
  const { nodeToDense } = snap
  for (let i = 0; i < len; i++) {
    dense[i] = nodeToDense.get(results[i]!)!
  }
  prepared.matchedDense = dense
}

function runSoaArms(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  start: number,
  end: number,
  capOne: boolean,
  firstOnly: boolean,
): Element[] | Element | null {
  const exec: SoaExecCtx = { engine, snap, formFlags: prepared.formFlags }
  const { arms } = prepared
  if (arms.length === 1) {
    return scanSingleArm(exec, prepared, start, end, capOne, firstOnly)
  }
  const merged = scanMultiArmBuckets(exec, arms, start, end, firstOnly)
  return merged !== undefined
    ? merged
    : scanDenseRange(exec, arms, start, end, firstOnly)
}

function scanDocSoa(
  engine: EngineState,
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  firstOnly: boolean,
): Element[] | Element | null {
  const { matchedDense } = prepared
  if (matchedDense !== null) {
    return materializeDense(snap.nodes, matchedDense, firstOnly)
  }
  const end = snap.nodes.length
  if (end === 0) {
    if (!firstOnly) {
      prepared.matchedDense = new Int32Array(0)
      return []
    }
    return null
  }
  const out = runSoaArms(
    engine,
    snap,
    prepared,
    0,
    end,
    prepared.pureIdSingle && !engine.Config.IDS_DUPES,
    firstOnly,
  )
  if (!firstOnly) {
    cacheMatchedDense(snap, prepared, out as Element[])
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
  const rootDense = snap.nodeToDense.get(ctx)
  if (rootDense === undefined) {
    return undefined
  }
  const start = rootDense + 1
  const end = snap.subtreeEnd[rootDense]!
  const { arms, matchedDense } = prepared
  if (start >= end || arms.length === 0) {
    return firstOnly ? null : []
  }
  if (
    matchedDense !== null &&
    arms.length === 1 &&
    arms[0]!.steps.length === 1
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
  return runSoaArms(engine, snap, prepared, start, end, false, firstOnly)
}

function scanSoa(
  engine: EngineState,
  sel: string,
  ctx: EngineContext,
  firstOnly: boolean,
): Element[] | Element | null | undefined {
  const snap = getReadySnap(engine, ctx)
  if (!snap) {
    return undefined
  }
  const docRooted = ctx.nodeType === 9
  const prepared = getPreparedForSnap(engine, snap, sel, docRooted, ctx)
  if (!prepared) {
    return undefined
  }
  return docRooted
    ? scanDocSoa(engine, snap, prepared, firstOnly)
    : scanElemSoa(engine, snap, prepared, ctx as Element, firstOnly)
}

/**
 * Runs a SoA-accelerated `select` query, returning `undefined` to fall back.
 */
export function selectSoa(
  engine: EngineState,
  selector: string,
  context: EngineContext,
): Element[] | undefined {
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
  return scanSoa(engine, selector, context, true) as Element | null | undefined
}
