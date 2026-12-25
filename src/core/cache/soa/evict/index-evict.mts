import { MAX_CLASS_BITS } from '../buckets.mts'
import type { SoaSnapshot } from '../types.mts'
import { handleAttrPlanEntry, handleClassPlanEntry } from './evict.mts'
import { getPlanIndex, nextPlanEvictStamp } from './plan-index.mts'
import type { PlanIndexEntry } from './plan-index.mts'

function visitClassPlanBucket(
  snap: SoaSnapshot,
  list: PlanIndexEntry[] | undefined,
  stamp: number,
  diffLo: number,
  diffHi: number,
  overflowChanged: boolean,
  newClassInterned: boolean,
  deltaDense: number,
): void {
  if (list === undefined) {
    return
  }
  let i = 0
  while (i < list.length) {
    const entry = list[i]!
    if (!entry.alive) {
      const last = list.pop()!
      if (i < list.length) {
        list[i] = last
      }
      continue
    }
    if (entry.stamp !== stamp) {
      entry.stamp = stamp
      handleClassPlanEntry(
        snap,
        entry,
        diffLo,
        diffHi,
        overflowChanged,
        newClassInterned,
        deltaDense,
      )
      if (!entry.alive) {
        const last = list.pop()!
        if (i < list.length) {
          list[i] = last
        }
        continue
      }
    }
    i++
  }
}

function visitAttrPlanBucket(
  snap: SoaSnapshot,
  list: PlanIndexEntry[] | undefined,
  stamp: number,
  attrLower: string,
  affectsForm: boolean,
  deltaDense: number,
): void {
  if (list === undefined) {
    return
  }
  let i = 0
  while (i < list.length) {
    const entry = list[i]!
    if (!entry.alive) {
      const last = list.pop()!
      if (i < list.length) {
        list[i] = last
      }
      continue
    }
    if (entry.stamp !== stamp) {
      entry.stamp = stamp
      handleAttrPlanEntry(snap, entry, attrLower, affectsForm, deltaDense)
      if (!entry.alive) {
        const last = list.pop()!
        if (i < list.length) {
          list[i] = last
        }
        continue
      }
    }
    i++
  }
}

/**
 * Selectively evicts (or marks dirty for subtree delta-patching) cached plans
 * whose class dependency bitmasks intersect `(diffLo, diffHi)` or
 * overflow/new-class flags using the O(1) inverted dependency index.
 */
export function evictPlansForClassDiff(
  snap: SoaSnapshot,
  diffLo: number,
  diffHi: number,
  overflowChanged: boolean,
  newClassInterned: boolean,
  mutatedDense = -1,
): void {
  const idx = getPlanIndex(snap)
  if (idx === null) {
    return
  }
  const deltaDense = overflowChanged || newClassInterned ? -1 : mutatedDense
  const stamp = nextPlanEvictStamp(idx)
  const byBit = idx.byClassBit
  let lo = diffLo
  while (lo !== 0) {
    const lsb = lo & -lo
    visitClassPlanBucket(
      snap,
      byBit[31 - Math.clz32(lsb)],
      stamp,
      diffLo,
      diffHi,
      overflowChanged,
      newClassInterned,
      deltaDense,
    )
    lo ^= lsb
  }
  let hi = diffHi
  while (hi !== 0) {
    const lsb = hi & -hi
    visitClassPlanBucket(
      snap,
      byBit[MAX_CLASS_BITS + (31 - Math.clz32(lsb))],
      stamp,
      diffLo,
      diffHi,
      overflowChanged,
      newClassInterned,
      deltaDense,
    )
    hi ^= lsb
  }
  if (idx.byClassWild.length > 0) {
    visitClassPlanBucket(
      snap,
      idx.byClassWild,
      stamp,
      diffLo,
      diffHi,
      overflowChanged,
      newClassInterned,
      deltaDense,
    )
  }
}

/**
 * Selectively evicts (or marks dirty for subtree delta-patching) cached
 * `resolvedPlans`/`elemPlans` entries that depend on `attrLower` (or form
 * state when `affectsForm` is true) using the O(1) inverted dependency index.
 */
export function selectivelyClearPlansForAttr(
  snap: SoaSnapshot,
  attrLower: string,
  affectsForm: boolean,
  mutatedDense = -1,
): void {
  const idx = getPlanIndex(snap)
  if (idx === null) {
    return
  }
  const deltaDense = affectsForm || attrLower === 'id' ? -1 : mutatedDense
  const stamp = nextPlanEvictStamp(idx)
  visitAttrPlanBucket(
    snap,
    idx.byAttr.get(attrLower),
    stamp,
    attrLower,
    affectsForm,
    deltaDense,
  )
  if (attrLower === 'id' && idx.byId.length > 0) {
    visitAttrPlanBucket(
      snap,
      idx.byId,
      stamp,
      attrLower,
      affectsForm,
      deltaDense,
    )
  }
  if (affectsForm && idx.byForm.length > 0) {
    visitAttrPlanBucket(
      snap,
      idx.byForm,
      stamp,
      attrLower,
      affectsForm,
      deltaDense,
    )
  }
}
