import { getAttrIndex } from '../../cache/soa/attr.mts'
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
    return { kind: 'dense', arm }
  }
  if (single && isExactBucketStep(lastStep)) {
    return { kind: 'exact', bucket, pureIdSingle: lastStep.idId > 0 }
  }
  const spans = findBestAncestorSpans(engine, snap, arm, bucket)
  if (spans !== null) {
    return { kind: 'spanned', arm, bucket, spans }
  }
  if (single && isAttrOnlyStep(lastStep)) {
    const attr = getAttrIndex(engine, snap, lastStep.attrPreds![0]!.name)
    return { kind: 'attrOnly', arm, bucket, attr }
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
  const formFlags = plan.usesForm ? getFormFlags(engine, snap) : null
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
    mode = { kind: 'multi', arms }
  }
  return {
    mode,
    formFlags,
    matchedDense: null,
    matchedNodes: null,
    lastElemCtx: null,
    lastElemNodes: null,
    elemCache: null,
  }
}
