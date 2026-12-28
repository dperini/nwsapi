import { popcount32 } from '../cache/soa/bitset/bitset.mts'
import { readClassString } from '../cache/soa/buckets.mts'
import {
  BLOOM_H1_SHIFT,
  BLOOM_H2_PRIME,
  BLOOM_H2_SEED,
  BLOOM_H2_SHIFT,
  FNV1A_32_OFFSET,
  FNV1A_32_PRIME,
} from '../cache/soa/hash-constants.generated.mts'
import { asciiLower } from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import { readBoundedText } from './text.mts'

export interface StructuralFingerprint {
  /**
   * Low 32 bits of the 64-bit Structural SimHash.
   */
  lo: number
  /**
   * High 32 bits of the 64-bit Structural SimHash.
   */
  hi: number
  /**
   * Lowercase tag name of the fingerprinted element.
   */
  tag: string
}

const VOLATILE_CLASS_RE =
  /^(?:css-[\da-z]{4,}|sc-[\da-z]+|mui[\w-]*-\d+|__[\da-f]{5,}|.*_[a-f0-9]{6,}|[a-z]+-[\da-f]{6,})$/i
const HEADING_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'legend',
  'label',
])
const SIMHASH_ATTRS: ReadonlyArray<readonly [string, number]> = [
  ['data-testid', 7],
  ['data-test', 7],
  ['data-cy', 7],
  ['role', 5],
  ['name', 5],
  ['aria-label', 6],
  ['type', 4],
  ['placeholder', 5],
]

const scratchAcc = new Int32Array(64)

export { popcount32 }

/**
 * Computes the exact 64-bit Hamming distance (`0..64`) between two
 * [`StructuralFingerprint`] hashes.
 */
export function hammingDistance64(
  aLo: number,
  aHi: number,
  bLo: number,
  bHi: number,
): number {
  return popcount32((aLo ^ bLo) >>> 0) + popcount32((aHi ^ bHi) >>> 0)
}

function finalizeShingle(
  acc: Int32Array,
  h1In: number,
  h2In: number,
  weight: number,
): void {
  let h1 = h1In
  let h2 = h2In
  // Murmur3 fmix32 finalizers for strong bit avalanche across all 64 bits
  h1 ^= h1 >>> BLOOM_H1_SHIFT
  h1 = Math.imul(h1, BLOOM_H2_PRIME)
  h1 ^= h1 >>> BLOOM_H2_SHIFT
  h1 = Math.imul(h1, 0xc2b2ae35)
  h1 ^= h1 >>> BLOOM_H1_SHIFT

  h2 ^= h2 >>> BLOOM_H1_SHIFT
  h2 = Math.imul(h2, 0xc2b2ae35)
  h2 ^= h2 >>> BLOOM_H2_SHIFT
  h2 = Math.imul(h2, BLOOM_H2_PRIME)
  h2 ^= h2 >>> BLOOM_H1_SHIFT

  const u1 = h1 >>> 0
  const u2 = h2 >>> 0
  for (let b = 0; b < 32; b++) {
    acc[b] = acc[b]! + (((u1 >>> b) & 1) !== 0 ? weight : -weight)
    acc[32 + b] = acc[32 + b]! + (((u2 >>> b) & 1) !== 0 ? weight : -weight)
  }
}

function addWeightedShingle(
  acc: Int32Array,
  prefix: number,
  token: string,
  weight: number,
): void {
  let h1 = Math.imul(FNV1A_32_OFFSET ^ prefix, FNV1A_32_PRIME)
  let h2 = Math.imul(BLOOM_H2_SEED ^ prefix, BLOOM_H2_PRIME)
  for (let i = 0, len = token.length; i < len; i++) {
    const ch = token.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, FNV1A_32_PRIME)
    h2 = Math.imul(h2 ^ ch, BLOOM_H2_PRIME)
  }
  finalizeShingle(acc, h1, h2, weight)
}

function addWeightedShingleRange(
  acc: Int32Array,
  prefix: number,
  text: string,
  start: number,
  end: number,
  weight: number,
  lowerAscii: boolean,
): void {
  let h1 = Math.imul(FNV1A_32_OFFSET ^ prefix, FNV1A_32_PRIME)
  let h2 = Math.imul(BLOOM_H2_SEED ^ prefix, BLOOM_H2_PRIME)
  for (let i = start; i < end; i++) {
    let ch = text.charCodeAt(i)
    if (lowerAscii && ch >= 65 && ch <= 90) {
      ch += 32
    }
    h1 = Math.imul(h1 ^ ch, FNV1A_32_PRIME)
    h2 = Math.imul(h2 ^ ch, BLOOM_H2_PRIME)
  }
  finalizeShingle(acc, h1, h2, weight)
}

function addWeightedAttrShingle(
  acc: Int32Array,
  prefix: number,
  name: string,
  val: string,
  weight: number,
): void {
  let h1 = Math.imul(FNV1A_32_OFFSET ^ prefix, FNV1A_32_PRIME)
  let h2 = Math.imul(BLOOM_H2_SEED ^ prefix, BLOOM_H2_PRIME)
  for (let i = 0, len = name.length; i < len; i++) {
    const ch = name.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, FNV1A_32_PRIME)
    h2 = Math.imul(h2 ^ ch, BLOOM_H2_PRIME)
  }
  h1 = Math.imul(h1 ^ 61, FNV1A_32_PRIME)
  h2 = Math.imul(h2 ^ 61, BLOOM_H2_PRIME)
  for (let i = 0, len = val.length; i < len; i++) {
    const ch = val.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, FNV1A_32_PRIME)
    h2 = Math.imul(h2 ^ ch, BLOOM_H2_PRIME)
  }
  finalizeShingle(acc, h1, h2, weight)
}

function addWordShingles(
  acc: Int32Array,
  prefix: number,
  text: string,
  weight: number,
  maxWords: number,
): void {
  if (!text) {
    return
  }
  let added = 0
  for (let i = 0, len = text.length; i < len && added < maxWords;) {
    while (i < len && text.charCodeAt(i) <= 32) {
      i++
    }
    if (i >= len) {
      break
    }
    let end = i + 1
    while (end < len && text.charCodeAt(end) > 32) {
      end++
    }
    if (end - i >= 2) {
      addWeightedShingleRange(acc, prefix, text, i, end, weight, true)
      added++
    }
    i = end + 1
  }
}

function scanParentHeadingText(parent: Element): string {
  let cur: Element | null = parent
  for (let depth = 0; cur !== null && depth < 4; depth++) {
    let child = cur.firstElementChild
    let checked = 0
    while (child !== null && checked < 8) {
      const cTag = asciiLower(child.localName)
      if (
        HEADING_TAGS.has(cTag) ||
        ((!child.hasAttributes || child.hasAttributes()) &&
          child.getAttribute('role') === 'heading')
      ) {
        const txt = readBoundedText(child, 48)
        if (txt) {
          return txt
        }
      }
      child = child.nextElementSibling
      checked++
    }
    cur = cur.parentElement
  }
  return ''
}

function findNearestHeadingText(
  el: Element,
  headingMemo?: Map<Element, string>,
): string {
  const parent = el.parentElement
  if (parent === null) {
    return ''
  }
  if (headingMemo !== undefined) {
    const cached = headingMemo.get(parent)
    if (cached !== undefined) {
      return cached
    }
    const found = scanParentHeadingText(parent)
    headingMemo.set(parent, found)
    return found
  }
  return scanParentHeadingText(parent)
}

function addClassShingles(acc: Int32Array, el: Element): void {
  const rawClass = readClassString(el)
  if (!rawClass) {
    return
  }
  let added = 0
  for (let i = 0, len = rawClass.length; i < len && added < 8;) {
    while (i < len && rawClass.charCodeAt(i) <= 32) {
      i++
    }
    if (i >= len) {
      break
    }
    let end = i + 1
    while (end < len && rawClass.charCodeAt(end) > 32) {
      end++
    }
    if (end - i >= 2) {
      const tok = rawClass.slice(i, end)
      if (!VOLATILE_CLASS_RE.test(tok)) {
        addWeightedShingleRange(acc, 99, rawClass, i, end, 3, false)
        added++
      }
    }
    i = end + 1
  }
}

let lastSimHashLo = 0
let lastSimHashHi = 0

function computeSimHashBits(
  el: Element,
  headingMemo?: Map<Element, string>,
): string {
  scratchAcc.fill(0)
  const tag = asciiLower(el.localName)
  addWeightedShingle(scratchAcc, 116, tag, 6)

  const parent = el.parentElement
  if (parent) {
    const pTag = asciiLower(parent.localName)
    addWeightedShingle(scratchAcc, 80, pTag, 4)
    const grand = parent.parentElement
    if (grand) {
      addWeightedShingle(scratchAcc, 71, asciiLower(grand.localName), 2)
    }
  }

  if (el.previousElementSibling) {
    addWeightedShingle(
      scratchAcc,
      60,
      asciiLower(el.previousElementSibling.localName),
      2,
    )
  }
  if (el.nextElementSibling) {
    addWeightedShingle(
      scratchAcc,
      62,
      asciiLower(el.nextElementSibling.localName),
      2,
    )
  }

  if (!el.hasAttributes || el.hasAttributes()) {
    for (let i = 0, len = SIMHASH_ATTRS.length; i < len; i++) {
      const pair = SIMHASH_ATTRS[i]!
      const val = el.getAttribute(pair[0])
      if (val) {
        addWeightedAttrShingle(scratchAcc, 65 + i, pair[0], val, pair[1])
      }
    }
    addClassShingles(scratchAcc, el)
  }

  addWordShingles(scratchAcc, 84, readBoundedText(el, 48), 4, 4)
  addWordShingles(scratchAcc, 72, findNearestHeadingText(el, headingMemo), 3, 4)

  let lo = 0
  let hi = 0
  for (let b = 0; b < 32; b++) {
    if (scratchAcc[b]! >= 0) {
      lo |= 1 << b
    }
    if (scratchAcc[32 + b]! >= 0) {
      hi |= 1 << b
    }
  }
  lastSimHashLo = lo >>> 0
  lastSimHashHi = hi >>> 0
  return tag
}

/**
 * Computes a 64-bit Structural SimHash `(lo, hi)` combining tag, ancestor
 * lineage, stable attributes, non-volatile classes, sibling context, own text,
 * and nearest heading/card-title shingles for self-healing `repairSelector()`.
 */
export function computeStructuralSimHash(el: Element): StructuralFingerprint {
  const tag = computeSimHashBits(el)
  return { lo: lastSimHashLo, hi: lastSimHashHi, tag }
}

interface SnapSimHashCache {
  gen: number
  lo: Uint32Array
  hi: Uint32Array
  valid: Uint8Array
}

let simHashCacheBySnap: WeakMap<SoaSnapshot, SnapSimHashCache> | null = null

/**
 * Returns a lazily populated per-snapshot typed-array SimHash cache
 * invalidated on `snap.generation` changes, enabling O(1) warm SimHash lookups.
 */
export function getOrCreateSnapSimHashCache(
  snap: SoaSnapshot,
): SnapSimHashCache {
  if (simHashCacheBySnap === null) {
    simHashCacheBySnap = new WeakMap<SoaSnapshot, SnapSimHashCache>()
  }
  const needCap = Math.max(snap.nodes.length, snap.capacity)
  let cache = simHashCacheBySnap.get(snap)
  if (cache === undefined || cache.lo.length < needCap) {
    cache = {
      gen: snap.generation,
      lo: new Uint32Array(needCap),
      hi: new Uint32Array(needCap),
      valid: new Uint8Array(needCap),
    }
    simHashCacheBySnap.set(snap, cache)
  } else if (cache.gen !== snap.generation) {
    cache.gen = snap.generation
    cache.valid.fill(0)
  }
  return cache
}

/**
 * Computes or retrieves from the typed-array cache the 64-bit SimHash for
 * dense slot `d` on `snap`, returning its Hamming distance to `(fpLo, fpHi)`.
 */
export function simHashDistanceOnSnap(
  snap: SoaSnapshot,
  cache: SnapSimHashCache,
  d: number,
  fpLo: number,
  fpHi: number,
  headingMemo: Map<Element, string>,
): number {
  if (cache.valid[d] === 0) {
    computeSimHashBits(snap.nodes[d]!, headingMemo)
    cache.lo[d] = lastSimHashLo
    cache.hi[d] = lastSimHashHi
    cache.valid[d] = 1
  }
  return hammingDistance64(fpLo, fpHi, cache.lo[d]!, cache.hi[d]!)
}
