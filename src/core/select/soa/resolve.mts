import {
  getAttrIndex,
  getAttrIndexWithValues,
} from '../../cache/soa/attr/attr.mts'
import type { AttrIndex } from '../../cache/soa/attr/attr.mts'
import {
  MAX_CLASS_BITS,
  MAX_CLASS_BITS_TOTAL,
} from '../../cache/soa/buckets.mts'
import { asciiLower, resolveOverflowTables } from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineState } from '../../state/types.mts'
import type {
  Arm,
  ParsedAttrPred,
  ParsedStep,
  ResolvedAttrPred,
  ResolvedHasRel,
  ResolvedStep,
  SoaPlan,
} from './plan/plan.mts'

function resolveClasses(
  classes: string[],
  ids: Map<string, number>,
  req: boolean,
): { mask: number; maskHi: number; extra: number[] | null } | null {
  let mask = 0
  let maskHi = 0
  let extra: number[] | null = null
  for (let i = 0, len = classes.length; i < len; i++) {
    const id = ids.get(classes[i]!)
    if (id === undefined) {
      if (req) {
        return null
      }
    } else if (id < MAX_CLASS_BITS) {
      mask |= 1 << id
    } else if (id < MAX_CLASS_BITS_TOTAL) {
      maskHi |= 1 << (id - MAX_CLASS_BITS)
    } else {
      ;(extra || (extra = []))[extra.length] = id
    }
  }
  return { mask, maskHi, extra }
}

function resolveAttrPreds(
  engine: EngineState,
  snap: SoaSnapshot,
  preds: ParsedAttrPred[] | null,
): ResolvedAttrPred[] | null {
  if (!preds) {
    return null
  }
  const htmlTable = engine.HTML_TABLE
  const out: ResolvedAttrPred[] = []
  for (let i = 0, len = preds.length; i < len; i++) {
    const p = preds[i]!
    const forceCI = p.op !== '' && p.caseFlag === 'i'
    const htmlCI =
      p.op !== '' &&
      p.caseFlag !== 's' &&
      !forceCI &&
      Boolean(htmlTable?.[p.name])
    let attrIdx
    let valuesByDense: Array<string | null> | null
    if (p.op !== '') {
      const pair = getAttrIndexWithValues(engine, snap, p.name)
      attrIdx = pair.attrIdx
      valuesByDense = pair.valuesByDense
    } else {
      attrIdx = getAttrIndex(engine, snap, p.name)
      valuesByDense = null
    }
    out[i] = {
      name: p.name,
      op: p.op,
      value: p.value,
      valueLower: forceCI || htmlCI ? asciiLower(p.value) : p.value,
      htmlCI,
      forceCI,
      attrIdx,
      valuesByDense,
    }
  }
  return out
}

function resolveNegAttrIdxs(
  engine: EngineState,
  snap: SoaSnapshot,
  names: string[] | null,
): AttrIndex[] | null {
  if (!names) {
    return null
  }
  const out: AttrIndex[] = []
  for (let i = 0, len = names.length; i < len; i++) {
    out[i] = getAttrIndex(engine, snap, names[i]!)
  }
  return out
}

function resolveNegTagIds(
  negTags: string[] | null,
  tagIds: Map<string, number>,
  posTagId: number,
): number[] | null | 'impossible' {
  if (!negTags) {
    return null
  }
  let out: number[] | null = null
  for (let i = 0, len = negTags.length; i < len; i++) {
    const tid = tagIds.get(negTags[i]!)
    if (tid !== undefined) {
      if (posTagId !== 0 && tid === posTagId) {
        return 'impossible'
      }
      ;(out || (out = []))[out.length] = tid
    }
  }
  return out
}

function resolveHasClauses(
  engine: EngineState,
  clauses: ParsedStep['hasChild'],
  snap: SoaSnapshot,
): ResolvedHasRel[][] | null | undefined {
  if (clauses === null) {
    return null
  }
  const hasChild: ResolvedHasRel[][] = []
  for (let i = 0, len = clauses.length; i < len; i++) {
    const branches = clauses[i]!
    const resolvedBranches: ResolvedHasRel[] = []
    for (let b = 0, bLen = branches.length; b < bLen; b++) {
      const rel = branches[b]!
      const relSteps: ResolvedStep[] = []
      let ok = true
      for (let j = 0, sLen = rel.steps.length; j < sLen; j++) {
        const rStep = resolveStep(engine, rel.steps[j]!, snap)
        if (!rStep) {
          ok = false
          break
        }
        relSteps[j] = rStep
      }
      if (ok) {
        resolvedBranches[resolvedBranches.length] = {
          leadComb: rel.leadComb,
          steps: relSteps,
          combs: rel.combs,
        }
      }
    }
    if (resolvedBranches.length === 0) {
      return undefined
    }
    hasChild[i] = resolvedBranches
  }
  return hasChild
}

function resolveNegIdIds(
  negIds: string[] | null,
  idIds: Map<string, number>,
  posIdId: number,
): number[] | null | 'impossible' {
  if (!negIds) {
    return null
  }
  let out: number[] | null = null
  for (let i = 0, len = negIds.length; i < len; i++) {
    const iid = idIds.get(negIds[i]!)
    if (iid !== undefined) {
      if (posIdId !== 0 && iid === posIdId) {
        return 'impossible'
      }
      ;(out || (out = []))[out.length] = iid
    }
  }
  return out
}

function resolveLinkInfo(
  engine: EngineState,
  snap: SoaSnapshot,
  tagId: number,
): { aId: number; areaId: number; hrefIdx: AttrIndex } | null {
  const aId = snap.tagIds.get('a') ?? 0
  const areaId = snap.tagIds.get('area') ?? 0
  if (
    (aId === 0 && areaId === 0) ||
    (tagId !== 0 && tagId !== aId && tagId !== areaId)
  ) {
    return null
  }
  const hrefIdx = getAttrIndex(engine, snap, 'href')
  return hrefIdx.dense.length > 0 ? { aId, areaId, hrefIdx } : null
}

function resolveClassMasksForStep(
  s: ParsedStep,
  snap: SoaSnapshot,
): {
  pos: { mask: number; maskHi: number; extra: number[] | null }
  neg: { mask: number; maskHi: number; extra: number[] | null }
  extraPosTables: Uint32Array[] | null
} | null {
  const pos = resolveClasses(s.posClasses, snap.classIds, true)
  if (pos === null) {
    return null
  }
  const neg = resolveClasses(s.negClasses, snap.classIds, false)!
  const extraPosTables = resolveOverflowTables(snap, pos.extra, true)
  if (
    (pos.mask & neg.mask) !== 0 ||
    (pos.maskHi & neg.maskHi) !== 0 ||
    extraPosTables === undefined
  ) {
    return null
  }
  return { pos, neg, extraPosTables }
}

function isStepTriviallyImpossible(s: ParsedStep, snap: SoaSnapshot): boolean {
  return (
    s.impossible ||
    (s.isRoot && snap.isShadowRoot) ||
    (s.formMask & s.negFormMask) !== 0
  )
}

function resolveStep(
  engine: EngineState,
  s: ParsedStep,
  snap: SoaSnapshot,
): ResolvedStep | null {
  if (isStepTriviallyImpossible(s, snap)) {
    return null
  }
  const tagId = s.tag === null ? 0 : snap.tagIds.get(s.tag)
  const idId = s.id === null ? 0 : snap.idIds.get(s.id)
  if (tagId === undefined || idId === undefined) {
    return null
  }
  const negTagIds = resolveNegTagIds(s.negTags, snap.tagIds, tagId)
  const negIdIds = resolveNegIdIds(s.negIds, snap.idIds, idId)
  if (negTagIds === 'impossible' || negIdIds === 'impossible') {
    return null
  }
  const linkInfo = s.isLink ? resolveLinkInfo(engine, snap, tagId) : null
  const cls =
    !s.isLink || linkInfo !== null ? resolveClassMasksForStep(s, snap) : null
  const hasChild = cls ? resolveHasClauses(engine, s.hasChild, snap) : undefined
  if (!cls || hasChild === undefined) {
    return null
  }
  return buildResolvedStep(
    engine,
    s,
    snap,
    tagId,
    idId,
    negTagIds,
    negIdIds,
    cls,
    hasChild,
    linkInfo,
  )
}

function buildResolvedStep(
  engine: EngineState,
  s: ParsedStep,
  snap: SoaSnapshot,
  tagId: number,
  idId: number,
  negTagIds: number[] | null,
  negIdIds: number[] | null,
  cls: NonNullable<ReturnType<typeof resolveClassMasksForStep>>,
  hasChild: ResolvedHasRel[][] | null,
  linkInfo: { aId: number; areaId: number; hrefIdx: AttrIndex } | null,
): ResolvedStep {
  return {
    tagId,
    idId,
    posMask: cls.pos.mask,
    negMask: cls.neg.mask,
    posMaskHi: cls.pos.maskHi,
    negMaskHi: cls.neg.maskHi,
    negTagIds,
    negIdIds,
    extraPosClasses: cls.pos.extra,
    extraPosTables: cls.extraPosTables,
    extraNegTables: resolveOverflowTables(snap, cls.neg.extra, false) ?? null,
    pos: s.pos,
    attrPreds: resolveAttrPreds(engine, snap, s.attrPreds),
    negAttrNames: s.negAttrNames,
    negAttrIdxs: resolveNegAttrIdxs(engine, snap, s.negAttrNames),
    negAttrPreds: resolveAttrPreds(engine, snap, s.negAttrPreds),
    hasChild,
    formMask: s.formMask,
    negFormMask: s.negFormMask,
    isRoot: s.isRoot,
    isLink: s.isLink,
    linkATagId: linkInfo ? linkInfo.aId : 0,
    linkAreaTagId: linkInfo ? linkInfo.areaId : 0,
    linkHrefIdx: linkInfo ? linkInfo.hrefIdx : null,
  }
}

/**
 * Resolves a parsed SoA plan against `snap` interns, dropping unsatisfiable
 * arms.
 */
export function resolveActiveArms(
  engine: EngineState,
  plan: SoaPlan,
  snap: SoaSnapshot,
): Array<Arm<ResolvedStep>> {
  const active: Array<Arm<ResolvedStep>> = []
  armLoop: for (let i = 0, len = plan.arms.length; i < len; i++) {
    const arm = plan.arms[i]!
    const steps: ResolvedStep[] = []
    for (let j = 0, sLen = arm.steps.length; j < sLen; j++) {
      const resolved = resolveStep(engine, arm.steps[j]!, snap)
      if (!resolved) {
        continue armLoop
      }
      steps[j] = resolved
    }
    active[active.length] = {
      steps,
      combs: arm.combs,
      ancestorBloomLo: arm.ancestorBloomLo,
      ancestorBloomHi: arm.ancestorBloomHi,
    }
  }
  return active
}
