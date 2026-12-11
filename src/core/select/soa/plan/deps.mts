import {
  MAX_CLASS_BITS,
  MAX_CLASS_BITS_TOTAL,
} from '../../../cache/soa/buckets.mts'
import type { SoaSnapshot } from '../../../cache/soa/snapshot.mts'
import type { ParsedStep, SoaPlan } from './plan.mts'

export interface PlanDeps {
  depClassLo: number
  depClassHi: number
  depClassOverflow: boolean
  depUnknownClass: boolean
  depAllClasses: boolean
  depId: boolean
  depForm: boolean
  depPos: boolean
  depHasChild: boolean
  depSibComb: boolean
  depAttrs: string[] | null
  subjTagId: number
  subjTagUnknown: boolean
  subjClassLo: number
  subjClassHi: number
  subjClassUnknown: boolean
  subjId: boolean
  subjWildcard: boolean
}

function addDepAttr(deps: PlanDeps, name: string): void {
  if (name === 'class') {
    deps.depAllClasses = true
  } else if (name === 'id') {
    deps.depId = true
  }
  const list = deps.depAttrs
  if (list === null) {
    deps.depAttrs = [name]
    return
  }
  for (let i = 0, len = list.length; i < len; i++) {
    if (list[i] === name) {
      return
    }
  }
  list[list.length] = name
}

function addDepClasses(
  deps: PlanDeps,
  classes: string[],
  classIds: Map<string, number>,
): void {
  for (let i = 0, len = classes.length; i < len; i++) {
    const id = classIds.get(classes[i]!)
    if (id === undefined) {
      deps.depUnknownClass = true
    } else if (id < MAX_CLASS_BITS) {
      deps.depClassLo |= 1 << id
    } else if (id < MAX_CLASS_BITS_TOTAL) {
      deps.depClassHi |= 1 << (id - MAX_CLASS_BITS)
    } else {
      deps.depClassOverflow = true
    }
  }
}

function collectStepDeps(
  deps: PlanDeps,
  step: ParsedStep,
  classIds: Map<string, number>,
): void {
  if (step.id !== null) {
    deps.depId = true
  }
  if (step.formMask !== 0) {
    deps.depForm = true
  }
  if (step.posClasses.length > 0) {
    addDepClasses(deps, step.posClasses, classIds)
  }
  if (step.negClasses.length > 0) {
    addDepClasses(deps, step.negClasses, classIds)
  }
  if (step.attrPreds !== null) {
    for (let i = 0, len = step.attrPreds.length; i < len; i++) {
      addDepAttr(deps, step.attrPreds[i]!.name)
    }
  }
  if (step.negAttrNames !== null) {
    for (let i = 0, len = step.negAttrNames.length; i < len; i++) {
      addDepAttr(deps, step.negAttrNames[i]!)
    }
  }
  if (step.pos !== null) {
    deps.depPos = true
  }
  if (step.hasChild !== null) {
    deps.depHasChild = true
    for (let i = 0, len = step.hasChild.length; i < len; i++) {
      const relSteps = step.hasChild[i]!.steps
      for (let j = 0, sLen = relSteps.length; j < sLen; j++) {
        collectStepDeps(deps, relSteps[j]!, classIds)
      }
    }
  }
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
      deps.subjTagUnknown = true
    }
  }
  deps.subjId = last.id !== null
  const { classIds } = snap
  for (let i = 0, len = last.posClasses.length; i < len; i++) {
    const cid = classIds.get(last.posClasses[i]!)
    if (cid === undefined) {
      deps.subjClassUnknown = true
    } else if (cid < MAX_CLASS_BITS) {
      deps.subjClassLo |= 1 << cid
    } else if (cid < MAX_CLASS_BITS_TOTAL) {
      deps.subjClassHi |= 1 << (cid - MAX_CLASS_BITS)
    }
  }
}

export function computePlanDeps(plan: SoaPlan, snap: SoaSnapshot): PlanDeps {
  const deps: PlanDeps = {
    depClassLo: 0,
    depClassHi: 0,
    depClassOverflow: false,
    depUnknownClass: false,
    depAllClasses: false,
    depId: plan.hasId,
    depForm: plan.usesForm,
    depPos: false,
    depHasChild: false,
    depSibComb: false,
    depAttrs: null,
    subjTagId: 0,
    subjTagUnknown: false,
    subjClassLo: 0,
    subjClassHi: 0,
    subjClassUnknown: false,
    subjId: false,
    subjWildcard: plan.arms.length !== 1,
  }
  const { arms } = plan
  const { classIds } = snap
  for (let i = 0, aLen = arms.length; i < aLen; i++) {
    const arm = arms[i]!
    const steps = arm.steps
    for (let j = 0, sLen = steps.length; j < sLen; j++) {
      collectStepDeps(deps, steps[j]!, classIds)
    }
    const combs = arm.combs
    for (let j = 0, cLen = combs.length; j < cLen; j++) {
      if (combs[j]! >= 2) {
        deps.depSibComb = true
      }
    }
  }
  if (arms.length === 1) {
    const steps = arms[0]!.steps
    populateSubjectDeps(deps, steps[steps.length - 1]!, snap)
  }
  return deps
}
