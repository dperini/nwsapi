import { readClassString } from '../cache/soa/buckets.mts'
import { asciiLower } from '../cache/soa/snapshot.mts'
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

/**
 * Branchless SWAR 32-bit population count (`~1 ns` in V8).
 */
export function popcount32(x: number): number {
  let v = x >>> 0
  v -= (v >>> 1) & 0x55555555
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
  v = (v + (v >>> 4)) & 0x0f0f0f0f
  return Math.imul(v, 0x01010101) >>> 24
}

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

function addWeightedShingle(
  acc: Int32Array,
  prefix: number,
  token: string,
  weight: number,
): void {
  let h1 = Math.imul(0x811c9dc5 ^ prefix, 0x01000193)
  let h2 = Math.imul(0x9e3779b9 ^ prefix, 0x85ebca6b)
  for (let i = 0, len = token.length; i < len; i++) {
    const ch = token.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 0x01000193)
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b)
  }
  // Murmur3 fmix32 finalizers for strong bit avalanche across all 64 bits
  h1 ^= h1 >>> 16
  h1 = Math.imul(h1, 0x85ebca6b)
  h1 ^= h1 >>> 13
  h1 = Math.imul(h1, 0xc2b2ae35)
  h1 ^= h1 >>> 16

  h2 ^= h2 >>> 16
  h2 = Math.imul(h2, 0xc2b2ae35)
  h2 ^= h2 >>> 13
  h2 = Math.imul(h2, 0x85ebca6b)
  h2 ^= h2 >>> 16

  const u1 = h1 >>> 0
  const u2 = h2 >>> 0
  for (let b = 0; b < 32; b++) {
    acc[b] = acc[b]! + (((u1 >>> b) & 1) !== 0 ? weight : -weight)
    acc[32 + b] = acc[32 + b]! + (((u2 >>> b) & 1) !== 0 ? weight : -weight)
  }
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
  const lower = asciiLower(text)
  let added = 0
  for (let i = 0, len = lower.length; i < len && added < maxWords;) {
    while (i < len && lower.charCodeAt(i) <= 32) {
      i++
    }
    if (i >= len) {
      break
    }
    let end = i + 1
    while (end < len && lower.charCodeAt(end) > 32) {
      end++
    }
    const word = lower.slice(i, end)
    if (word.length >= 2) {
      addWeightedShingle(acc, prefix, word, weight)
      added++
    }
    i = end + 1
  }
}

function findNearestHeadingText(el: Element): string {
  let cur: Element | null = el.parentElement
  for (let depth = 0; cur !== null && depth < 4; depth++) {
    let child = cur.firstElementChild
    let checked = 0
    while (child !== null && checked < 8) {
      const cTag = asciiLower(child.localName)
      if (HEADING_TAGS.has(cTag) || child.getAttribute('role') === 'heading') {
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
    const tok = rawClass.slice(i, end)
    if (tok.length >= 2 && !VOLATILE_CLASS_RE.test(tok)) {
      addWeightedShingle(acc, 99, tok, 3)
      added++
    }
    i = end + 1
  }
}

/**
 * Computes a 64-bit Structural SimHash `(lo, hi)` combining tag, ancestor
 * lineage, stable attributes, non-volatile classes, sibling context, own text,
 * and nearest heading/card-title shingles for self-healing `repairSelector()`.
 */
export function computeStructuralSimHash(el: Element): StructuralFingerprint {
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

  for (let i = 0, len = SIMHASH_ATTRS.length; i < len; i++) {
    const pair = SIMHASH_ATTRS[i]!
    const val = el.getAttribute(pair[0])
    if (val) {
      addWeightedShingle(scratchAcc, 65 + i, `${pair[0]}=${val}`, pair[1])
    }
  }

  addClassShingles(scratchAcc, el)
  addWordShingles(scratchAcc, 84, readBoundedText(el, 48), 4, 4)
  addWordShingles(scratchAcc, 72, findNearestHeadingText(el), 3, 4)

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
  return { lo: lo >>> 0, hi: hi >>> 0, tag }
}
