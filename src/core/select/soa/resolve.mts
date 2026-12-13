import { getAttrIndex, getAttrValues } from '../../cache/soa/attr.mts'
import type { AttrIndex } from '../../cache/soa/attr.mts'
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
    const attrIdx = getAttrIndex(engine, snap, p.name)
    const valuesByDense =
      p.op !== '' ? getAttrValues(engine, snap, p.name, attrIdx) : null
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

function resolveStep(
  engine: EngineState,
  s: ParsedStep,
  snap: SoaSnapshot,
): ResolvedStep | null {
  if (s.impossible || (s.isRoot && snap.isShadowRoot)) {
    return null
  }
  const tagId = s.tag === null ? 0 : snap.tagIds.get(s.tag)
  const idId = s.id === null ? 0 : snap.idIds.get(s.id)
  const pos = resolveClasses(s.posClasses, snap.classIds, true)
  if (tagId === undefined || idId === undefined || pos === null) {
    return null
  }
  const negTagIds = resolveNegTagIds(s.negTags, snap.tagIds, tagId)
  if (negTagIds === 'impossible') {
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
  const hasChild = resolveHasClauses(engine, s.hasChild, snap)
  if (hasChild === undefined) {
    return null
  }
  const extraNegTables = resolveOverflowTables(snap, neg.extra, false) ?? null
  return {
    tagId,
    idId,
    posMask: pos.mask,
    negMask: neg.mask,
    posMaskHi: pos.maskHi,
    negMaskHi: neg.maskHi,
    negTagIds,
    extraPosClasses: pos.extra,
    extraPosTables,
    extraNegTables,
    pos: s.pos,
    attrPreds: resolveAttrPreds(engine, snap, s.attrPreds),
    negAttrNames: s.negAttrNames,
    negAttrIdxs: resolveNegAttrIdxs(engine, snap, s.negAttrNames),
    negAttrPreds: resolveAttrPreds(engine, snap, s.negAttrPreds),
    hasChild,
    formMask: s.formMask,
    isRoot: s.isRoot,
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
