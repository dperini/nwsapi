import {
  patchAttrIndexEntry,
  patchAttrIndexEntryWithVal,
  patchSortedInt32InPlace,
} from '../attr.mts'
import { setBitsetBit } from '../bitset.mts'
import {
  internName,
  MAX_CLASS_BITS,
  MAX_CLASS_BITS_TOTAL,
} from '../buckets.mts'
import { patchBucketByEnterKey } from '../euler/euler.mts'
import {
  clearPlanCaches,
  evictPlansForClassDiff,
  selectivelyClearPlansForAttr,
} from '../evict/evict.mts'
import {
  patchAttr,
  patchClassWithOverflow,
  resetLastPatchClassDiff,
  setLastPatchClassDiff,
} from '../incremental.mts'
import { asciiLower, getNodeDense } from '../snapshot.mts'
import type { SoaSnapshot } from '../snapshot.mts'
import { recomputeSubtreeBlooms } from '../splice.mts'

const XHTML_NS = 'http://www.w3.org/1999/xhtml'
const FORM_ATTR_SET = new Set([
  'disabled',
  'readonly',
  'required',
  'type',
  'contenteditable',
])

function flipFastClassBit(
  snap: SoaSnapshot,
  d: number,
  cid: number,
  present: boolean,
): number {
  const isHi = cid >= MAX_CLASS_BITS
  const mask = 1 << (isHi ? cid - MAX_CLASS_BITS : cid)
  const col = isHi ? snap.classBitsHi : snap.classBits
  const oldWord = col[d]!
  if (((oldWord & mask) !== 0) === present) {
    return 0
  }
  col[d] = present ? oldWord | mask : oldWord & ~mask
  if (isHi) {
    snap.overflowMembership = null
  }
  const existing = snap.classBuckets[cid]
  if (existing !== undefined) {
    snap.classBuckets[cid] =
      snap.enterKey !== null
        ? patchBucketByEnterKey(existing, snap.enterKey, d, present)
        : patchSortedInt32InPlace(existing, d, present)
  }
  const bs = snap.classBitsets[cid]
  if (bs !== undefined) {
    setBitsetBit(bs, d, present)
  }
  return mask
}

/**
 * Fast-path single-token `classList.toggle/add/remove(tok)` patch: flips 1 bit
 * directly in `classBits`/`classBitsHi` + buckets + bitsets with ZERO DOM
 * reads and ZERO className re-tokenization.
 */
export function patchSingleClassToken(
  snap: SoaSnapshot,
  el: Element,
  d: number,
  token: string,
  present: boolean,
): boolean {
  resetLastPatchClassDiff()
  const hasAttrIdx = snap.attrIndex !== null && snap.attrIndex.has('class')
  const attrChanged = hasAttrIdx
    ? patchAttrIndexEntry(snap, 'class', d, el)
    : false
  snap.attrGens.set('class', (snap.attrGens.get('class') ?? 0) + 1)

  let cid = snap.classIds.get(token)
  let newClassInterned = false
  if (cid === undefined) {
    if (!present) {
      if (attrChanged) {
        evictPlansForClassDiff(snap, 0, 0, false, false, d)
      }
      snap.classGen++
      snap.generation++
      snap.incrementalPatches++
      return true
    }
    cid = snap.classIds.size
    snap.classIds.set(token, cid)
    newClassInterned = true
  }
  if (cid >= MAX_CLASS_BITS_TOTAL) {
    return patchClassWithOverflow(snap, el, d)
  }

  const mask = flipFastClassBit(snap, d, cid, present)
  const diffLo = cid < MAX_CLASS_BITS ? mask : 0
  const diffHi = cid >= MAX_CLASS_BITS ? mask : 0
  setLastPatchClassDiff(diffLo, diffHi, false)

  if (mask !== 0) {
    evictPlansForClassDiff(snap, diffLo, diffHi, false, newClassInterned, d)
    recomputeSubtreeBlooms(snap, d)
  } else if (attrChanged) {
    evictPlansForClassDiff(snap, 0, 0, false, false, d)
  }
  snap.classGen++
  snap.generation++
  snap.incrementalPatches++
  return true
}

function patchClassOrIdWithVal(
  snap: SoaSnapshot,
  el: Element,
  d: number,
  lower: string,
  hasAttrIdx: boolean,
  newVal: string | null,
): boolean {
  snap.attrGens.set(lower, (snap.attrGens.get(lower) ?? 0) + 1)
  const attrChanged = hasAttrIdx
    ? patchAttrIndexEntryWithVal(snap, lower, d, newVal)
    : false
  if (lower === 'class') {
    return patchClassWithOverflow(snap, el, d, newVal ?? '')
  }
  const newId = newVal ? internName(snap.idIds, newVal) : 0
  if (snap.idId[d] !== newId) {
    snap.idId[d] = newId
    snap.idBuckets = null
    selectivelyClearPlansForAttr(snap, lower, false)
    recomputeSubtreeBlooms(snap, d)
  } else if (attrChanged) {
    selectivelyClearPlansForAttr(snap, lower, false)
  }
  snap.idGen++
  snap.generation++
  snap.incrementalPatches++
  return true
}

/**
 * Incrementally patches an `attributes` mutation using a pre-captured JS
 * payload (`setAttribute`/`removeAttribute`), avoiding `el.getAttribute()` DOM
 * reads completely on HTML elements.
 */
export function patchAttrWithVal(
  snap: SoaSnapshot,
  target: Node,
  attrName: string,
  newVal: string | null,
): boolean {
  resetLastPatchClassDiff()
  if (target.nodeType !== 1) {
    return true
  }
  const el = target as Element
  const lower = asciiLower(attrName)
  if (attrName !== lower && el.namespaceURI !== XHTML_NS) {
    return patchAttr(snap, target, attrName)
  }
  const d = getNodeDense(snap, el)
  if (d === undefined) {
    return true
  }
  const hasAttrIdx = snap.attrIndex !== null && snap.attrIndex.has(lower)
  if (lower === 'class' || lower === 'id') {
    return patchClassOrIdWithVal(snap, el, d, lower, hasAttrIdx, newVal)
  }
  const affectsForm = FORM_ATTR_SET.has(lower)
  const changed = hasAttrIdx
    ? patchAttrIndexEntryWithVal(snap, lower, d, newVal)
    : true
  if (changed) {
    if (affectsForm) {
      snap.formFlags = null
      snap.formEditableReady = false
      clearPlanCaches(snap)
    } else {
      selectivelyClearPlansForAttr(snap, lower, false, d)
    }
  }
  snap.attrGens.set(lower, (snap.attrGens.get(lower) ?? 0) + 1)
  snap.generation++
  snap.incrementalPatches++
  return true
}
