import { popcount32 } from './bitset.mts'

function extractWordNodes(
  nodes: Element[],
  word: number,
  w: number,
  out: Element[],
): void {
  const base = w << 5
  while (word !== 0) {
    const lsb = word & -word
    out[out.length] = nodes[base + (31 - Math.clz32(lsb))]!
    word &= word - 1
  }
}

function extractWordDense(
  word: number,
  w: number,
  out: Int32Array,
  cursor: number,
): number {
  const base = w << 5
  let pos = cursor
  while (word !== 0) {
    const lsb = word & -word
    out[pos++] = base + (31 - Math.clz32(lsb))
    word &= word - 1
  }
  return pos
}

function firstNodeInWord(nodes: Element[], word: number, w: number): Element {
  return nodes[(w << 5) + (31 - Math.clz32(word & -word))]!
}

function computeIntersectedWordRaw(
  w: number,
  bitsets: Uint32Array[],
  negBitsets: Uint32Array[] | null,
): number {
  let word = bitsets[0]![w]! | 0
  for (let k = 1, bLen = bitsets.length; k < bLen && word !== 0; k++) {
    word &= bitsets[k]![w]!
  }
  if (negBitsets !== null && word !== 0) {
    for (let k = 0, nLen = negBitsets.length; k < nLen && word !== 0; k++) {
      word &= ~negBitsets[k]![w]!
    }
  }
  return word
}

function countAnd2(
  b0: Uint32Array,
  b1: Uint32Array,
  fromW: number,
  toW: number,
): number {
  let total = 0
  let w = fromW
  const limit = toW - 1
  for (; w < limit; w += 2) {
    const w0 = b0[w]! & b1[w]!
    const w1 = b0[w + 1]! & b1[w + 1]!
    if (w0 !== 0) {
      total += popcount32(w0)
    }
    if (w1 !== 0) {
      total += popcount32(w1)
    }
  }
  if (w < toW) {
    const w0 = b0[w]! & b1[w]!
    if (w0 !== 0) {
      total += popcount32(w0)
    }
  }
  return total
}

function countAndNot1(
  b0: Uint32Array,
  n0: Uint32Array,
  fromW: number,
  toW: number,
): number {
  let total = 0
  let w = fromW
  const limit = toW - 1
  for (; w < limit; w += 2) {
    const w0 = b0[w]! & ~n0[w]!
    const w1 = b0[w + 1]! & ~n0[w + 1]!
    if (w0 !== 0) {
      total += popcount32(w0)
    }
    if (w1 !== 0) {
      total += popcount32(w1)
    }
  }
  if (w < toW) {
    const w0 = b0[w]! & ~n0[w]!
    if (w0 !== 0) {
      total += popcount32(w0)
    }
  }
  return total
}

function countIntersectedMiddle(
  bitsets: Uint32Array[],
  negBitsets: Uint32Array[] | null,
  fromW: number,
  toW: number,
): number {
  const bLen = bitsets.length
  const nLen = negBitsets !== null ? negBitsets.length : 0
  if (nLen === 0 && bLen === 2) {
    return countAnd2(bitsets[0]!, bitsets[1]!, fromW, toW)
  }
  if (nLen === 1 && bLen === 1) {
    return countAndNot1(bitsets[0]!, negBitsets![0]!, fromW, toW)
  }
  let total = 0
  if (nLen === 0 && bLen === 3) {
    const b0 = bitsets[0]!
    const b1 = bitsets[1]!
    const b2 = bitsets[2]!
    for (let w = fromW; w < toW; w++) {
      const word = b0[w]! & b1[w]! & b2[w]!
      if (word !== 0) {
        total += popcount32(word)
      }
    }
    return total
  }
  for (let w = fromW; w < toW; w++) {
    const word = computeIntersectedWordRaw(w, bitsets, negBitsets)
    if (word !== 0) {
      total += popcount32(word)
    }
  }
  return total
}

/**
 * Counts set bits across `[start, end)` in the word-wise AND of `bitsets`
 * (zero allocations, peeled boundaries, signed int32 SWAR popcount).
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
  // canon: ignore-next(sentinel-literal) -- 32-bit all-ones word bitmask for bitset range shift, distinct from DOM NO_NODE in .config/engine-constants.json
  const startMask = 0xffffffff << (start & 31)
  const endRem = end & 31
  const endMask = endRem === 0 ? -1 : (-1 >>> (32 - endRem)) | 0
  if (firstWord === lastWord) {
    const word =
      computeIntersectedWordRaw(firstWord, bitsets, negBitsets) &
      startMask &
      endMask
    return word !== 0 ? popcount32(word) : 0
  }
  let total = 0
  const fw =
    computeIntersectedWordRaw(firstWord, bitsets, negBitsets) & startMask
  if (fw !== 0) {
    total += popcount32(fw)
  }
  if (firstWord + 1 < lastWord) {
    total += countIntersectedMiddle(
      bitsets,
      negBitsets,
      firstWord + 1,
      lastWord,
    )
  }
  const lw = computeIntersectedWordRaw(lastWord, bitsets, negBitsets) & endMask
  if (lw !== 0) {
    total += popcount32(lw)
  }
  return total
}

function scanAnd2(
  nodes: Element[],
  b0: Uint32Array,
  b1: Uint32Array,
  fromW: number,
  toW: number,
  firstOnly: boolean,
  out: Element[] | null,
): Element | null {
  if (firstOnly) {
    for (let w = fromW; w < toW; w++) {
      const word = b0[w]! & b1[w]!
      if (word !== 0) {
        return firstNodeInWord(nodes, word, w)
      }
    }
    return null
  }
  const dst = out!
  for (let w = fromW; w < toW; w++) {
    const word = b0[w]! & b1[w]!
    if (word !== 0) {
      extractWordNodes(nodes, word, w, dst)
    }
  }
  return null
}

function scanAndNot1(
  nodes: Element[],
  b0: Uint32Array,
  n0: Uint32Array,
  fromW: number,
  toW: number,
  firstOnly: boolean,
  out: Element[] | null,
): Element | null {
  if (firstOnly) {
    for (let w = fromW; w < toW; w++) {
      const word = b0[w]! & ~n0[w]!
      if (word !== 0) {
        return firstNodeInWord(nodes, word, w)
      }
    }
    return null
  }
  const dst = out!
  for (let w = fromW; w < toW; w++) {
    const word = b0[w]! & ~n0[w]!
    if (word !== 0) {
      extractWordNodes(nodes, word, w, dst)
    }
  }
  return null
}

function scanIntersectedMiddle(
  nodes: Element[],
  bitsets: Uint32Array[],
  negBitsets: Uint32Array[] | null,
  fromW: number,
  toW: number,
  firstOnly: boolean,
  out: Element[] | null,
): Element | null {
  const bLen = bitsets.length
  const nLen = negBitsets !== null ? negBitsets.length : 0
  if (nLen === 0 && bLen === 2) {
    return scanAnd2(nodes, bitsets[0]!, bitsets[1]!, fromW, toW, firstOnly, out)
  }
  if (nLen === 1 && bLen === 1) {
    return scanAndNot1(
      nodes,
      bitsets[0]!,
      negBitsets![0]!,
      fromW,
      toW,
      firstOnly,
      out,
    )
  }
  if (firstOnly) {
    for (let w = fromW; w < toW; w++) {
      const word = computeIntersectedWordRaw(w, bitsets, negBitsets)
      if (word !== 0) {
        return firstNodeInWord(nodes, word, w)
      }
    }
    return null
  }
  const dst = out!
  for (let w = fromW; w < toW; w++) {
    const word = computeIntersectedWordRaw(w, bitsets, negBitsets)
    if (word !== 0) {
      extractWordNodes(nodes, word, w, dst)
    }
  }
  return null
}

function emitBoundaryWord(
  nodes: Element[],
  word: number,
  w: number,
  firstOnly: boolean,
  out: Element[] | null,
): Element | null {
  if (word === 0) {
    return null
  }
  if (firstOnly) {
    return firstNodeInWord(nodes, word, w)
  }
  extractWordNodes(nodes, word, w, out!)
  return null
}

/**
 * Materializes elements (or first element) matching the word-wise AND of
 * `bitsets` (minus optional `negBitsets`) within `[start, end)` via
 * signed-int32 peeled word loops and `word &= word - 1` bit extraction.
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
  // canon: ignore-next(sentinel-literal) -- 32-bit all-ones word bitmask for bitset range shift, distinct from DOM NO_NODE in .config/engine-constants.json
  const startMask = 0xffffffff << (start & 31)
  const endRem = end & 31
  const endMask = endRem === 0 ? -1 : (-1 >>> (32 - endRem)) | 0
  const out: Element[] | null = firstOnly ? null : []

  if (firstWord === lastWord) {
    const word =
      computeIntersectedWordRaw(firstWord, bitsets, negBitsets) &
      startMask &
      endMask
    const hit = emitBoundaryWord(nodes, word, firstWord, firstOnly, out)
    return firstOnly ? hit : out!
  }
  const fw =
    computeIntersectedWordRaw(firstWord, bitsets, negBitsets) & startMask
  const hit1 = emitBoundaryWord(nodes, fw, firstWord, firstOnly, out)
  if (hit1 !== null) {
    return hit1
  }
  if (firstWord + 1 < lastWord) {
    const hit2 = scanIntersectedMiddle(
      nodes,
      bitsets,
      negBitsets,
      firstWord + 1,
      lastWord,
      firstOnly,
      out,
    )
    if (hit2 !== null) {
      return hit2
    }
  }
  const lw = computeIntersectedWordRaw(lastWord, bitsets, negBitsets) & endMask
  const hit3 = emitBoundaryWord(nodes, lw, lastWord, firstOnly, out)
  return firstOnly ? hit3 : out!
}

/**
 * Extracts dense node indices matching the intersected bitsets directly into a
 * caller-owned `Int32Array` without JS array allocations, returning count
 * written.
 */
export function selectDenseInto(
  bitsets: Uint32Array[],
  negBitsets: Uint32Array[] | null,
  start: number,
  end: number,
  out: Int32Array,
): number {
  if (start >= end || bitsets.length === 0) {
    return 0
  }
  const firstWord = start >>> 5
  const lastWord = (end - 1) >>> 5
  // canon: ignore-next(sentinel-literal) -- 32-bit all-ones word bitmask for bitset range shift, distinct from DOM NO_NODE in .config/engine-constants.json
  const startMask = 0xffffffff << (start & 31)
  const endRem = end & 31
  const endMask = endRem === 0 ? -1 : (-1 >>> (32 - endRem)) | 0
  if (firstWord === lastWord) {
    const word =
      computeIntersectedWordRaw(firstWord, bitsets, negBitsets) &
      startMask &
      endMask
    return word !== 0 ? extractWordDense(word, firstWord, out, 0) : 0
  }
  let pos = 0
  const fw =
    computeIntersectedWordRaw(firstWord, bitsets, negBitsets) & startMask
  if (fw !== 0) {
    pos = extractWordDense(fw, firstWord, out, pos)
  }
  for (let w = firstWord + 1; w < lastWord; w++) {
    const word = computeIntersectedWordRaw(w, bitsets, negBitsets)
    if (word !== 0) {
      pos = extractWordDense(word, w, out, pos)
    }
  }
  const lw = computeIntersectedWordRaw(lastWord, bitsets, negBitsets) & endMask
  if (lw !== 0) {
    pos = extractWordDense(lw, lastWord, out, pos)
  }
  return pos
}
