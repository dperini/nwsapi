import { readClassString } from './buckets.mts'
import { asciiLower } from './snapshot.mts'

const FNV_OFFSET = 0x811c9dc5
const FNV_PRIME = 0x01000193

/**
 * Computes two independent 6-bit positions (packed into low/high 32-bit masks)
 * for a prefixed token such as `"t:div"`, `"c:active"`, or `"i:main"`.
 */
export function hashBloomBits(prefix: number, token: string): [number, number] {
  let h1 = FNV_OFFSET ^ prefix
  h1 = Math.imul(h1, FNV_PRIME)
  let h2 = 0x9e3779b9 ^ prefix
  for (let i = 0, len = token.length; i < len; i++) {
    const ch = token.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, FNV_PRIME)
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b)
  }
  h1 ^= h1 >>> 16
  h2 ^= h2 >>> 13
  const b1 = h1 & 63
  const b2 = h2 & 63
  let lo = 0
  let hi = 0
  if (b1 < 32) {
    lo |= 1 << b1
  } else {
    hi |= 1 << (b1 - 32)
  }
  if (b2 < 32) {
    lo |= 1 << b2
  } else {
    hi |= 1 << (b2 - 32)
  }
  return [lo >>> 0, hi >>> 0]
}

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13
}

/**
 * Computes the 64-bit Bloom signature contributed by `el` itself (its tag,
 * optional id, and class tokens) for its descendants' ancestor Bloom filters.
 */
export function elementSelfBloom(el: Element): [number, number] {
  const tag = asciiLower(el.nodeName)
  const tagBits = hashBloomBits(116, tag)
  let lo = tagBits[0]
  let hi = tagBits[1]

  const id = typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
  if (id) {
    const idBits = hashBloomBits(105, id)
    lo = (lo | idBits[0]) >>> 0
    hi = (hi | idBits[1]) >>> 0
  }

  const rawClass = readClassString(el)
  if (rawClass) {
    for (let i = 0, len = rawClass.length; i < len;) {
      while (i < len && isSpace(rawClass.charCodeAt(i))) {
        i++
      }
      if (i >= len) {
        break
      }
      let end = i + 1
      while (end < len && !isSpace(rawClass.charCodeAt(end))) {
        end++
      }
      const tok = i === 0 && end === len ? rawClass : rawClass.slice(i, end)
      const cBits = hashBloomBits(99, tok)
      lo = (lo | cBits[0]) >>> 0
      hi = (hi | cBits[1]) >>> 0
      i = end + 1
    }
  }
  return [lo, hi]
}

/**
 * Builds strict-ancestor 64-bit Bloom arrays (`lo`, `hi`) in one linear
 * document-order pass over `nodes` and `parentIdx`.
 */
export function buildAncestorBlooms(
  nodes: Element[],
  parentIdx: Int32Array,
): { ancestorBloomLo: Uint32Array; ancestorBloomHi: Uint32Array } {
  const len = nodes.length
  const selfLo = new Uint32Array(len)
  const selfHi = new Uint32Array(len)
  const ancestorBloomLo = new Uint32Array(len)
  const ancestorBloomHi = new Uint32Array(len)
  for (let d = 0; d < len; d++) {
    const self = elementSelfBloom(nodes[d]!)
    selfLo[d] = self[0]
    selfHi[d] = self[1]
    const p = parentIdx[d]!
    if (p >= 0) {
      ancestorBloomLo[d] = (ancestorBloomLo[p]! | selfLo[p]!) >>> 0
      ancestorBloomHi[d] = (ancestorBloomHi[p]! | selfHi[p]!) >>> 0
    }
  }
  return { ancestorBloomLo, ancestorBloomHi }
}

/**
 * Recomputes `ancestorBloomLo`/`ancestorBloomHi` for the strict descendants of
 * dense node `rootIdx` (`[rootIdx + 1, subtreeEnd[rootIdx])`).
 */
export function recomputeSubtreeBlooms(
  nodes: Element[],
  parentIdx: Int32Array,
  subtreeEnd: Int32Array,
  ancestorBloomLo: Uint32Array,
  ancestorBloomHi: Uint32Array,
  rootIdx: number,
): void {
  const end = subtreeEnd[rootIdx]!
  if (rootIdx + 1 >= end) {
    return
  }
  const span = end - rootIdx
  const selfLo = new Uint32Array(span)
  const selfHi = new Uint32Array(span)
  const rootSelf = elementSelfBloom(nodes[rootIdx]!)
  selfLo[0] = rootSelf[0]
  selfHi[0] = rootSelf[1]
  for (let d = rootIdx + 1; d < end; d++) {
    const self = elementSelfBloom(nodes[d]!)
    selfLo[d - rootIdx] = self[0]
    selfHi[d - rootIdx] = self[1]
    const p = parentIdx[d]!
    const pSelfLo = p >= rootIdx ? selfLo[p - rootIdx]! : 0
    const pSelfHi = p >= rootIdx ? selfHi[p - rootIdx]! : 0
    ancestorBloomLo[d] = (ancestorBloomLo[p]! | pSelfLo) >>> 0
    ancestorBloomHi[d] = (ancestorBloomHi[p]! | pSelfHi) >>> 0
  }
}

/**
 * Tests whether node `d`'s ancestor Bloom filter contains all bits of `(lo,
 * hi)`.
 */
export function ancestorBloomMayMatch(
  ancestorBloomLo: Uint32Array,
  ancestorBloomHi: Uint32Array,
  d: number,
  lo: number,
  hi: number,
): boolean {
  const uLo = lo >>> 0
  const uHi = hi >>> 0
  return (
    (ancestorBloomLo[d]! & uLo) >>> 0 === uLo &&
    (ancestorBloomHi[d]! & uHi) >>> 0 === uHi
  )
}
