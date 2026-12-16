import { setBitsetBit } from '../bitset/bitset.mts'
import {
  MAX_CLASS_BITS,
  OVERFLOW_CLASS_FLAG,
  updateParentChildrenOnRemove,
} from '../buckets.mts'
import {
  compactEulerToDense,
  enterEulerMode,
  patchBucketByEnterKey,
} from './euler.mts'
import { evictPlansForEulerEdit } from '../evict/splice.mts'
import { patchFormFlagsOnEulerSlots } from '../form.mts'
import { patchAttrIndexEulerRemove } from '../patch/euler.mts'
import type { SoaSnapshot } from '../types.mts'

const SINGLE_REMOVE_BUF = [0]

function patchBucketEntry(
  buckets: Array<Int32Array | undefined>,
  id: number,
  enterKey: Float64Array,
  slot: number,
  add: boolean,
): void {
  const b = buckets[id]
  if (b !== undefined) {
    buckets[id] = patchBucketByEnterKey(b, enterKey, slot, add)
  } else if (add) {
    const backing = new Int32Array(new ArrayBuffer(8 * 4), 0, 1)
    backing[0] = slot
    buckets[id] = backing
  }
}

function patchClassMaskForSlot(
  snap: SoaSnapshot,
  enterKey: Float64Array,
  slot: number,
  maskWord: number,
  baseCid: number,
  add: boolean,
): void {
  let bits = maskWord
  while (bits !== 0) {
    const lsb = bits & -bits
    const bit = baseCid + (31 - Math.clz32(lsb))
    const b = snap.classBuckets[bit]
    if (b !== undefined) {
      snap.classBuckets[bit] = patchBucketByEnterKey(b, enterKey, slot, add)
    }
    const bs = snap.classBitsets[bit]
    if (bs !== undefined) {
      setBitsetBit(bs, slot, add)
    }
    bits ^= lsb
  }
}

export function patchBucketsForSlot(
  snap: SoaSnapshot,
  slot: number,
  add: boolean,
): void {
  const enterKey = snap.enterKey!
  const tid = snap.tagId[slot]!
  if (tid > 0) {
    if (snap.tagBuckets !== null) {
      patchBucketEntry(snap.tagBuckets, tid, enterKey, slot, add)
    }
    const bs = snap.tagBitsets?.[tid]
    if (bs !== undefined) {
      setBitsetBit(bs, slot, add)
    }
  }
  const iid = snap.idId[slot]!
  if (iid > 0 && snap.idBuckets !== null) {
    patchBucketEntry(snap.idBuckets, iid, enterKey, slot, add)
  }
  patchClassMaskForSlot(snap, enterKey, slot, snap.classBits[slot]!, 0, add)
  const rawHi = snap.classBitsHi[slot]!
  patchClassMaskForSlot(
    snap,
    enterKey,
    slot,
    rawHi & ~OVERFLOW_CLASS_FLAG,
    MAX_CLASS_BITS,
    add,
  )
  if (!add && (rawHi & OVERFLOW_CLASS_FLAG) !== 0 && snap.overflowClassNodes) {
    snap.overflowClassNodes.forEach((bucket, cid) => {
      const next = patchBucketByEnterKey(bucket, enterKey, slot, false)
      if (next.length === 0) {
        snap.overflowClassNodes!.delete(cid)
      } else {
        snap.overflowClassNodes!.set(cid, next)
      }
    })
  }
  snap.overflowMembership = null
}

function removeOutOfOrderSlot(snap: SoaSnapshot, slot: number): void {
  const list = snap.outOfOrderSlots
  const len = list.length
  if (len === 0) {
    return
  }
  const enterKey = snap.enterKey!
  const key = enterKey[slot]!
  let lo = 0
  let hi = len
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (enterKey[list[mid]!]! < key) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  if (lo < len && list[lo] === slot) {
    list.splice(lo, 1)
    if (list.length === 0) {
      snap.hasOutOfOrder = false
    }
  }
}

function collectSubtreeSlots(
  snap: SoaSnapshot,
  d: number,
  maxRemoved: number,
): number[] | null {
  const removed: number[] = []
  const { firstChildIdx, nextSiblingIdx, parentIdx } = snap
  let cur = d
  while (cur >= 0) {
    if (removed.length >= maxRemoved) {
      return null
    }
    removed[removed.length] = cur
    const fc = firstChildIdx[cur]!
    if (fc >= 0) {
      cur = fc
      continue
    }
    if (cur === d) {
      break
    }
    let next = nextSiblingIdx[cur]!
    while (next < 0) {
      const p = parentIdx[cur]!
      if (p < 0 || p === d) {
        return removed
      }
      cur = p
      next = nextSiblingIdx[cur]!
    }
    cur = next
  }
  return removed
}

function tombstoneRemovedSlots(snap: SoaSnapshot, removed: number[]): void {
  const slotAlive = snap.slotAlive!
  const nodeMap = snap.nodeToDense
  for (let i = 0, len = removed.length; i < len; i++) {
    const s = removed[i]!
    const el = snap.nodes[s]
    if (nodeMap !== null && el !== undefined) {
      nodeMap.delete(el)
    }
    snap.nodes[s] = undefined as unknown as Element
    slotAlive[s] = 0
    snap.liveCount--
    snap._parentIdx[s] = -1
    snap._firstChildIdx[s] = -1
    snap._nextSiblingIdx[s] = -1
    snap._prevSiblingIdx[s] = -1
    removeOutOfOrderSlot(snap, s)
    snap.freeSlots[snap.freeSlots.length] = s
  }
}

/**
 * O(k) mid-tree subtree remove in Stable-Slot Euler mode.
 */
export function eulerRemoveSubtree(
  snap: SoaSnapshot,
  d: number,
  maxRemoved: number,
): number {
  if (d < 0 || d >= snap.nodes.length) {
    return 0
  }
  if (snap.parentIdx[d]! < 0) {
    return -1
  }
  if (snap.isDenseOrdered) {
    enterEulerMode(snap)
  }
  const slotAlive = snap.slotAlive!
  if (slotAlive[d] !== 1) {
    return 0
  }
  let removed: number[] | null
  if (snap.firstChildIdx[d]! < 0) {
    if (maxRemoved < 1) {
      return -1
    }
    SINGLE_REMOVE_BUF[0] = d
    removed = SINGLE_REMOVE_BUF
  } else {
    removed = collectSubtreeSlots(snap, d, maxRemoved)
    if (removed === null) {
      return -1
    }
  }
  const parent = snap.parentIdx[d]!
  const prevSib = snap.prevSiblingIdx[d]!
  const nextSib = snap.nextSiblingIdx[d]!
  if (prevSib >= 0) {
    snap._nextSiblingIdx[prevSib] = nextSib
  } else if (parent >= 0) {
    snap._firstChildIdx[parent] = nextSib
  }
  if (nextSib >= 0) {
    snap._prevSiblingIdx[nextSib] = prevSib
  }
  if (parent >= 0) {
    updateParentChildrenOnRemove(snap, parent, nextSib)
  }
  for (let i = 0, len = removed.length; i < len; i++) {
    patchBucketsForSlot(snap, removed[i]!, false)
  }
  patchAttrIndexEulerRemove(snap, removed)
  patchFormFlagsOnEulerSlots(snap, removed, false)
  evictPlansForEulerEdit(snap, removed, false, false, false)
  tombstoneRemovedSlots(snap, removed)
  if (snap.freeSlots.length > Math.max(64, snap.nodes.length >>> 2)) {
    compactEulerToDense(snap)
  }
  return removed.length
}
