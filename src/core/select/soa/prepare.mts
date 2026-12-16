import {
  getAttrExactBitset,
  getAttrPresenceBitset,
} from '../../cache/soa/attr/attr.mts'
import { getClassBitset, getTagBitset } from '../../cache/soa/bitset/bitset.mts'
import { ensureAncestorBlooms } from '../../cache/soa/bloom.mts'
import { MAX_CLASS_BITS } from '../../cache/soa/buckets.mts'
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
import { getEligiblePlan, resolveActiveArms } from './plan/plan.mts'
import type { Arm, ResolvedStep } from './plan/plan.mts'
import { computePlanDeps } from './plan/deps.mts'
import type { PreparedMode, PreparedSoa } from './select.mts'
import { buildExactMode, computeCombScope } from './delta/delta.mts'

const ANCESTOR_SPAN_LIMIT = 128

function hasEmptyNonRightmostStep(
  engine: EngineState,
  snap: SoaSnapshot,
  arm: Arm<ResolvedStep>,
): boolean {
  const { steps } = arm
  for (let j = steps.length - 2; j >= 0; j--) {
    const cand = pickSmallestBucket(engine, snap, steps[j]!)
    if (cand !== null && cand.length === 0) {
      return true
    }
  }
  return false
}

export function findBestAncestorSpans(
  engine: EngineState,
  snap: SoaSnapshot,
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
): number[] | null {
  if (!snap.isDenseOrdered) {
    return null
  }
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
 * produced by that exact attribute's `byExact` posting list (reusing the
 * already-built `p.attrIdx.byExact` map without re-calling
 * `getAttrExactBucket`).
 */
function stripSatisfiedExactAttr(
  arm: Arm<ResolvedStep>,
  bucket: Int32Array,
): boolean {
  const lastStep = arm.steps[arm.steps.length - 1]!
  const preds = lastStep.attrPreds
  if (!preds || preds.length === 0) {
    return false
  }
  for (let i = 0, len = preds.length; i < len; i++) {
    const p = preds[i]!
    if (p.op === '=' && !p.htmlCI && !p.forceCI) {
      const exact = p.attrIdx.byExact?.get(p.value)
      if (exact === bucket) {
        lastStep.strippedAttrPred = p
        if (len === 1) {
          lastStep.attrPreds = null
        } else {
          const nextPreds: typeof preds = []
          for (let j = 0; j < len; j++) {
            if (j !== i) {
              nextPreds[nextPreds.length] = preds[j]!
            }
          }
          lastStep.attrPreds = nextPreds
        }
        return true
      }
    }
  }
  return false
}

function pushClassBitsets(
  snap: SoaSnapshot,
  mask: number,
  baseCid: number,
  out: Uint32Array[],
  requireAll: boolean,
): boolean {
  let bits = mask
  while (bits !== 0) {
    const lsb = bits & -bits
    const bs = getClassBitset(snap, baseCid + (31 - Math.clz32(lsb)))
    if (bs) {
      out[out.length] = bs
    } else if (requireAll) {
      return false
    }
    bits ^= lsb
  }
  return true
}

function collectBitsetPos(
  engine: EngineState,
  snap: SoaSnapshot,
  step: ResolvedStep,
): Uint32Array[] | 'empty' | null {
  const pos: Uint32Array[] = []
  if (step.tagId > 0) {
    const bs = getTagBitset(snap, step.tagId)
    if (!bs) {
      return 'empty'
    }
    pos[pos.length] = bs
  }
  if (
    !pushClassBitsets(snap, step.posMask, 0, pos, true) ||
    !pushClassBitsets(snap, step.posMaskHi, MAX_CLASS_BITS, pos, true)
  ) {
    return 'empty'
  }
  const preds = step.attrPreds
  if (preds !== null) {
    for (let i = 0, len = preds.length; i < len; i++) {
      const p = preds[i]!
      if (p.op === '') {
        pos[pos.length] = getAttrPresenceBitset(snap, p.attrIdx)
      } else if (p.op === '=' && !p.htmlCI && !p.forceCI) {
        const bs = getAttrExactBitset(engine, snap, p.name, p.value)
        if (!bs) {
          return 'empty'
        }
        pos[pos.length] = bs
      } else {
        return null
      }
    }
  }
  return pos.length > 0 ? pos : null
}

function collectBitsetNeg(
  snap: SoaSnapshot,
  step: ResolvedStep,
): Uint32Array[] | null {
  const neg: Uint32Array[] = []
  pushClassBitsets(snap, step.negMask, 0, neg, false)
  pushClassBitsets(snap, step.negMaskHi, MAX_CLASS_BITS, neg, false)
  const negAttrs = step.negAttrIdxs
  if (negAttrs !== null) {
    for (let i = 0, len = negAttrs.length; i < len; i++) {
      neg[neg.length] = getAttrPresenceBitset(snap, negAttrs[i]!)
    }
  }
  return neg.length > 0 ? neg : null
}

function isBitsetEligibleStep(step: ResolvedStep): boolean {
  return (
    step.idId === 0 &&
    step.negTagIds === null &&
    step.negIdIds === null &&
    step.extraPosTables === null &&
    step.extraNegTables === null &&
    step.negAttrPreds === null &&
    step.pos === null &&
    step.hasChild === null &&
    step.formMask === 0 &&
    step.negFormMask === 0 &&
    !step.isRoot &&
    !step.isLink
  )
}

function tryBuildBitsetMode(
  engine: EngineState,
  snap: SoaSnapshot,
  step: ResolvedStep,
): PreparedMode | null {
  if (
    snap.hasOutOfOrder ||
    snap.nodes.length < 64 ||
    !isBitsetEligibleStep(step)
  ) {
    return null
  }
  const pos = collectBitsetPos(engine, snap, step)
  if (pos === 'empty') {
    return { kind: 'empty' }
  }
  if (pos === null) {
    return null
  }
  const neg = collectBitsetNeg(snap, step)
  if (pos.length < 2 && neg === null) {
    return null
  }
  return { kind: 'bitset', posBitsets: pos, negBitsets: neg }
}

function ensureArmBloom(snap: SoaSnapshot, arm: Arm<ResolvedStep>): void {
  if ((arm.ancestorBloomLo ?? 0) !== 0 || (arm.ancestorBloomHi ?? 0) !== 0) {
    ensureAncestorBlooms(snap)
  }
}

let lastModePrunedArm = false

function finalizeBucketMode(
  engine: EngineState,
  snap: SoaSnapshot,
  arm: Arm<ResolvedStep>,
  lastStep: ResolvedStep,
  bucket: Int32Array,
  single: boolean,
): PreparedMode {
  stripSatisfiedExactAttr(arm, bucket)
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
  if (!single && hasEmptyNonRightmostStep(engine, snap, arm)) {
    return { kind: 'empty' }
  }
  if (single && lastStep.hasChild !== null) {
    return { kind: 'hasChild', arm, bucket }
  }
  if (!bucket) {
    ensureArmBloom(snap, arm)
    return { kind: 'dense', arm }
  }
  if (single && isExactBucketStep(lastStep)) {
    return buildExactMode(lastStep, bucket)
  }
  if (single && bucket.length >= 64) {
    const bitsetMode = tryBuildBitsetMode(engine, snap, lastStep)
    if (bitsetMode !== null) {
      return bitsetMode
    }
  }
  return finalizeBucketMode(engine, snap, arm, lastStep, bucket, single)
}

function isUnionBitsetStep(step: ResolvedStep): boolean {
  return (
    step.idId === 0 &&
    step.negMask === 0 &&
    step.negMaskHi === 0 &&
    step.negTagIds === null &&
    step.negIdIds === null &&
    step.extraPosTables === null &&
    step.extraNegTables === null &&
    step.pos === null &&
    step.hasChild === null &&
    step.negAttrIdxs === null &&
    step.negAttrPreds === null &&
    step.formMask === 0 &&
    step.negFormMask === 0 &&
    !step.isRoot &&
    !step.isLink
  )
}

function tryBuildBitsetUnionMode(
  engine: EngineState,
  snap: SoaSnapshot,
  arms: Array<Arm<ResolvedStep>>,
): PreparedMode | null {
  if (snap.hasOutOfOrder || snap.nodes.length < 64) {
    return null
  }
  const bitsets: Uint32Array[] = []
  for (let i = 0, len = arms.length; i < len; i++) {
    const arm = arms[i]!
    if (arm.steps.length !== 1 || !isUnionBitsetStep(arm.steps[0]!)) {
      return null
    }
    const pos = collectBitsetPos(engine, snap, arm.steps[0]!)
    if (pos === null) {
      return null
    }
    if (pos === 'empty') {
      continue
    }
    if (pos.length !== 1) {
      return null
    }
    bitsets[bitsets.length] = pos[0]!
  }
  return bitsets.length >= 2 ? { kind: 'bitsetUnion', bitsets } : null
}

function buildMultiArmMode(
  engine: EngineState,
  snap: SoaSnapshot,
  arms: Array<Arm<ResolvedStep>>,
): PreparedMode {
  const liveArms: Array<Arm<ResolvedStep>> = []
  for (let i = 0, len = arms.length; i < len; i++) {
    const a = arms[i]!
    if (a.steps.length > 1 && hasEmptyNonRightmostStep(engine, snap, a)) {
      lastModePrunedArm = true
      continue
    }
    liveArms[liveArms.length] = a
  }
  if (liveArms.length === 0) {
    return { kind: 'empty' }
  }
  if (liveArms.length === 1) {
    return buildSingleArmMode(engine, snap, liveArms[0]!)
  }
  const unionMode = tryBuildBitsetUnionMode(engine, snap, liveArms)
  if (unionMode !== null) {
    return unionMode
  }
  for (let i = 0, len = liveArms.length; i < len; i++) {
    ensureArmBloom(snap, liveArms[i]!)
  }
  return { kind: 'multi', arms: liveArms }
}

/**
 * Resolves a selector against `snap` and constructs a `PreparedSoa` execution
 * plan tagged with fine-grained mutation dependencies.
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
  const deps = computePlanDeps(plan, snap)
  const arms = resolveActiveArms(engine, plan, snap)
  lastModePrunedArm = arms.length < plan.arms.length
  const mode: PreparedMode =
    arms.length === 0
      ? { kind: 'empty' }
      : arms.length === 1
        ? buildSingleArmMode(engine, snap, arms[0]!)
        : buildMultiArmMode(engine, snap, arms)
  const combScope = computeCombScope(mode, lastModePrunedArm)
  return {
    mode,
    formFlags,
    usesScope: plan.usesScope,
    matchedDense: null,
    matchedNodes: null,
    matchedNodesShared: false,
    firstNode: undefined,
    lastElemCtx: null,
    lastElemNodes: null,
    elemCache: null,
    lastElemFirstCtx: null,
    lastElemFirstNode: undefined,
    elemFirstCache: null,
    depClassLo: deps.depClassLo,
    depClassHi: deps.depClassHi,
    depClassOverflow: deps.depClassOverflow,
    depUnknownClass: deps.depUnknownClass,
    depUnknownTag: deps.depUnknownTag,
    depAllClasses: deps.depAllClasses,
    ancDepClassLo: deps.ancDepClassLo,
    ancDepClassHi: deps.ancDepClassHi,
    ancDepClassOverflow: deps.ancDepClassOverflow,
    ancDepUnknownClass: deps.ancDepUnknownClass,
    ancDepAllClasses: deps.ancDepAllClasses,
    ancDepAttrs: deps.ancDepAttrs,
    depId: deps.depId,
    depForm: deps.depForm,
    depPosStart: deps.depPosStart,
    depPosEnd: deps.depPosEnd,
    depHasChild: deps.depHasChild,
    depHasSib: deps.depHasSib,
    depSibComb: deps.depSibComb,
    depAttrs: deps.depAttrs,
    subjTagId: deps.subjTagId,
    subjTagUnknown: deps.subjTagUnknown,
    subjClassLo: deps.subjClassLo,
    subjClassHi: deps.subjClassHi,
    subjClassUnknown: deps.subjClassUnknown,
    subjId: deps.subjId,
    subjWildcard: deps.subjWildcard,
    combScope,
    dirtyLo: 0,
    dirtyHi: 0,
    dirtyTailCut: -1,
    dirtyEulerSlots: null,
    bucketDirty: false,
    spansNeedRefresh: false,
  }
}
