import {
  getClassBucket,
  getTagBucket,
  hasOverflowClass,
  MAX_CLASS_BITS,
  MAX_CLASS_BITS_TOTAL,
} from '../cache/soa/buckets.mts'
import { lowerBoundByEnterKey } from '../cache/soa/euler/euler.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'

import type { EngineContext, EngineState } from '../state/types.mts'

export interface ChainSeg {
  tagId: number
  classId: number
  childIdx: number
}

export interface ScoredClass {
  cls: string
  cid: number
  bucket: Int32Array | undefined
  count: number
}

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95
}

function isIdentChar(c: number): boolean {
  return isIdentStart(c) || (c >= 48 && c <= 57)
}

function isCleanIdent(ident: string): boolean {
  if (!isIdentStart(ident.charCodeAt(0))) {
    return false
  }
  for (let i = 1, len = ident.length; i < len; i++) {
    if (!isIdentChar(ident.charCodeAt(i))) {
      return false
    }
  }
  return true
}

export function escapeIdent(ident: string): string {
  const len = ident.length
  if (len === 0) {
    return ''
  }
  if (isCleanIdent(ident)) {
    return ident
  }
  let out = ''
  for (let i = 0; i < len; i++) {
    const ch = ident.charAt(i)
    const c = ident.charCodeAt(i)
    const needsEscape = i === 0 ? !isIdentStart(c) : !isIdentChar(c)
    out += needsEscape ? '\\' + ch : ch
  }
  return out
}

export function escapeAttrValue(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

export function splitClasses(raw: string): string[] {
  if (!raw) {
    return []
  }
  const tokens: string[] = []
  for (let i = 0, len = raw.length; i < len;) {
    while (i < len && raw.charCodeAt(i) <= 32) {
      i++
    }
    if (i >= len) {
      break
    }
    let end = i + 1
    while (end < len && raw.charCodeAt(end) > 32) {
      end++
    }
    tokens[tokens.length] = raw.slice(i, end)
    i = end + 1
  }
  return tokens
}

export function isUniqueMatch(
  engine: EngineState,
  selector: string,
  el: Element,
  scope: EngineContext,
): boolean {
  try {
    const hits = engine.select(selector, scope)
    return hits.length === 1 && hits[0] === el
  } catch {
    return false
  }
}

function lowerBoundInt32(arr: Int32Array, target: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid]! < target) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

function bucketRangeWindow(
  bucket: Int32Array,
  scopeStart: number,
  scopeEnd: number,
  snap?: SoaSnapshot,
): { lo: number; hi: number } {
  const fullEnd =
    // canon: ignore-next(sentinel-literal) -- JS signed 32-bit SMI infinity sentinel for selector scoring, distinct from STRPOOL_ARENA_MASK in .config/engine-constants.json
    scopeEnd >= 0x7fffffff ||
    (snap !== undefined && scopeEnd >= snap.nodes.length)
  if (scopeStart === 0 && fullEnd) {
    return { lo: 0, hi: bucket.length }
  }
  if (snap && !snap.isDenseOrdered && snap.enterKey && snap.exitKey) {
    if (scopeStart === 0) {
      return { lo: 0, hi: bucket.length }
    }
    const sd = scopeStart - 1
    const lo = lowerBoundByEnterKey(
      bucket,
      snap.enterKey,
      snap.enterKey[sd]!,
      true,
    )
    const hi = lowerBoundByEnterKey(
      bucket,
      snap.enterKey,
      snap.exitKey[sd]!,
      false,
    )
    return { lo, hi }
  }
  const lo = scopeStart === 0 ? 0 : lowerBoundInt32(bucket, scopeStart)
  const hi = fullEnd ? bucket.length : lowerBoundInt32(bucket, scopeEnd)
  return { lo, hi }
}

/**
 * O(log B) uniqueness check for a sorted SoA posting-list bucket within
 * `[scopeStart, scopeEnd)` (or Euler interval when `!snap.isDenseOrdered`).
 * Returns `true` iff `targetDense` is the sole entry in scope.
 */
export function isBucketUniqueInRange(
  bucket: Int32Array | undefined,
  scopeStart: number,
  scopeEnd: number,
  targetDense: number,
  snap?: SoaSnapshot,
): boolean {
  if (!bucket || bucket.length === 0) {
    return false
  }
  const { lo, hi } = bucketRangeWindow(bucket, scopeStart, scopeEnd, snap)
  return hi - lo === 1 && bucket[lo] === targetDense
}

/**
 * 2-hit abort scanner: checks whether `targetDense` is the ONLY node in
 * `bucket` within `[scopeStart, scopeEnd)` that has `tagId === wantTagId`.
 */
export function isBucketAndTagUniqueInRange(
  snap: SoaSnapshot,
  bucket: Int32Array,
  wantTagId: number,
  scopeStart: number,
  scopeEnd: number,
  targetDense: number,
): boolean {
  const { tagId } = snap
  const { lo, hi } = bucketRangeWindow(bucket, scopeStart, scopeEnd, snap)
  let foundTarget = false
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (tagId[d] === wantTagId) {
      if (d === targetDense) {
        foundTarget = true
      } else {
        return false
      }
    }
  }
  return foundTarget
}

/**
 * 2-hit abort scanner: checks whether `targetDense` is the ONLY node in
 * `bucket` within `[scopeStart, scopeEnd)` that also has `otherClassId`.
 */
export function isClassPairUniqueInRange(
  snap: SoaSnapshot,
  bucket: Int32Array,
  otherClassId: number,
  scopeStart: number,
  scopeEnd: number,
  targetDense: number,
): boolean {
  const { lo, hi } = bucketRangeWindow(bucket, scopeStart, scopeEnd, snap)
  const isLo = otherClassId < MAX_CLASS_BITS
  const isHi = !isLo && otherClassId < MAX_CLASS_BITS_TOTAL
  const mask = isLo
    ? 1 << otherClassId
    : isHi
      ? 1 << (otherClassId - MAX_CLASS_BITS)
      : 0
  const col = isLo ? snap.classBits : snap.classBitsHi
  let foundTarget = false
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    const matches =
      isLo || isHi
        ? (col[d]! & mask) !== 0
        : hasOverflowClass(snap, d, otherClassId)
    if (matches) {
      if (d === targetDense) {
        foundTarget = true
      } else {
        return false
      }
    }
  }
  return foundTarget
}

/**
 * Orders an element's classes by ascending SoA bucket cardinality so rarest
 * class candidates are tested first.
 */
export function sortClassesByRarity(
  classes: string[],
  snap: SoaSnapshot | undefined,
): ScoredClass[] {
  const scored: ScoredClass[] = []
  for (let i = 0, len = classes.length; i < len; i++) {
    const cls = classes[i]!
    const cid = snap?.classIds.get(cls) ?? -1
    const bucket = cid >= 0 && snap ? getClassBucket(snap, cid) : undefined
    scored[i] = {
      cls,
      cid,
      bucket,
      count: bucket ? bucket.length : Number.MAX_SAFE_INTEGER,
    }
  }
  for (let i = 1, len = scored.length; i < len; i++) {
    const cur = scored[i]!
    let j = i - 1
    while (j >= 0 && scored[j]!.count > cur.count) {
      scored[j + 1] = scored[j]!
      j--
    }
    scored[j + 1] = cur
  }
  return scored
}

function matchesChainSeg(snap: SoaSnapshot, d: number, seg: ChainSeg): boolean {
  if (seg.tagId > 0 && snap.tagId[d] !== seg.tagId) {
    return false
  }
  if (seg.childIdx > 0 && snap.childIndex[d] !== seg.childIdx) {
    return false
  }
  const cid = seg.classId
  if (cid >= 0) {
    if (cid < MAX_CLASS_BITS) {
      return (snap.classBits[d]! & (1 << cid)) !== 0
    }
    if (cid < MAX_CLASS_BITS_TOTAL) {
      return (snap.classBitsHi[d]! & (1 << (cid - MAX_CLASS_BITS))) !== 0
    }
    return hasOverflowClass(snap, d, cid)
  }
  return true
}

/**
 * Top-down 2-hit-abort verifier for `anchor > segs[0] > ... > segs[k-1]`
 * where `anchorDense` is already proven globally unique in `snap`.
 */
export function isAnchoredChainUniqueOnSnap(
  snap: SoaSnapshot,
  anchorDense: number,
  segs: ChainSeg[],
  targetDense: number,
): boolean {
  const depthLimit = segs.length
  if (depthLimit === 0) {
    return anchorDense === targetDense
  }
  const { firstChildIdx, nextSiblingIdx } = snap
  let hits = 0
  let sawTarget = false

  const walk = (parent: number, depth: number): boolean => {
    const seg = segs[depth]!
    const isLast = depth === depthLimit - 1
    for (let c = firstChildIdx[parent]!; c >= 0; c = nextSiblingIdx[c]!) {
      if (!matchesChainSeg(snap, c, seg)) {
        continue
      }
      if (isLast) {
        hits++
        if (c === targetDense) {
          sawTarget = true
        }
        if (hits > 1) {
          return false
        }
      } else if (!walk(c, depth + 1)) {
        return false
      }
    }
    return true
  }

  return walk(anchorDense, 0) && hits === 1 && sawTarget
}

function matchesParentChain(
  snap: SoaSnapshot,
  d: number,
  segs: ChainSeg[],
): boolean {
  const { parentIdx } = snap
  let cur = d
  for (let j = segs.length - 2; j >= 0; j--) {
    cur = parentIdx[cur]!
    if (cur < 0 || !matchesChainSeg(snap, cur, segs[j]!)) {
      return false
    }
  }
  return true
}

function pickLeafChainBucket(
  snap: SoaSnapshot,
  leaf: ChainSeg,
): Int32Array | undefined {
  let bucket = leaf.tagId > 0 ? getTagBucket(snap, leaf.tagId) : undefined
  if (leaf.classId >= 0) {
    const cb = getClassBucket(snap, leaf.classId)
    if (cb && (!bucket || cb.length < bucket.length)) {
      bucket = cb
    }
  }
  return bucket
}

/**
 * Bottom-up 2-hit-abort verifier for an unanchored child chain
 * `segs[0] > ... > segs[k-1]` within `[scopeStart, scopeEnd)`.
 */
export function isUnanchoredChainUniqueOnSnap(
  snap: SoaSnapshot,
  segs: ChainSeg[],
  scopeStart: number,
  scopeEnd: number,
  targetDense: number,
): boolean {
  const k = segs.length
  if (k === 0) {
    return false
  }
  const leaf = segs[k - 1]!
  const bucket = pickLeafChainBucket(snap, leaf)
  if (!bucket || bucket.length === 0) {
    return false
  }
  const { lo, hi } = bucketRangeWindow(bucket, scopeStart, scopeEnd, snap)
  let foundTarget = false
  for (let i = lo; i < hi; i++) {
    const d = bucket[i]!
    if (!matchesChainSeg(snap, d, leaf) || !matchesParentChain(snap, d, segs)) {
      continue
    }
    if (d !== targetDense) {
      return false
    }
    foundTarget = true
  }
  return foundTarget
}

/**
 * Formats a `tag` or `tag:nth-child(n)` segment using SoA child metadata when
 * available.
 */
export function nthChildSegment(
  el: Element,
  tag: string,
  snap: SoaSnapshot | undefined,
  denseIdx: number,
): string {
  if (snap && denseIdx >= 0) {
    const p = snap.parentIdx[denseIdx]!
    const sibCount = p >= 0 ? snap.childCount[p]! : 1
    return sibCount <= 1
      ? tag
      : `${tag}:nth-child(${snap.childIndex[denseIdx]!})`
  }
  const parent = el.parentElement
  if (!parent) {
    return tag
  }
  let idx = 1
  let total = 0
  let cur = parent.firstElementChild
  while (cur) {
    total++
    if (cur === el) {
      idx = total
    }
    cur = cur.nextElementSibling
  }
  return total > 1 ? `${tag}:nth-child(${idx})` : tag
}

export function makeNthSegSpec(
  snap: SoaSnapshot | undefined,
  curDense: number,
  tagId: number,
): ChainSeg {
  let childIdx = 0
  if (snap && curDense >= 0) {
    const p = snap.parentIdx[curDense]!
    if ((p >= 0 ? snap.childCount[p]! : 1) > 1) {
      childIdx = snap.childIndex[curDense]!
    }
  }
  return { tagId, classId: -1, childIdx }
}

export function verifyAnchoredCandidate(
  engine: EngineState,
  el: Element,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  _scopeStart: number,
  _scopeEnd: number,
  elDense: number,
  curDense: number,
  segSpecs: ChainSeg[],
  candidate: string,
): boolean {
  if (snap && elDense >= 0 && curDense >= 0) {
    return isAnchoredChainUniqueOnSnap(snap, curDense, segSpecs, elDense)
  }
  return isUniqueMatch(engine, candidate, el, scope)
}
