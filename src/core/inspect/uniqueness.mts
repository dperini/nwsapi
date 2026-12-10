import {
  getClassBucket,
  hasOverflowClass,
  MAX_CLASS_BITS,
  MAX_CLASS_BITS_TOTAL,
} from '../cache/soa/buckets.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'

import type { EngineContext, EngineState } from '../state/types.mts'

export interface ScoredClass {
  cls: string
  cid: number
  bucket: Int32Array | undefined
  count: number
}

export function escapeIdent(ident: string): string {
  let out = ''
  for (let i = 0, len = ident.length; i < len; i++) {
    const ch = ident.charAt(i)
    const c = ident.charCodeAt(i)
    if (
      (i === 0 && c >= 48 && c <= 57) ||
      !(
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) ||
        c === 45 ||
        c === 95
      )
    ) {
      out += '\\' + ch
    } else {
      out += ch
    }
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

/**
 * O(log B) uniqueness check for a sorted SoA posting-list bucket within
 * `[scopeStart, scopeEnd)`. Returns `true` iff `targetDense` is the sole entry
 * in `[scopeStart, scopeEnd)`.
 */
export function isBucketUniqueInRange(
  bucket: Int32Array | undefined,
  scopeStart: number,
  scopeEnd: number,
  targetDense: number,
): boolean {
  if (!bucket || bucket.length === 0) {
    return false
  }
  if (scopeStart === 0 && scopeEnd >= 0x7fffffff) {
    return bucket.length === 1 && bucket[0] === targetDense
  }
  const lo = scopeStart === 0 ? 0 : lowerBoundInt32(bucket, scopeStart)
  if (lo >= bucket.length || bucket[lo] !== targetDense) {
    return false
  }
  return lo + 1 >= bucket.length || bucket[lo + 1]! >= scopeEnd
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
  const lo = scopeStart === 0 ? 0 : lowerBoundInt32(bucket, scopeStart)
  let foundTarget = false
  for (let i = lo, len = bucket.length; i < len; i++) {
    const d = bucket[i]!
    if (d >= scopeEnd) {
      break
    }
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
  const lo = scopeStart === 0 ? 0 : lowerBoundInt32(bucket, scopeStart)
  const isLo = otherClassId < MAX_CLASS_BITS
  const isHi = !isLo && otherClassId < MAX_CLASS_BITS_TOTAL
  const mask = isLo
    ? 1 << otherClassId
    : isHi
      ? 1 << (otherClassId - MAX_CLASS_BITS)
      : 0
  const col = isLo ? snap.classBits : snap.classBitsHi
  let foundTarget = false
  for (let i = lo, len = bucket.length; i < len; i++) {
    const d = bucket[i]!
    if (d >= scopeEnd) {
      break
    }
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
