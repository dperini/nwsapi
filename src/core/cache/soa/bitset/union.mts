import { popcount32 } from './bitset.mts'

function extractUnionWordNodes(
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

function firstNodeInUnionWord(
  nodes: Element[],
  word: number,
  w: number,
): Element {
  return nodes[(w << 5) + (31 - Math.clz32(word & -word))]!
}

function emitUnionBoundary(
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
    return firstNodeInUnionWord(nodes, word, w)
  }
  extractUnionWordNodes(nodes, word, w, out!)
  return null
}

function computeUnionWordRaw(w: number, bitsets: Uint32Array[]): number {
  let word = bitsets[0]![w]! | 0
  for (let k = 1, bLen = bitsets.length; k < bLen; k++) {
    word |= bitsets[k]![w]!
  }
  return word
}

function countUnionMiddle(
  bitsets: Uint32Array[],
  fromW: number,
  toW: number,
): number {
  let total = 0
  if (bitsets.length === 2) {
    const b0 = bitsets[0]!
    const b1 = bitsets[1]!
    let w = fromW
    const limit = toW - 1
    for (; w < limit; w += 2) {
      const w0 = b0[w]! | b1[w]!
      const w1 = b0[w + 1]! | b1[w + 1]!
      if (w0 !== 0) {
        total += popcount32(w0)
      }
      if (w1 !== 0) {
        total += popcount32(w1)
      }
    }
    if (w < toW) {
      const w0 = b0[w]! | b1[w]!
      if (w0 !== 0) {
        total += popcount32(w0)
      }
    }
    return total
  }
  for (let w = fromW; w < toW; w++) {
    const word = computeUnionWordRaw(w, bitsets)
    if (word !== 0) {
      total += popcount32(word)
    }
  }
  return total
}

/**
 * Counts set bits across `[start, end)` in the word-wise OR union of `bitsets`
 * (zero allocations, peeled boundaries, 2× unrolled SWAR popcount).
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
  // canon: ignore-next(sentinel-literal) -- 32-bit all-ones word bitmask for bitset range shift, distinct from DOM NO_NODE in .config/engine-constants.json
  const startMask = 0xffffffff << (start & 31)
  const endRem = end & 31
  const endMask = endRem === 0 ? -1 : (-1 >>> (32 - endRem)) | 0
  if (firstWord === lastWord) {
    const word = computeUnionWordRaw(firstWord, bitsets) & startMask & endMask
    return word !== 0 ? popcount32(word) : 0
  }
  let total = 0
  const fw = computeUnionWordRaw(firstWord, bitsets) & startMask
  if (fw !== 0) {
    total += popcount32(fw)
  }
  if (firstWord + 1 < lastWord) {
    total += countUnionMiddle(bitsets, firstWord + 1, lastWord)
  }
  const lw = computeUnionWordRaw(lastWord, bitsets) & endMask
  if (lw !== 0) {
    total += popcount32(lw)
  }
  return total
}

function scanUnionMiddle(
  nodes: Element[],
  bitsets: Uint32Array[],
  fromW: number,
  toW: number,
  firstOnly: boolean,
  out: Element[] | null,
): Element | null {
  if (bitsets.length === 2) {
    const b0 = bitsets[0]!
    const b1 = bitsets[1]!
    if (firstOnly) {
      for (let w = fromW; w < toW; w++) {
        const word = b0[w]! | b1[w]!
        if (word !== 0) {
          return firstNodeInUnionWord(nodes, word, w)
        }
      }
      return null
    }
    const dst = out!
    for (let w = fromW; w < toW; w++) {
      const word = b0[w]! | b1[w]!
      if (word !== 0) {
        extractUnionWordNodes(nodes, word, w, dst)
      }
    }
    return null
  }
  if (firstOnly) {
    for (let w = fromW; w < toW; w++) {
      const word = computeUnionWordRaw(w, bitsets)
      if (word !== 0) {
        return firstNodeInUnionWord(nodes, word, w)
      }
    }
    return null
  }
  const dst = out!
  for (let w = fromW; w < toW; w++) {
    const word = computeUnionWordRaw(w, bitsets)
    if (word !== 0) {
      extractUnionWordNodes(nodes, word, w, dst)
    }
  }
  return null
}

/**
 * Materializes elements matching the word-wise OR union of `bitsets` within
 * `[start, end)` in exact document order via signed-int32 peeled word loops.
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
  // canon: ignore-next(sentinel-literal) -- 32-bit all-ones word bitmask for bitset range shift, distinct from DOM NO_NODE in .config/engine-constants.json
  const startMask = 0xffffffff << (start & 31)
  const endRem = end & 31
  const endMask = endRem === 0 ? -1 : (-1 >>> (32 - endRem)) | 0
  const out: Element[] | null = firstOnly ? null : []

  if (firstWord === lastWord) {
    const word = computeUnionWordRaw(firstWord, bitsets) & startMask & endMask
    const hit = emitUnionBoundary(nodes, word, firstWord, firstOnly, out)
    return firstOnly ? hit : out!
  }
  const fw = computeUnionWordRaw(firstWord, bitsets) & startMask
  const hit1 = emitUnionBoundary(nodes, fw, firstWord, firstOnly, out)
  if (hit1 !== null) {
    return hit1
  }
  if (firstWord + 1 < lastWord) {
    const hit2 = scanUnionMiddle(
      nodes,
      bitsets,
      firstWord + 1,
      lastWord,
      firstOnly,
      out,
    )
    if (hit2 !== null) {
      return hit2
    }
  }
  const lw = computeUnionWordRaw(lastWord, bitsets) & endMask
  const hit3 = emitUnionBoundary(nodes, lw, lastWord, firstOnly, out)
  return firstOnly ? hit3 : out!
}
