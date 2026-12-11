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

function shiftBitsetWordsUp(
  bits: Uint32Array,
  posWord: number,
  wordShift: number,
  bitShift: number,
  srcLastWord: number,
  dstMaxWord: number,
): void {
  if (bitShift === 0) {
    for (let w = dstMaxWord; w >= posWord + wordShift; w--) {
      const src = w - wordShift
      bits[w] = src >= posWord && src <= srcLastWord ? bits[src]! : 0
    }
  } else {
    const invShift = 32 - bitShift
    for (let w = dstMaxWord; w >= posWord + wordShift; w--) {
      const hiSrc = w - wordShift
      const loSrc = hiSrc - 1
      const hiVal = hiSrc >= posWord && hiSrc <= srcLastWord ? bits[hiSrc]! : 0
      const loVal = loSrc >= posWord && loSrc <= srcLastWord ? bits[loSrc]! : 0
      bits[w] = ((hiVal << bitShift) | (loVal >>> invShift)) >>> 0
    }
  }
  for (let w = posWord; w < posWord + wordShift && w <= dstMaxWord; w++) {
    bits[w] = 0
  }
}

/**
 * Shifts bits `>= pos` up by `k` places in place (clears `[pos, pos + k)`).
 * ~35 ns for 1,500 nodes (47 words) vs wiping and rebuilding all bitsets!
 */
export function shiftBitsetInsert(
  bits: Uint32Array,
  pos: number,
  k: number,
  oldLen: number,
): void {
  if (k <= 0 || pos >= oldLen) {
    return
  }
  const wordShift = k >>> 5
  const bitShift = k & 31
  const srcLastWord = (oldLen - 1) >>> 5
  const posWord = pos >>> 5
  const posBit = pos & 31
  const lowMask = posBit === 0 ? 0 : ((1 << posBit) - 1) >>> 0
  const savedPrefix = (bits[posWord]! & lowMask) >>> 0
  bits[posWord] = (bits[posWord]! & ~lowMask) >>> 0
  const dstMaxWord = Math.min(bits.length - 1, (oldLen + k - 1) >>> 5)
  shiftBitsetWordsUp(
    bits,
    posWord,
    wordShift,
    bitShift,
    srcLastWord,
    dstMaxWord,
  )
  bits[posWord] = (bits[posWord]! | savedPrefix) >>> 0
}

/**
 * Shifts bits `>= remEnd` down by `remEnd - remStart` places in place.
 */
export function shiftBitsetRemove(
  bits: Uint32Array,
  remStart: number,
  remEnd: number,
  oldLen: number,
): void {
  const k = remEnd - remStart
  if (k <= 0 || remStart >= oldLen) {
    return
  }
  const newLen = oldLen - k
  const wordShift = k >>> 5
  const bitShift = k & 31
  const dstFirstWord = remStart >>> 5
  const dstBit = remStart & 31
  const lowMask = dstBit === 0 ? 0 : ((1 << dstBit) - 1) >>> 0
  const savedPrefix = (bits[dstFirstWord]! & lowMask) >>> 0
  const oldLastWord = Math.min(bits.length - 1, (oldLen - 1) >>> 5)
  const newLastWord =
    newLen > 0 ? Math.min(bits.length - 1, (newLen - 1) >>> 5) : -1

  if (bitShift === 0) {
    for (let w = dstFirstWord; w <= newLastWord; w++) {
      const src = w + wordShift
      bits[w] = src <= oldLastWord ? bits[src]! : 0
    }
  } else {
    const invShift = 32 - bitShift
    for (let w = dstFirstWord; w <= newLastWord; w++) {
      const loSrc = w + wordShift
      const hiSrc = loSrc + 1
      const loVal = loSrc <= oldLastWord ? bits[loSrc]! : 0
      const hiVal = hiSrc <= oldLastWord ? bits[hiSrc]! : 0
      bits[w] = ((loVal >>> bitShift) | (hiVal << invShift)) >>> 0
    }
  }
  // Clear trailing words beyond newLen.
  for (let w = Math.max(dstFirstWord, newLastWord + 1); w <= oldLastWord; w++) {
    bits[w] = 0
  }
  if (newLastWord >= 0) {
    const remBits = newLen & 31
    if (remBits !== 0) {
      bits[newLastWord] = (bits[newLastWord]! & ((1 << remBits) - 1)) >>> 0
    }
  }
  // Restore prefix bits `< remStart` in `dstFirstWord`.
  if (dstBit !== 0) {
    bits[dstFirstWord] = ((bits[dstFirstWord]! & ~lowMask) | savedPrefix) >>> 0
  }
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
    const alive = snap.slotAlive
    for (let d = 0, len = snap.nodes.length; d < len; d++) {
      if ((alive === null || alive[d] === 1) && col[d] === tagId) {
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
    const alive = snap.slotAlive
    for (let d = 0, len = snap.nodes.length; d < len; d++) {
      if ((alive === null || alive[d] === 1) && (col[d]! & mask) !== 0) {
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

/**
 * Counts set bits across `[start, end)` in the word-wise OR union of `bitsets`
 * (zero allocations, ~40 ns for 1,500 nodes).
 */
export function countUnionBitsets(
  bitsets: Uint32Array[],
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
  const bLen = bitsets.length
  let total = 0
  for (let w = firstWord; w <= lastWord; w++) {
    let word = bitsets[0]![w]!
    for (let k = 1; k < bLen; k++) {
      word = (word | bitsets[k]![w]!) >>> 0
    }
    if (w === firstWord) {
      word = (word & startMask) >>> 0
    }
    if (w === lastWord) {
      word = (word & endMask) >>> 0
    }
    if (word !== 0) {
      total += popcount32(word)
    }
  }
  return total
}

/**
 * Materializes elements matching the word-wise OR union of `bitsets` within
 * `[start, end)` in exact document order via `Math.clz32`.
 */
export function scanUnionBitsets(
  nodes: Element[],
  bitsets: Uint32Array[],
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
  const bLen = bitsets.length
  const out: Element[] | null = firstOnly ? null : []

  for (let w = firstWord; w <= lastWord; w++) {
    let word = bitsets[0]![w]!
    for (let k = 1; k < bLen; k++) {
      word = (word | bitsets[k]![w]!) >>> 0
    }
    if (w === firstWord) {
      word = (word & startMask) >>> 0
    }
    if (w === lastWord) {
      word = (word & endMask) >>> 0
    }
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
