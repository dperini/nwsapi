import { ancestorBloomMayMatch } from '../cache/soa/bloom.mts'
import { hasOverflowClass, MAX_CLASS_BITS } from '../cache/soa/buckets.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { EngineState } from '../state/types.mts'
import type { CompiledRuleArm, CompiledRuleBuckets } from './compile.mts'

export interface ResolvedSimpleArm {
  arm: CompiledRuleArm
  simple: boolean
  impossible: boolean
  wantTagId: number
  wantIdId: number
  wantClassMask: number
  wantOverflowIds: number[] | null
}

export interface ResolvedSnapBuckets {
  byIdInt: Map<number, ResolvedSimpleArm[]>
  byTagInt: Array<ResolvedSimpleArm[] | undefined>
  byClassBit: Array<ResolvedSimpleArm[] | undefined>
  activeClassMask: number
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
    wantOverflowIds: null,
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

function resolveArmForSnap(
  arm: CompiledRuleArm,
  snap: SoaSnapshot,
): ResolvedSimpleArm {
  if (!arm.isSimpleCompound) {
    return {
      arm,
      simple: false,
      impossible: false,
      wantTagId: 0,
      wantIdId: 0,
      wantClassMask: 0,
      wantOverflowIds: null,
    }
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
  let wantOverflowIds: number[] | null = null
  for (let i = 0, len = arm.simpleClasses.length; i < len; i++) {
    const cid = snap.classIds.get(arm.simpleClasses[i]!)
    if (cid === undefined) {
      return makeImpossibleArm(arm)
    }
    if (cid < MAX_CLASS_BITS) {
      wantClassMask |= 1 << cid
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
    wantOverflowIds,
  }
}

function resolveArmList(
  arms: CompiledRuleArm[],
  snap: SoaSnapshot,
): ResolvedSimpleArm[] {
  const resolved: ResolvedSimpleArm[] = []
  for (let i = 0, len = arms.length; i < len; i++) {
    const r = resolveArmForSnap(arms[i]!, snap)
    if (!r.impossible) {
      resolved[resolved.length] = r
    }
  }
  return resolved
}

/**
 * Resolves compiled rule buckets into snapshot-local integer IDs and class
 * bitmasks for fast pure-SoA dispatch.
 */
export function buildResolvedSnapBuckets(
  buckets: CompiledRuleBuckets,
  snap: SoaSnapshot,
): ResolvedSnapBuckets {
  const byIdInt = new Map<number, ResolvedSimpleArm[]>()
  buckets.byId.forEach((arms, key) => {
    const idInt = snap.idIds.get(key)
    if (idInt === undefined) {
      return
    }
    const resolved = resolveArmList(arms, snap)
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
    const resolved = resolveArmList(arms, snap)
    if (resolved.length > 0) {
      byTagInt[tid] = resolved
    }
  })

  const byClassBit: Array<ResolvedSimpleArm[] | undefined> = []
  byClassBit.length = MAX_CLASS_BITS
  let activeClassMask = 0
  const overflowClassArms: Array<{
    classId: number
    arms: ResolvedSimpleArm[]
  }> = []

  buckets.byClass.forEach((arms, key) => {
    const cid = snap.classIds.get(key)
    if (cid === undefined) {
      return
    }
    const resolved = resolveArmList(arms, snap)
    if (resolved.length === 0) {
      return
    }
    if (cid < MAX_CLASS_BITS) {
      byClassBit[cid] = resolved
      activeClassMask |= 1 << cid
    } else {
      overflowClassArms[overflowClassArms.length] = {
        classId: cid,
        arms: resolved,
      }
    }
  })

  const universal = resolveArmList(buckets.universal, snap)

  return {
    byIdInt,
    byTagInt,
    byClassBit,
    activeClassMask,
    overflowClassArms,
    universal,
  }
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
    if (r.wantTagId !== 0 && snap.tagId[d] !== r.wantTagId) {
      return 0
    }
    if (r.wantIdId !== 0 && snap.idId[d] !== r.wantIdId) {
      return 0
    }
    if (
      r.wantClassMask !== 0 &&
      (snap.classBits[d]! & r.wantClassMask) !== r.wantClassMask
    ) {
      return 0
    }
    const ov = r.wantOverflowIds
    if (ov !== null) {
      for (let i = 0, len = ov.length; i < len; i++) {
        if (!hasOverflowClass(snap, d, ov[i]!)) {
          return 0
        }
      }
    }
    return 1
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

function checkResolvedList(
  engine: EngineState,
  list: ResolvedSimpleArm[],
  snap: SoaSnapshot,
  d: number,
  seenStamp: Uint32Array,
  stamp: number,
  matches: Element[][],
): number {
  let pruned = 0
  const el = snap.nodes[d]!
  for (let i = 0, len = list.length; i < len; i++) {
    const r = list[i]!
    const idx = r.arm.index
    if (seenStamp[idx] === stamp) {
      continue
    }
    const res = evalResolvedArm(engine, r, snap, d)
    if (res === -1) {
      pruned++
    } else if (res === 1) {
      seenStamp[idx] = stamp
      const bucket = matches[idx]!
      bucket[bucket.length] = el
    }
  }
  return pruned
}

function checkSnapClasses(
  engine: EngineState,
  snap: SoaSnapshot,
  d: number,
  hitBitsArg: number,
  resolved: ResolvedSnapBuckets,
  seenStamp: Uint32Array,
  stamp: number,
  matches: Element[][],
): number {
  let pruned = 0
  let hitBits = hitBitsArg
  const { byClassBit, overflowClassArms } = resolved
  while (hitBits !== 0) {
    const lsb = hitBits & -hitBits
    const cList = byClassBit[31 - Math.clz32(lsb)]
    if (cList !== undefined) {
      pruned += checkResolvedList(
        engine,
        cList,
        snap,
        d,
        seenStamp,
        stamp,
        matches,
      )
    }
    hitBits ^= lsb
  }
  for (let i = 0, len = overflowClassArms.length; i < len; i++) {
    const ov = overflowClassArms[i]!
    if (hasOverflowClass(snap, d, ov.classId)) {
      pruned += checkResolvedList(
        engine,
        ov.arms,
        snap,
        d,
        seenStamp,
        stamp,
        matches,
      )
    }
  }
  return pruned
}

/**
 * Evaluates all candidate resolved arms for dense snapshot node `d`.
 */
export function scanSnapNode(
  engine: EngineState,
  snap: SoaSnapshot,
  d: number,
  resolved: ResolvedSnapBuckets,
  seenStamp: Uint32Array,
  stampRef: { value: number },
  matches: Element[][],
): number {
  const { byIdInt, byTagInt, activeClassMask, overflowClassArms, universal } =
    resolved
  const hasOverflow = overflowClassArms.length > 0
  const hasUniversal = universal.length > 0
  const iid = byIdInt.size > 0 ? snap.idId[d]! : 0
  const idList = iid !== 0 ? byIdInt.get(iid) : undefined
  const tagList = byTagInt[snap.tagId[d]!]
  const hitBits = snap.classBits[d]! & activeClassMask
  if (
    idList === undefined &&
    tagList === undefined &&
    hitBits === 0 &&
    !hasOverflow &&
    !hasUniversal
  ) {
    return 0
  }
  const stamp = nextStamp(seenStamp, stampRef.value)
  stampRef.value = stamp
  let pruned = 0
  if (idList !== undefined) {
    pruned += checkResolvedList(
      engine,
      idList,
      snap,
      d,
      seenStamp,
      stamp,
      matches,
    )
  }
  if (hitBits !== 0 || hasOverflow) {
    pruned += checkSnapClasses(
      engine,
      snap,
      d,
      hitBits,
      resolved,
      seenStamp,
      stamp,
      matches,
    )
  }
  if (tagList !== undefined) {
    pruned += checkResolvedList(
      engine,
      tagList,
      snap,
      d,
      seenStamp,
      stamp,
      matches,
    )
  }
  if (hasUniversal) {
    pruned += checkResolvedList(
      engine,
      universal,
      snap,
      d,
      seenStamp,
      stamp,
      matches,
    )
  }
  return pruned
}
