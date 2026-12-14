import { MAX_CLASS_BITS, MAX_CLASS_BITS_TOTAL } from '../buckets.mts'
import type { SoaSnapshot } from '../types.mts'
import type { EvictablePlan } from './evict.mts'

export interface PlanIndexEntry {
  key: string
  plan: EvictablePlan
  isElem: boolean
  alive: boolean
  stamp: number
}

export interface PlanDepIndex {
  byClassBit: Array<PlanIndexEntry[] | undefined>
  byClassWild: PlanIndexEntry[]
  byAttr: Map<string, PlanIndexEntry[]>
  byForm: PlanIndexEntry[]
  byId: PlanIndexEntry[]
  bySubjTag: Array<PlanIndexEntry[] | undefined>
  bySubjWild: PlanIndexEntry[]
  evictStamp: number
}

function getOrCreatePlanIndex(snap: SoaSnapshot): PlanDepIndex {
  let idx = snap._planIndex as PlanDepIndex | null
  if (idx !== null) {
    return idx
  }
  const byClassBit: Array<PlanIndexEntry[] | undefined> = []
  byClassBit.length = MAX_CLASS_BITS_TOTAL
  idx = {
    byClassBit,
    byClassWild: [],
    byAttr: new snap.MapCtor<string, PlanIndexEntry[]>(),
    byForm: [],
    byId: [],
    bySubjTag: [],
    bySubjWild: [],
    evictStamp: 0,
  }
  snap._planIndex = idx
  return idx
}

export function getPlanIndex(snap: SoaSnapshot): PlanDepIndex | null {
  return snap._planIndex as PlanDepIndex | null
}

export function tombstonePlanEntry(val: unknown): void {
  if (val && typeof val === 'object') {
    const entry = (val as EvictablePlan)._idxEntry
    if (entry) {
      entry.alive = false
      ;(val as EvictablePlan)._idxEntry = null
    }
  }
}

function addClassMaskEntries(
  byClassBit: Array<PlanIndexEntry[] | undefined>,
  mask: number,
  baseBit: number,
  entry: PlanIndexEntry,
): void {
  let bits = mask
  while (bits !== 0) {
    const lsb = bits & -bits
    const slot = baseBit + (31 - Math.clz32(lsb))
    let list = byClassBit[slot]
    if (list === undefined) {
      list = []
      byClassBit[slot] = list
    }
    list[list.length] = entry
    bits ^= lsb
  }
}

function indexPlanAttrs(
  idx: PlanDepIndex,
  attrs: string[] | null | undefined,
  entry: PlanIndexEntry,
): void {
  if (!attrs || attrs.length === 0) {
    return
  }
  for (let i = 0, len = attrs.length; i < len; i++) {
    const name = attrs[i]!
    let list = idx.byAttr.get(name)
    if (list === undefined) {
      list = []
      idx.byAttr.set(name, list)
    }
    list[list.length] = entry
  }
}

function isSimpleSubjTagPlan(plan: EvictablePlan): boolean {
  return (
    (plan.subjTagId ?? 0) > 0 &&
    !plan.depPosEnd &&
    !plan.subjWildcard &&
    !plan.subjTagUnknown &&
    !plan.depUnknownTag &&
    !plan.subjClassUnknown &&
    !plan.depUnknownClass &&
    !plan.depHasChild &&
    !plan.depForm
  )
}

function indexPlanSubject(
  idx: PlanDepIndex,
  plan: EvictablePlan,
  entry: PlanIndexEntry,
): void {
  if (isSimpleSubjTagPlan(plan)) {
    const sTag = plan.subjTagId!
    let list = idx.bySubjTag[sTag]
    if (list === undefined) {
      list = []
      idx.bySubjTag[sTag] = list
    }
    list[list.length] = entry
  } else {
    idx.bySubjWild[idx.bySubjWild.length] = entry
  }
}

export function registerPlanIndex(
  snap: SoaSnapshot,
  key: string,
  plan: EvictablePlan | null,
  isElem: boolean,
): void {
  if (plan === null) {
    return
  }
  const idx = getOrCreatePlanIndex(snap)
  const entry: PlanIndexEntry = { key, plan, isElem, alive: true, stamp: 0 }
  plan._idxEntry = entry
  if ((plan.depClassLo ?? 0) !== 0) {
    addClassMaskEntries(idx.byClassBit, plan.depClassLo!, 0, entry)
  }
  if ((plan.depClassHi ?? 0) !== 0) {
    addClassMaskEntries(idx.byClassBit, plan.depClassHi!, MAX_CLASS_BITS, entry)
  }
  if (plan.depAllClasses || plan.depClassOverflow || plan.depUnknownClass) {
    idx.byClassWild[idx.byClassWild.length] = entry
  }
  if (plan.depId) {
    idx.byId[idx.byId.length] = entry
  }
  if (plan.depForm) {
    idx.byForm[idx.byForm.length] = entry
  }
  indexPlanAttrs(idx, plan.depAttrs, entry)
  indexPlanSubject(idx, plan, entry)
}

export function nextPlanEvictStamp(idx: PlanDepIndex): number {
  const next = (idx.evictStamp + 1) >>> 0
  if (next !== 0) {
    idx.evictStamp = next
    return next
  }
  idx.evictStamp = 1
  return 1
}

export function visitPlanBucket(
  list: PlanIndexEntry[] | undefined,
  stamp: number,
  onEntry: (entry: PlanIndexEntry) => void,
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
      onEntry(entry)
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

export function visitSubjRangeEntries(
  snap: SoaSnapshot,
  idx: PlanDepIndex,
  startIdx: number,
  endIdx: number,
  onEntry: (entry: PlanIndexEntry) => void,
): void {
  const stamp = nextPlanEvictStamp(idx)
  const byTag = idx.bySubjTag
  for (let d = startIdx; d < endIdx; d++) {
    visitPlanBucket(byTag[snap._tagId[d]!], stamp, onEntry)
  }
  if (idx.bySubjWild.length > 0) {
    visitPlanBucket(idx.bySubjWild, stamp, onEntry)
  }
}
