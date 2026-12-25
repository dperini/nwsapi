import type { SoaSnapshot } from '../types.mts'
import {
  clearPlanElemCaches,
  hasPlanElemCaches,
  tryEulerSingleInsertDelta,
  tryEulerSingleRemoveDelta,
} from './euler.mts'
import type { EvictablePlan } from './evict.mts'
import {
  getPlanIndex,
  tombstonePlanEntry,
  visitOwnPlanEntries,
  visitSubjSlotsEntries,
} from './plan-index.mts'
import type { PlanIndexEntry } from './plan-index.mts'
import { deletePlanEntry, eulerSlotsCouldMatchPlan } from './splice.mts'

function evictEulerElemPlans(
  snap: SoaSnapshot,
  slots: number[],
  isInsert: boolean,
  newTagInterned: boolean,
  newClassInterned: boolean,
): void {
  const elemPlans = snap.elemPlans
  if (!elemPlans || elemPlans.size === 0) {
    return
  }
  elemPlans.forEach((val, key) => {
    if (
      !val ||
      typeof val !== 'object' ||
      (isInsert &&
        !eulerSlotsCouldMatchPlan(
          snap,
          val as EvictablePlan,
          slots,
          newTagInterned,
          newClassInterned,
        ))
    ) {
      return
    }
    deletePlanEntry(snap, elemPlans, key, val, true)
  })
}

export function evictPlansForEulerEdit(
  snap: SoaSnapshot,
  slots: number[],
  isInsert: boolean,
  newTagInterned: boolean,
  newClassInterned: boolean,
): void {
  const singleSlot = slots.length === 1 ? slots[0]! : -1
  const idx = getPlanIndex(snap)
  if (
    idx !== null &&
    !newTagInterned &&
    !newClassInterned &&
    slots.length <= 8
  ) {
    visitSubjSlotsEntries(
      snap,
      idx,
      slots,
      (entry: PlanIndexEntry) => {
        if (!isInsert && entry.isElem) {
          return
        }
        const p = entry.plan
        if (!eulerSlotsCouldMatchPlan(snap, p, slots, false, false)) {
          if (!isInsert && hasPlanElemCaches(p)) {
            clearPlanElemCaches(snap, p)
          }
          return
        }
        if (
          !entry.isElem &&
          singleSlot >= 0 &&
          (isInsert
            ? tryEulerSingleInsertDelta(snap, p, singleSlot, false, false)
            : tryEulerSingleRemoveDelta(snap, p, singleSlot))
        ) {
          return
        }
        if (entry.isOwn) {
          tombstonePlanEntry(p)
          return
        }
        const plans = entry.isElem ? snap.elemPlans : snap.resolvedPlans
        if (plans) {
          deletePlanEntry(snap, plans, entry.key, p, entry.isElem)
        }
      },
      !isInsert,
    )
    if (!isInsert) {
      evictEulerElemPlans(snap, slots, false, false, false)
    }
    return
  }
  const resPlans = snap.resolvedPlans
  if (resPlans && resPlans.size > 0) {
    resPlans.forEach((val, key) => {
      if (!val || typeof val !== 'object') {
        return
      }
      const p = val as EvictablePlan
      if (
        !eulerSlotsCouldMatchPlan(
          snap,
          p,
          slots,
          newTagInterned,
          newClassInterned,
        )
      ) {
        if (!isInsert && hasPlanElemCaches(p)) {
          clearPlanElemCaches(snap, p)
        }
        return
      }
      if (
        singleSlot >= 0 &&
        (isInsert
          ? tryEulerSingleInsertDelta(
              snap,
              p,
              singleSlot,
              newTagInterned,
              newClassInterned,
            )
          : tryEulerSingleRemoveDelta(snap, p, singleSlot))
      ) {
        return
      }
      deletePlanEntry(snap, resPlans, key, val, false)
    })
  }
  if (idx !== null && idx.allOwn.length > 0) {
    visitOwnPlanEntries(idx, entry => {
      const p = entry.plan
      if (
        !eulerSlotsCouldMatchPlan(
          snap,
          p,
          slots,
          newTagInterned,
          newClassInterned,
        )
      ) {
        if (!isInsert && hasPlanElemCaches(p)) {
          clearPlanElemCaches(snap, p)
        }
        return
      }
      if (
        !entry.isElem &&
        singleSlot >= 0 &&
        (isInsert
          ? tryEulerSingleInsertDelta(
              snap,
              p,
              singleSlot,
              newTagInterned,
              newClassInterned,
            )
          : tryEulerSingleRemoveDelta(snap, p, singleSlot))
      ) {
        return
      }
      tombstonePlanEntry(p)
    })
  }
  evictEulerElemPlans(snap, slots, isInsert, newTagInterned, newClassInterned)
}
