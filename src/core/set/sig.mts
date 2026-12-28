import { MAX_CLASS_BITS_TOTAL } from '../cache/soa/buckets.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { RuleSetDeps } from './compile.mts'

export interface GranularGenSig {
  generation: number
  structureGen: number
  classGen: number
  classOverflowGen: number
  classIdsSize: number
  usedClassIds: number[]
  usedClassGens: number[]
  hasUnknownClass: boolean
  hasOverflowClass: boolean
  idGen: number
  attrGens: number[]
}

export function captureGranularSig(
  snap: SoaSnapshot,
  deps: RuleSetDeps,
): GranularGenSig {
  const usedAttrs = deps.usedAttrs
  const attrGens: number[] = []
  for (let i = 0, len = usedAttrs.length; i < len; i++) {
    attrGens[i] = snap.attrGens.get(usedAttrs[i]!) ?? 0
  }
  const usedClassIds: number[] = []
  const usedClassGens: number[] = []
  let hasUnknownClass = false
  let hasOverflowClass = false
  if (deps.usesClass && !deps.usesAllClasses) {
    const cg = snap.classGens
    const classes = deps.usedClasses
    for (let i = 0, len = classes.length; i < len; i++) {
      const cid = snap.classIds.get(classes[i]!)
      if (cid === undefined) {
        hasUnknownClass = true
      } else if (cid < MAX_CLASS_BITS_TOTAL) {
        usedClassIds[usedClassIds.length] = cid
        usedClassGens[usedClassGens.length] = cg !== null ? cg[cid]! : 0
      } else {
        hasOverflowClass = true
      }
    }
  }
  return {
    generation: snap.generation,
    structureGen: snap.structureGen,
    classGen: snap.classGen,
    classOverflowGen: snap.classOverflowGen,
    classIdsSize: snap.classIds.size,
    usedClassIds,
    usedClassGens,
    hasUnknownClass,
    hasOverflowClass,
    idGen: snap.idGen,
    attrGens,
  }
}

function classDepsUnchanged(
  snap: SoaSnapshot,
  deps: RuleSetDeps,
  sig: GranularGenSig,
): boolean {
  if (snap.classGen === sig.classGen) {
    return true
  }
  if (deps.usesAllClasses) {
    return false
  }
  if (sig.hasUnknownClass && snap.classIds.size !== sig.classIdsSize) {
    return false
  }
  if (sig.hasOverflowClass && snap.classOverflowGen !== sig.classOverflowGen) {
    return false
  }
  const cg = snap.classGens
  if (cg === null) {
    return true
  }
  const ids = sig.usedClassIds
  const saved = sig.usedClassGens
  for (let i = 0, len = ids.length; i < len; i++) {
    if (cg[ids[i]!] !== saved[i]) {
      return false
    }
  }
  return true
}

export function matchesGranularSig(
  snap: SoaSnapshot,
  deps: RuleSetDeps,
  sig: GranularGenSig,
): boolean {
  if (deps.usesDynamicPseudo) {
    return false
  }
  if (deps.usesAllAttrs) {
    return snap.generation === sig.generation
  }
  if (snap.structureGen !== sig.structureGen) {
    return false
  }
  if (deps.usesClass && !classDepsUnchanged(snap, deps, sig)) {
    return false
  }
  if (deps.usesId && snap.idGen !== sig.idGen) {
    return false
  }
  const usedAttrs = deps.usedAttrs
  const savedAttrs = sig.attrGens
  for (let i = 0, len = usedAttrs.length; i < len; i++) {
    if ((snap.attrGens.get(usedAttrs[i]!) ?? 0) !== savedAttrs[i]) {
      return false
    }
  }
  return true
}
