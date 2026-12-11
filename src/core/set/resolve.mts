import {
  ancestorBloomMayMatch,
  ensureAncestorBlooms,
} from '../cache/soa/bloom.mts'
import {
  hasOverflowClass,
  MAX_CLASS_BITS,
  MAX_CLASS_BITS_TOTAL,
  OVERFLOW_CLASS_FLAG,
} from '../cache/soa/buckets.mts'
import { getFormFlags } from '../cache/soa/form.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import { matchesArm } from '../select/soa/match.mts'
import { getEligiblePlan, resolveActiveArms } from '../select/soa/plan/plan.mts'
import type { Arm, ResolvedStep } from '../select/soa/plan/plan.mts'
import type { EngineState } from '../state/types.mts'
import type {
  CompiledRuleArm,
  CompiledRuleBuckets,
  RuleSetDeps,
} from './compile.mts'

export interface GranularGenSig {
  generation: number
  structureGen: number
  classGen: number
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
  return {
    generation: snap.generation,
    structureGen: snap.structureGen,
    classGen: snap.classGen,
    idGen: snap.idGen,
    attrGens,
  }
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
  if (deps.usesClass && snap.classGen !== sig.classGen) {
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

export interface ResolvedSimpleArm {
  arm: CompiledRuleArm
  simple: boolean
  impossible: boolean
  wantTagId: number
  wantIdId: number
  wantClassMask: number
  wantClassMaskHi: number
  wantOverflowIds: number[] | null
  soaArm: Arm<ResolvedStep> | null
  soaFormFlags: Uint8Array | null
}

export interface ResolvedSnapBuckets {
  byIdInt: Map<number, ResolvedSimpleArm[]>
  byTagInt: Array<ResolvedSimpleArm[] | undefined>
  byClassBit: Array<ResolvedSimpleArm[] | undefined>
  activeClassMask: number
  activeClassMaskHi: number
  overflowClassArms: Array<{ classId: number; arms: ResolvedSimpleArm[] }>
  universal: ResolvedSimpleArm[]
}

function makeImpossibleArm(arm: CompiledRuleArm): ResolvedSimpleArm {
  return {
    arm,
    simple: true,
    impossible: true,
    wantTagId: 0,
    wantIdId: 0,
    wantClassMask: 0,
    wantClassMaskHi: 0,
    wantOverflowIds: null,
    soaArm: null,
    soaFormFlags: null,
  }
}

function resolveSimpleId(simpleIds: string[], snap: SoaSnapshot): number | -1 {
  if (simpleIds.length === 0) {
    return 0
  }
  const firstId = simpleIds[0]!
  for (let i = 1, len = simpleIds.length; i < len; i++) {
    if (simpleIds[i] !== firstId) {
      return -1
    }
  }
  return snap.idIds.get(firstId) ?? -1
}

function resolveNonSimpleArm(
  engine: EngineState,
  arm: CompiledRuleArm,
  snap: SoaSnapshot,
): ResolvedSimpleArm {
  const plan = getEligiblePlan(engine, arm.branch, engine.doc, true)
  if (plan && plan.arms.length === 1) {
    const formFlags = plan.usesForm
      ? getFormFlags(engine, snap, plan.usesEditable)
      : null
    if (!plan.usesForm || formFlags) {
      const active = resolveActiveArms(engine, plan, snap)
      if (active.length === 0) {
        return makeImpossibleArm(arm)
      }
      return {
        arm,
        simple: false,
        impossible: false,
        wantTagId: 0,
        wantIdId: 0,
        wantClassMask: 0,
        wantClassMaskHi: 0,
        wantOverflowIds: null,
        soaArm: active[0]!,
        soaFormFlags: formFlags ?? null,
      }
    }
  }
  return {
    arm,
    simple: false,
    impossible: false,
    wantTagId: 0,
    wantIdId: 0,
    wantClassMask: 0,
    wantClassMaskHi: 0,
    wantOverflowIds: null,
    soaArm: null,
    soaFormFlags: null,
  }
}

function resolveArmForSnap(
  engine: EngineState,
  arm: CompiledRuleArm,
  snap: SoaSnapshot,
): ResolvedSimpleArm {
  if (!arm.isSimpleCompound) {
    return resolveNonSimpleArm(engine, arm, snap)
  }
  let wantTagId = 0
  if (arm.simpleTag !== null) {
    const tid = snap.tagIds.get(arm.simpleTag)
    if (tid === undefined) {
      return makeImpossibleArm(arm)
    }
    wantTagId = tid
  }
  const wantIdId = resolveSimpleId(arm.simpleIds, snap)
  if (wantIdId < 0) {
    return makeImpossibleArm(arm)
  }
  let wantClassMask = 0
  let wantClassMaskHi = 0
  let wantOverflowIds: number[] | null = null
  for (let i = 0, len = arm.simpleClasses.length; i < len; i++) {
    const cid = snap.classIds.get(arm.simpleClasses[i]!)
    if (cid === undefined) {
      return makeImpossibleArm(arm)
    }
    if (cid < MAX_CLASS_BITS) {
      wantClassMask |= 1 << cid
    } else if (cid < MAX_CLASS_BITS_TOTAL) {
      wantClassMaskHi |= 1 << (cid - MAX_CLASS_BITS)
    } else {
      if (!wantOverflowIds) {
        wantOverflowIds = []
      }
      wantOverflowIds[wantOverflowIds.length] = cid
    }
  }
  return {
    arm,
    simple: true,
    impossible: false,
    wantTagId,
    wantIdId,
    wantClassMask,
    wantClassMaskHi,
    wantOverflowIds,
    soaArm: null,
    soaFormFlags: null,
  }
}

function resolveArmList(
  engine: EngineState,
  arms: CompiledRuleArm[],
  snap: SoaSnapshot,
): ResolvedSimpleArm[] {
  const resolved: ResolvedSimpleArm[] = []
  for (let i = 0, len = arms.length; i < len; i++) {
    const r = resolveArmForSnap(engine, arms[i]!, snap)
    if (!r.impossible) {
      resolved[resolved.length] = r
    }
  }
  return resolved
}

/**
 * Resolves compiled rule buckets into snapshot-local integer IDs and 60-bit
 * class bitmasks for zero-DOM-read dispatch in `matchElement()` / `cascade()`.
 */
export function buildResolvedSnapBuckets(
  engine: EngineState,
  buckets: CompiledRuleBuckets,
  snap: SoaSnapshot,
): ResolvedSnapBuckets {
  if (buckets.deps.usesAncestorBloom) {
    ensureAncestorBlooms(snap)
  }

  const byIdInt = new Map<number, ResolvedSimpleArm[]>()
  buckets.byId.forEach((arms, key) => {
    const idInt = snap.idIds.get(key)
    if (idInt === undefined) {
      return
    }
    const resolved = resolveArmList(engine, arms, snap)
    if (resolved.length > 0) {
      byIdInt.set(idInt, resolved)
    }
  })

  const byTagInt: Array<ResolvedSimpleArm[] | undefined> = []
  buckets.byTag.forEach((arms, key) => {
    const tid = snap.tagIds.get(key)
    if (tid === undefined) {
      return
    }
    const resolved = resolveArmList(engine, arms, snap)
    if (resolved.length > 0) {
      byTagInt[tid] = resolved
    }
  })

  const byClassBit: Array<ResolvedSimpleArm[] | undefined> = []
  byClassBit.length = MAX_CLASS_BITS_TOTAL
  let activeClassMask = 0
  let activeClassMaskHi = 0
  const overflowClassArms: Array<{
    classId: number
    arms: ResolvedSimpleArm[]
  }> = []

  buckets.byClass.forEach((arms, key) => {
    const cid = snap.classIds.get(key)
    if (cid === undefined) {
      return
    }
    const resolved = resolveArmList(engine, arms, snap)
    if (resolved.length === 0) {
      return
    }
    if (cid < MAX_CLASS_BITS) {
      byClassBit[cid] = resolved
      activeClassMask |= 1 << cid
    } else if (cid < MAX_CLASS_BITS_TOTAL) {
      byClassBit[cid] = resolved
      activeClassMaskHi |= 1 << (cid - MAX_CLASS_BITS)
    } else {
      overflowClassArms[overflowClassArms.length] = {
        classId: cid,
        arms: resolved,
      }
    }
  })

  const universal = resolveArmList(engine, buckets.universal, snap)

  return {
    byIdInt,
    byTagInt,
    byClassBit,
    activeClassMask,
    activeClassMaskHi,
    overflowClassArms,
    universal,
  }
}

function appendResolved(
  out: ResolvedSimpleArm[],
  list: ResolvedSimpleArm[] | undefined,
): void {
  if (!list) {
    return
  }
  for (let i = 0, len = list.length; i < len; i++) {
    out[out.length] = list[i]!
  }
}

/**
 * Collects candidate resolved arms for dense node `d` purely from integer SoA
 * arrays (`idId`, `classBits`, `classBitsHi`, `tagId`) with ZERO DOM reads and
 * ZERO closure allocations.
 */
export function collectResolvedCandidateArms(
  resolved: ResolvedSnapBuckets,
  snap: SoaSnapshot,
  d: number,
  out: ResolvedSimpleArm[],
): void {
  out.length = 0
  if (resolved.byIdInt.size > 0) {
    const iid = snap.idId[d]!
    if (iid > 0) {
      appendResolved(out, resolved.byIdInt.get(iid))
    }
  }
  let loHits = snap.classBits[d]! & resolved.activeClassMask
  while (loHits !== 0) {
    const lsb = loHits & -loHits
    const bit = 31 - Math.clz32(lsb)
    appendResolved(out, resolved.byClassBit[bit])
    loHits ^= lsb
  }
  const hiWord = snap.classBitsHi[d]!
  let hiHits = hiWord & resolved.activeClassMaskHi
  while (hiHits !== 0) {
    const lsb = hiHits & -hiHits
    const bit = MAX_CLASS_BITS + (31 - Math.clz32(lsb))
    appendResolved(out, resolved.byClassBit[bit])
    hiHits ^= lsb
  }
  if (
    resolved.overflowClassArms.length > 0 &&
    (hiWord & OVERFLOW_CLASS_FLAG) !== 0
  ) {
    for (let i = 0, len = resolved.overflowClassArms.length; i < len; i++) {
      const entry = resolved.overflowClassArms[i]!
      if (hasOverflowClass(snap, d, entry.classId)) {
        appendResolved(out, entry.arms)
      }
    }
  }
  if (resolved.byTagInt.length > 0) {
    const tid = snap.tagId[d]!
    if (tid > 0) {
      appendResolved(out, resolved.byTagInt[tid])
    }
  }
  appendResolved(out, resolved.universal)
}

function matchesSimpleResolved(
  r: ResolvedSimpleArm,
  snap: SoaSnapshot,
  d: number,
): boolean {
  if (r.wantTagId !== 0 && snap.tagId[d] !== r.wantTagId) {
    return false
  }
  if (r.wantIdId !== 0 && snap.idId[d] !== r.wantIdId) {
    return false
  }
  if (
    r.wantClassMask !== 0 &&
    (snap.classBits[d]! & r.wantClassMask) !== r.wantClassMask
  ) {
    return false
  }
  if (
    r.wantClassMaskHi !== 0 &&
    (snap.classBitsHi[d]! & r.wantClassMaskHi) !== r.wantClassMaskHi
  ) {
    return false
  }
  const ov = r.wantOverflowIds
  if (ov !== null) {
    for (let i = 0, len = ov.length; i < len; i++) {
      if (!hasOverflowClass(snap, d, ov[i]!)) {
        return false
      }
    }
  }
  return true
}

/**
 * Evaluates a resolved arm against dense node `d` in `snap`, returning `-1`
 * when pruned by the ancestor Bloom filter, `1` on match, or `0` on miss.
 */
export function evalResolvedArm(
  engine: EngineState,
  r: ResolvedSimpleArm,
  snap: SoaSnapshot,
  d: number,
): -1 | 0 | 1 {
  if (r.simple) {
    return matchesSimpleResolved(r, snap, d) ? 1 : 0
  }
  const { arm } = r
  if (
    (arm.ancestorBloomLo !== 0 || arm.ancestorBloomHi !== 0) &&
    !ancestorBloomMayMatch(
      snap.ancestorBloomLo,
      snap.ancestorBloomHi,
      d,
      arm.ancestorBloomLo,
      arm.ancestorBloomHi,
    )
  ) {
    return -1
  }
  if (
    r.soaArm !== null &&
    (r.soaFormFlags === null || engine.doc.designMode !== 'on')
  ) {
    return matchesArm({ engine, snap, formFlags: r.soaFormFlags }, d, r.soaArm)
      ? 1
      : 0
  }
  return engine.matchPublic(arm.branch, snap.nodes[d]!) ? 1 : 0
}

/**
 * Advances the deduplication stamp, clearing `seenStamp` on 32-bit wraparound.
 */
export function nextStamp(seenStamp: Uint32Array, current: number): number {
  const next = (current + 1) >>> 0
  if (next === 0) {
    seenStamp.fill(0)
    return 1
  }
  return next
}
