import type { SoaSnapshot } from './types.mts'

export const BITSET_WORD_SHIFT = 5

/**
 * Number of 32-bit words needed to cover `count` dense elements.
 */
export function bitsetWordCount(count: number): number {
  return (count + 31) >>> 5
}

/**
 * Fast 32-bit Hamming weight (SWAR popcount).
 */
export function popcount32(x: number): number {
  let v = x - ((x >>> 1) & 0x55555555)
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
}

/**
 * Sets or clears bit `d` in `bits` (O(1), zero allocation).
 */
export function setBitsetBit(
  bits: Uint32Array,
  d: number,
  present: boolean,
): void {
  const w = d >>> 5
  if (w >= bits.length) {
    return
  }
  const mask = 1 << (d & 31)
  if (present) {
    bits[w] = (bits[w]! | mask) >>> 0
  } else {
    bits[w] = (bits[w]! & ~mask) >>> 0
  }
}

/**
 * Builds a dense bitset of size `bitsetWordCount(capacity)` from a sorted
 * `Int32Array` posting list.
 */
export function buildBitsetFromBucket(
  bucket: Int32Array | undefined,
  capacity: number,
): Uint32Array {
  const bits = new Uint32Array(bitsetWordCount(capacity))
  if (bucket) {
    for (let i = 0, len = bucket.length; i < len; i++) {
      const d = bucket[i]!
      bits[d >>> 5] = (bits[d >>> 5]! | (1 << (d & 31))) >>> 0
    }
  }
  return bits
}

/**
 * Returns (lazily building) the dense bitset-of-32 for `tagId`.
 */
export function getTagBitset(
  snap: SoaSnapshot,
  tagId: number,
): Uint32Array | undefined {
  if (tagId <= 0) {
    return undefined
  }
  let bitsets = snap.tagBitsets
  if (bitsets === null) {
    bitsets = []
    snap.tagBitsets = bitsets
  }
  let bits = bitsets[tagId]
  if (bits !== undefined) {
    return bits
  }
  const words = bitsetWordCount(snap.capacity)
  bits = new Uint32Array(words)
  const existingBucket = snap.tagBuckets?.[tagId]
  if (existingBucket !== undefined) {
    for (let i = 0, len = existingBucket.length; i < len; i++) {
      const d = existingBucket[i]!
      bits[d >>> 5] = (bits[d >>> 5]! | (1 << (d & 31))) >>> 0
    }
  } else {
    const col = snap.tagId
    for (let d = 0, len = col.length; d < len; d++) {
      if (col[d] === tagId) {
        bits[d >>> 5] = (bits[d >>> 5]! | (1 << (d & 31))) >>> 0
      }
    }
  }
  bitsets[tagId] = bits
  return bits
}

/**
 * Returns (lazily building) the dense bitset-of-32 for fast class `classId`
 * (`0 <= classId < 60`).
 */
export function getClassBitset(
  snap: SoaSnapshot,
  classId: number,
): Uint32Array | undefined {
  if (classId < 0 || classId >= 60) {
    return undefined
  }
  let bits = snap.classBitsets[classId]
  if (bits !== undefined) {
    return bits
  }
  const words = bitsetWordCount(snap.capacity)
  bits = new Uint32Array(words)
  const existingBucket = snap.classBuckets[classId]
  if (existingBucket !== undefined) {
    for (let i = 0, len = existingBucket.length; i < len; i++) {
      const d = existingBucket[i]!
      bits[d >>> 5] = (bits[d >>> 5]! | (1 << (d & 31))) >>> 0
    }
  } else {
    const isHi = classId >= 30
    const mask = 1 << (isHi ? classId - 30 : classId)
    const col = isHi ? snap.classBitsHi : snap.classBits
    for (let d = 0, len = col.length; d < len; d++) {
      if ((col[d]! & mask) !== 0) {
        bits[d >>> 5] = (bits[d >>> 5]! | (1 << (d & 31))) >>> 0
      }
    }
  }
  snap.classBitsets[classId] = bits
  return bits
}

function computeIntersectedWord(
  w: number,
  bitsets: Uint32Array[],
  negBitsets: Uint32Array[] | null,
  firstWord: number,
  lastWord: number,
  startMask: number,
  endMask: number,
): number {
  let word = bitsets[0]![w]!
  for (let k = 1, bLen = bitsets.length; k < bLen && word !== 0; k++) {
    word = (word & bitsets[k]![w]!) >>> 0
  }
  if (negBitsets !== null) {
    for (let k = 0, nLen = negBitsets.length; k < nLen && word !== 0; k++) {
      word = (word & ~negBitsets[k]![w]!) >>> 0
    }
  }
  if (w === firstWord) {
    word = (word & startMask) >>> 0
  }
  if (w === lastWord) {
    word = (word & endMask) >>> 0
  }
  return word
}

/**
 * Counts set bits across `[start, end)` in the word-wise AND of `bitsets`
 * (zero allocations, ~40 ns for 1,500 nodes).
 */
export function countIntersectedBitsets(
  bitsets: Uint32Array[],
  negBitsets: Uint32Array[] | null,
  start: number,
  end: number,
): number {
  if (start >= end || bitsets.length === 0) {
    return 0
  }
  const firstWord = start >>> 5
  const lastWord = (end - 1) >>> 5
  const startMask = (0xffffffff << (start & 31)) >>> 0
  const endRem = end & 31
  const endMask = endRem === 0 ? 0xffffffff : ((1 << endRem) - 1) >>> 0
  let total = 0

  for (let w = firstWord; w <= lastWord; w++) {
    const word = computeIntersectedWord(
      w,
      bitsets,
      negBitsets,
      firstWord,
      lastWord,
      startMask,
      endMask,
    )
    if (word !== 0) {
      total += popcount32(word)
    }
  }
  return total
}

/**
 * Materializes elements (or first element) matching the word-wise AND of
 * `bitsets` (minus optional `negBitsets`) within `[start, end)` via
 * `Math.clz32` bit extraction.
 */
export function scanIntersectedBitsets(
  nodes: Element[],
  bitsets: Uint32Array[],
  negBitsets: Uint32Array[] | null,
  start: number,
  end: number,
  firstOnly: boolean,
): Element[] | Element | null {
  if (start >= end || bitsets.length === 0) {
    return firstOnly ? null : []
  }
  const firstWord = start >>> 5
  const lastWord = (end - 1) >>> 5
  const startMask = (0xffffffff << (start & 31)) >>> 0
  const endRem = end & 31
  const endMask = endRem === 0 ? 0xffffffff : ((1 << endRem) - 1) >>> 0
  const out: Element[] | null = firstOnly ? null : []

  for (let w = firstWord; w <= lastWord; w++) {
    let word = computeIntersectedWord(
      w,
      bitsets,
      negBitsets,
      firstWord,
      lastWord,
      startMask,
      endMask,
    )
    if (word === 0) {
      continue
    }
    const base = w << 5
    while (word !== 0) {
      const lsb = word & -word
      const idx = base + (31 - Math.clz32(lsb))
      if (firstOnly) {
        return nodes[idx]!
      }
      out![out!.length] = nodes[idx]!
      word = (word ^ lsb) >>> 0
    }
  }
  return firstOnly ? null : out!
}
