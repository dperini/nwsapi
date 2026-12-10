import { getAttrExactBucket } from '../../cache/soa/attr.mts'
import { ensureAncestorBlooms } from '../../cache/soa/bloom.mts'
import { getFormFlags } from '../../cache/soa/form.mts'
import { computeAncestorSpans } from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import {
  isAttrOnlyStep,
  isExactBucketStep,
  isSimpleStep,
  pickSmallestBucket,
} from './match.mts'
import { getEligiblePlan, resolveActiveArms } from './plan.mts'
import type { Arm, ResolvedStep } from './plan.mts'
import type { PreparedMode, PreparedSoa } from './select.mts'

const ANCESTOR_SPAN_LIMIT = 128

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

/**
 * Strips a redundant exact-attribute predicate when `bucket` was already
 * produced by that exact attribute's `byExact` posting list, avoiding a
 * duplicate per-node value comparison during the scan.
 */
function stripSatisfiedExactAttr(
  engine: EngineState,
  snap: SoaSnapshot,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
): void {
  const lastStep = arm.steps[arm.steps.length - 1]!
  const preds = lastStep.attrPreds
  if (!preds || preds.length === 0) {
    return
  }
  for (let i = 0, len = preds.length; i < len; i++) {
    const p = preds[i]!
    if (p.op === '=' && !p.htmlCI) {
      const exact = getAttrExactBucket(engine, snap, p.name, p.value)
      if (exact === bucket) {
        if (len === 1) {
          lastStep.attrPreds = null
        } else {
          lastStep.attrPreds = preds.filter((_, idx) => idx !== i)
        }
        return
      }
    }
  }
}

function ensureArmBloom(snap: SoaSnapshot, arm: Arm<ResolvedStep>): void {
  if ((arm.ancestorBloomLo ?? 0) !== 0 || (arm.ancestorBloomHi ?? 0) !== 0) {
    ensureAncestorBlooms(snap)
  }
}

function buildSingleArmMode(
  engine: EngineState,
  snap: SoaSnapshot,
  arm: Arm<ResolvedStep>,
): PreparedMode {
  const { steps } = arm
  const lastStep = steps[steps.length - 1]!
  const bucket = pickSmallestBucket(engine, snap, lastStep)
  if (bucket !== null && bucket.length === 0) {
    return { kind: 'empty' }
  }
  const single = steps.length === 1
  if (single && lastStep.hasChild !== null) {
    return { kind: 'hasChild', arm, bucket }
  }
  if (!bucket) {
    ensureArmBloom(snap, arm)
    return { kind: 'dense', arm }
  }
  if (single && isExactBucketStep(lastStep)) {
    return { kind: 'exact', bucket, pureIdSingle: lastStep.idId > 0 }
  }
  stripSatisfiedExactAttr(engine, snap, arm, bucket)
  const spans = findBestAncestorSpans(engine, snap, arm, bucket)
  ensureArmBloom(snap, arm)
  if (spans !== null) {
    return { kind: 'spanned', arm, bucket, spans }
  }
  if (single && isAttrOnlyStep(lastStep)) {
    return {
      kind: 'attrOnly',
      arm,
      bucket,
      attr: lastStep.attrPreds![0]!.attrIdx,
    }
  }
  return single && isSimpleStep(lastStep)
    ? { kind: 'simple1', arm, bucket }
    : { kind: 'bucket', arm, bucket }
}

/**
 * Resolves a selector against `snap` and constructs a `PreparedSoa` execution
 * plan.
 */
export function buildPreparedSoa(
  engine: EngineState,
  snap: SoaSnapshot,
  sel: string,
  ctx: EngineContext,
  isDoc: boolean,
): PreparedSoa | null | undefined {
  const plan = getEligiblePlan(engine, sel, ctx, isDoc)
  if (!plan) {
    return null
  }
  const formFlags = plan.usesForm
    ? getFormFlags(engine, snap, plan.usesEditable)
    : null
  if (plan.usesForm && !formFlags) {
    return undefined
  }
  const arms = resolveActiveArms(engine, plan, snap)
  let mode: PreparedMode
  if (arms.length === 0) {
    mode = { kind: 'empty' }
  } else if (arms.length === 1) {
    mode = buildSingleArmMode(engine, snap, arms[0]!)
  } else {
    for (let i = 0, len = arms.length; i < len; i++) {
      const a = arms[i]!
      if ((a.ancestorBloomLo ?? 0) !== 0 || (a.ancestorBloomHi ?? 0) !== 0) {
        ensureAncestorBlooms(snap)
        break
      }
    }
    mode = { kind: 'multi', arms }
  }
  return {
    mode,
    formFlags,
    matchedDense: null,
    matchedNodes: null,
    firstNode: undefined,
    lastElemCtx: null,
    lastElemNodes: null,
    elemCache: null,
  }
}
