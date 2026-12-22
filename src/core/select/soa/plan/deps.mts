import {
  MAX_CLASS_BITS,
  MAX_CLASS_BITS_TOTAL,
} from '../../../cache/soa/buckets.mts'
import {
  PLAN_FLAG_ANC_ALL_CLASSES,
  PLAN_FLAG_ANC_CLASS_OVERFLOW,
  PLAN_FLAG_ANC_UNKNOWN_CLASS,
  PLAN_FLAG_DEP_ALL_CLASSES,
  PLAN_FLAG_DEP_CLASS_OVERFLOW,
  PLAN_FLAG_DEP_FORM,
  PLAN_FLAG_DEP_HAS_CHILD,
  PLAN_FLAG_DEP_HAS_SIB,
  PLAN_FLAG_DEP_ID,
  PLAN_FLAG_DEP_POS_END,
  PLAN_FLAG_DEP_POS_START,
  PLAN_FLAG_DEP_SIB_COMB,
  PLAN_FLAG_DEP_UNKNOWN_CLASS,
  PLAN_FLAG_DEP_UNKNOWN_TAG,
  PLAN_FLAG_SUBJ_CLASS_UNKNOWN,
  PLAN_FLAG_SUBJ_ID,
  PLAN_FLAG_SUBJ_TAG_UNKNOWN,
  PLAN_FLAG_SUBJ_WILDCARD,
} from '../../../cache/soa/evict/evict.mts'
import type { SoaSnapshot } from '../../../cache/soa/snapshot.mts'
import type { ParsedStep, SoaPlan } from './plan.mts'

export interface PlanDeps {
  flags: number
  depClassLo: number
  depClassHi: number
  ancDepClassLo: number
  ancDepClassHi: number
  ancDepAttrs: string[] | null
  depAttrs: string[] | null
  subjTagId: number
  subjClassLo: number
  subjClassHi: number
}

function addAttrName(list: string[] | null, name: string): string[] {
  if (list === null) {
    return [name]
  }
  for (let i = 0, len = list.length; i < len; i++) {
    if (list[i] === name) {
      return list
    }
  }
  list[list.length] = name
  return list
}

function addDepAttr(deps: PlanDeps, name: string, isAnc: boolean): void {
  if (name === 'class') {
    deps.flags |= isAnc
      ? PLAN_FLAG_DEP_ALL_CLASSES | PLAN_FLAG_ANC_ALL_CLASSES
      : PLAN_FLAG_DEP_ALL_CLASSES
  } else if (name === 'id') {
    deps.flags |= PLAN_FLAG_DEP_ID
  }
  deps.depAttrs = addAttrName(deps.depAttrs, name)
  if (isAnc) {
    deps.ancDepAttrs = addAttrName(deps.ancDepAttrs, name)
  }
}

function addDepClasses(
  deps: PlanDeps,
  classes: string[],
  classIds: Map<string, number>,
  isAnc: boolean,
): void {
  for (let i = 0, len = classes.length; i < len; i++) {
    const id = classIds.get(classes[i]!)
    if (id === undefined) {
      deps.flags |= isAnc
        ? PLAN_FLAG_DEP_UNKNOWN_CLASS | PLAN_FLAG_ANC_UNKNOWN_CLASS
        : PLAN_FLAG_DEP_UNKNOWN_CLASS
    } else if (id < MAX_CLASS_BITS) {
      const bit = 1 << id
      deps.depClassLo |= bit
      if (isAnc) {
        deps.ancDepClassLo |= bit
      }
    } else if (id < MAX_CLASS_BITS_TOTAL) {
      const bit = 1 << (id - MAX_CLASS_BITS)
      deps.depClassHi |= bit
      if (isAnc) {
        deps.ancDepClassHi |= bit
      }
    } else {
      deps.flags |= isAnc
        ? PLAN_FLAG_DEP_CLASS_OVERFLOW | PLAN_FLAG_ANC_CLASS_OVERFLOW
        : PLAN_FLAG_DEP_CLASS_OVERFLOW
    }
  }
}

function collectStepPosAndHasDeps(
  deps: PlanDeps,
  step: ParsedStep,
  tagIds: Map<string, number>,
  classIds: Map<string, number>,
): void {
  if (step.pos !== null) {
    const mode = step.pos[0]
    if (mode === 0 || mode === 3) {
      deps.flags |= PLAN_FLAG_DEP_POS_START
    } else if (mode === 1 || mode === 4) {
      deps.flags |= PLAN_FLAG_DEP_POS_END
    } else {
      deps.flags |= PLAN_FLAG_DEP_POS_START | PLAN_FLAG_DEP_POS_END
    }
  }
  if (step.hasChild === null) {
    return
  }
  deps.flags |= PLAN_FLAG_DEP_HAS_CHILD
  for (let i = 0, len = step.hasChild.length; i < len; i++) {
    const branches = step.hasChild[i]!
    for (let b = 0, bLen = branches.length; b < bLen; b++) {
      const rel = branches[b]!
      if (rel.leadComb >= 2) {
        deps.flags |= PLAN_FLAG_DEP_HAS_SIB
      }
      const relSteps = rel.steps
      for (let j = 0, sLen = relSteps.length; j < sLen; j++) {
        collectStepDeps(deps, relSteps[j]!, tagIds, classIds, true)
      }
    }
  }
}

function addDepTags(
  deps: PlanDeps,
  step: ParsedStep,
  tagIds: Map<string, number>,
): void {
  if (step.tag !== null && !tagIds.has(step.tag)) {
    deps.flags |= PLAN_FLAG_DEP_UNKNOWN_TAG
  }
  const negTags = step.negTags
  if (negTags !== null) {
    for (let i = 0, len = negTags.length; i < len; i++) {
      if (!tagIds.has(negTags[i]!)) {
        deps.flags |= PLAN_FLAG_DEP_UNKNOWN_TAG
        break
      }
    }
  }
}

function collectStepAttrDeps(
  deps: PlanDeps,
  step: ParsedStep,
  isAnc: boolean,
): void {
  if (step.attrPreds !== null) {
    for (let i = 0, len = step.attrPreds.length; i < len; i++) {
      addDepAttr(deps, step.attrPreds[i]!.name, isAnc)
    }
  }
  if (step.negAttrNames !== null) {
    for (let i = 0, len = step.negAttrNames.length; i < len; i++) {
      addDepAttr(deps, step.negAttrNames[i]!, isAnc)
    }
  }
  if (step.negAttrPreds !== null) {
    for (let i = 0, len = step.negAttrPreds.length; i < len; i++) {
      addDepAttr(deps, step.negAttrPreds[i]!.name, isAnc)
    }
  }
}

function collectStepDeps(
  deps: PlanDeps,
  step: ParsedStep,
  tagIds: Map<string, number>,
  classIds: Map<string, number>,
  isAnc: boolean,
): void {
  addDepTags(deps, step, tagIds)
  if (step.id !== null || step.negIds !== null) {
    deps.flags |= PLAN_FLAG_DEP_ID
  }
  if (step.formMask !== 0 || step.negFormMask !== 0) {
    deps.flags |= PLAN_FLAG_DEP_FORM
  }
  if (step.isLink) {
    addDepAttr(deps, 'href', isAnc)
    if (!tagIds.has('a') || !tagIds.has('area')) {
      deps.flags |= PLAN_FLAG_DEP_UNKNOWN_TAG
    }
  }
  if (step.posClasses.length > 0) {
    addDepClasses(deps, step.posClasses, classIds, isAnc)
  }
  if (step.negClasses.length > 0) {
    addDepClasses(deps, step.negClasses, classIds, isAnc)
  }
  collectStepAttrDeps(deps, step, isAnc)
  collectStepPosAndHasDeps(deps, step, tagIds, classIds)
}

function populateSubjectDeps(
  deps: PlanDeps,
  last: ParsedStep,
  snap: SoaSnapshot,
): void {
  if (last.tag !== null) {
    const tid = snap.tagIds.get(last.tag)
    if (tid !== undefined) {
      deps.subjTagId = tid
    } else {
      deps.flags |= PLAN_FLAG_SUBJ_TAG_UNKNOWN
    }
  }
  if (last.id !== null) {
    deps.flags |= PLAN_FLAG_SUBJ_ID
  }
  const { classIds } = snap
  for (let i = 0, len = last.posClasses.length; i < len; i++) {
    const cid = classIds.get(last.posClasses[i]!)
    if (cid === undefined) {
      deps.flags |= PLAN_FLAG_SUBJ_CLASS_UNKNOWN
    } else if (cid < MAX_CLASS_BITS) {
      deps.subjClassLo |= 1 << cid
    } else if (cid < MAX_CLASS_BITS_TOTAL) {
      deps.subjClassHi |= 1 << (cid - MAX_CLASS_BITS)
    }
  }
}

export function computePlanDeps(plan: SoaPlan, snap: SoaSnapshot): PlanDeps {
  const deps: PlanDeps = {
    flags:
      (plan.hasId ? PLAN_FLAG_DEP_ID : 0) |
      (plan.usesForm ? PLAN_FLAG_DEP_FORM : 0) |
      (plan.arms.length !== 1 ? PLAN_FLAG_SUBJ_WILDCARD : 0),
    depClassLo: 0,
    depClassHi: 0,
    ancDepClassLo: 0,
    ancDepClassHi: 0,
    ancDepAttrs: null,
    depAttrs: null,
    subjTagId: 0,
    subjClassLo: 0,
    subjClassHi: 0,
  }
  const { arms } = plan
  const { tagIds, classIds } = snap
  for (let i = 0, aLen = arms.length; i < aLen; i++) {
    const arm = arms[i]!
    const steps = arm.steps
    const lastIdx = steps.length - 1
    for (let j = 0; j <= lastIdx; j++) {
      collectStepDeps(deps, steps[j]!, tagIds, classIds, j < lastIdx)
    }
    const combs = arm.combs
    for (let j = 0, cLen = combs.length; j < cLen; j++) {
      if (combs[j]! >= 2) {
        deps.flags |= PLAN_FLAG_DEP_SIB_COMB
      }
    }
  }
  if (arms.length === 1) {
    const steps = arms[0]!.steps
    populateSubjectDeps(deps, steps[steps.length - 1]!, snap)
  }
  return deps
}
