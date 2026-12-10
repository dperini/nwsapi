import {
  MAX_CLASS_BITS,
  MAX_CLASS_BITS_TOTAL,
  OVERFLOW_CLASS_FLAG,
  readClassString,
} from './buckets.mts'
import { asciiLower } from './snapshot.mts'
import type { SoaSnapshot } from './snapshot.mts'

const FNV_OFFSET = 0x811c9dc5
const FNV_PRIME = 0x01000193

/**
 * Scratch outputs for zero-allocation Bloom hashing.
 */
export let bloomTmpLo = 0
export let bloomTmpHi = 0

/**
 * Zero-allocation Bloom bit calculation writing directly into `bloomTmpLo` /
 * `bloomTmpHi`.
 */
export function computeBloomBits(prefix: number, token: string): void {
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
  bloomTmpLo = lo >>> 0
  bloomTmpHi = hi >>> 0
}

/**
 * Computes two independent 6-bit positions (packed into low/high 32-bit masks)
 * for a prefixed token such as `"t:div"`, `"c:active"`, or `"i:main"`.
 */
export function hashBloomBits(prefix: number, token: string): [number, number] {
  computeBloomBits(prefix, token)
  return [bloomTmpLo, bloomTmpHi]
}

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13
}

/**
 * Computes the 64-bit Bloom signature contributed by `tag`, `id`, and
 * `rawClass` without allocating tuples or re-reading the DOM.
 */
export function computeSelfBloomFromParts(
  tag: string,
  id: string,
  rawClass: string,
): void {
  computeBloomBits(116, tag)
  let lo = bloomTmpLo
  let hi = bloomTmpHi

  if (id) {
    computeBloomBits(105, id)
    lo = (lo | bloomTmpLo) >>> 0
    hi = (hi | bloomTmpHi) >>> 0
  }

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
      computeBloomBits(99, tok)
      lo = (lo | bloomTmpLo) >>> 0
      hi = (hi | bloomTmpHi) >>> 0
      i = end + 1
    }
  }
  bloomTmpLo = lo
  bloomTmpHi = hi
}

/**
 * Computes the 64-bit Bloom signature contributed by `el` itself (its tag,
 * optional id, and class tokens) for its descendants' ancestor Bloom filters.
 */
export function elementSelfBloom(el: Element): [number, number] {
  const tag = asciiLower(el.nodeName)
  const id = typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
  const rawClass = readClassString(el)
  computeSelfBloomFromParts(tag, id, rawClass)
  return [bloomTmpLo, bloomTmpHi]
}

function buildTokenBloomTable(
  ids: Map<string, number>,
  prefix: number,
  oneBased: boolean,
): { lo: Uint32Array; hi: Uint32Array } {
  const size = ids.size + (oneBased ? 1 : 0)
  const lo = new Uint32Array(size)
  const hi = new Uint32Array(size)
  ids.forEach((id, token) => {
    if (id < size) {
      computeBloomBits(prefix, token)
      lo[id] = bloomTmpLo
      hi[id] = bloomTmpHi
    }
  })
  return { lo, hi }
}

/**
 * Builds strict-ancestor 64-bit Bloom arrays (`lo`, `hi`) purely from already
 * interned SoA integer arrays with ZERO DOM property reads.
 */
export function buildAncestorBloomsFromSoa(
  tagId: Int32Array,
  idId: Int32Array,
  classBits: Int32Array,
  classBitsHi: Int32Array,
  parentIdx: Int32Array,
  tagIds: Map<string, number>,
  idIds: Map<string, number>,
  classIds: Map<string, number>,
  overflowClassNodes: Map<number, Int32Array> | null,
  capacity?: number,
): {
  ancestorBloomLo: Uint32Array
  ancestorBloomHi: Uint32Array
  backingLo: Uint32Array
  backingHi: Uint32Array
} {
  const len = tagId.length
  const cap = capacity && capacity >= len ? capacity : len
  const tagTbl = buildTokenBloomTable(tagIds, 116, true)
  const idTbl = buildTokenBloomTable(idIds, 105, true)
  const clsTbl = buildTokenBloomTable(classIds, 99, false)
  const selfLo = new Uint32Array(len)
  const selfHi = new Uint32Array(len)

  for (let d = 0; d < len; d++) {
    const tid = tagId[d]!
    const iid = idId[d]!
    let lo = (tagTbl.lo[tid]! | idTbl.lo[iid]!) >>> 0
    let hi = (tagTbl.hi[tid]! | idTbl.hi[iid]!) >>> 0
    let bits = classBits[d]!
    while (bits !== 0) {
      const lsb = bits & -bits
      const bit = 31 - Math.clz32(lsb)
      lo = (lo | clsTbl.lo[bit]!) >>> 0
      hi = (hi | clsTbl.hi[bit]!) >>> 0
      bits ^= lsb
    }
    let bitsHi = classBitsHi[d]! & ~OVERFLOW_CLASS_FLAG
    while (bitsHi !== 0) {
      const lsb = bitsHi & -bitsHi
      const bit = MAX_CLASS_BITS + (31 - Math.clz32(lsb))
      lo = (lo | clsTbl.lo[bit]!) >>> 0
      hi = (hi | clsTbl.hi[bit]!) >>> 0
      bitsHi ^= lsb
    }
    selfLo[d] = lo
    selfHi[d] = hi
  }

  if (overflowClassNodes !== null) {
    overflowClassNodes.forEach((bucket, cid) => {
      if (cid >= MAX_CLASS_BITS_TOTAL && cid < clsTbl.lo.length) {
        const cLo = clsTbl.lo[cid]!
        const cHi = clsTbl.hi[cid]!
        for (let i = 0, bLen = bucket.length; i < bLen; i++) {
          const d = bucket[i]!
          selfLo[d] = (selfLo[d]! | cLo) >>> 0
          selfHi[d] = (selfHi[d]! | cHi) >>> 0
        }
      }
    })
  }

  const backingLo = new Uint32Array(cap)
  const backingHi = new Uint32Array(cap)
  for (let d = 0; d < len; d++) {
    const p = parentIdx[d]!
    if (p >= 0) {
      backingLo[d] = (backingLo[p]! | selfLo[p]!) >>> 0
      backingHi[d] = (backingHi[p]! | selfHi[p]!) >>> 0
    }
  }
  return {
    ancestorBloomLo: backingLo.subarray(0, len),
    ancestorBloomHi: backingHi.subarray(0, len),
    backingLo,
    backingHi,
  }
}

/**
 * Recomputes `ancestorBloomLo`/`ancestorBloomHi` for the strict descendants of
 * dense node `rootIdx` (`[rootIdx + 1, subtreeEnd[rootIdx])`) PURELY from
 * interned SoA integer arrays (ZERO DOM reads!). Returns immediately when
 * lazy ancestor blooms have not been materialized yet.
 */
export function recomputeSubtreeBlooms(
  snap: SoaSnapshot,
  rootIdx: number,
): void {
  if (!snap.ancestorBloomReady) {
    return
  }
  const end = snap.subtreeEnd[rootIdx]!
  if (rootIdx + 1 >= end) {
    return
  }
  const {
    tagId,
    idId,
    classBits,
    classBitsHi,
    parentIdx,
    ancestorBloomLo,
    ancestorBloomHi,
    overflowClassNodes,
  } = snap
  const tagTbl = buildTokenBloomTable(snap.tagIds, 116, true)
  const idTbl = buildTokenBloomTable(snap.idIds, 105, true)
  const clsTbl = buildTokenBloomTable(snap.classIds, 99, false)
  const span = end - rootIdx
  const selfLo = new Uint32Array(span)
  const selfHi = new Uint32Array(span)

  for (let d = rootIdx; d < end; d++) {
    const tid = tagId[d]!
    const iid = idId[d]!
    let lo = (tagTbl.lo[tid]! | idTbl.lo[iid]!) >>> 0
    let hi = (tagTbl.hi[tid]! | idTbl.hi[iid]!) >>> 0
    let bits = classBits[d]!
    while (bits !== 0) {
      const lsb = bits & -bits
      const bit = 31 - Math.clz32(lsb)
      lo = (lo | clsTbl.lo[bit]!) >>> 0
      hi = (hi | clsTbl.hi[bit]!) >>> 0
      bits ^= lsb
    }
    let bitsHi = classBitsHi[d]! & ~OVERFLOW_CLASS_FLAG
    while (bitsHi !== 0) {
      const lsb = bitsHi & -bitsHi
      const bit = MAX_CLASS_BITS + (31 - Math.clz32(lsb))
      lo = (lo | clsTbl.lo[bit]!) >>> 0
      hi = (hi | clsTbl.hi[bit]!) >>> 0
      bitsHi ^= lsb
    }
    selfLo[d - rootIdx] = lo
    selfHi[d - rootIdx] = hi
  }

  if (overflowClassNodes !== null) {
    overflowClassNodes.forEach((bucket, cid) => {
      if (cid >= MAX_CLASS_BITS_TOTAL && cid < clsTbl.lo.length) {
        const cLo = clsTbl.lo[cid]!
        const cHi = clsTbl.hi[cid]!
        // Binary-search to rootIdx
        let loI = 0
        let hiI = bucket.length
        while (loI < hiI) {
          const mid = (loI + hiI) >>> 1
          if (bucket[mid]! < rootIdx) {
            loI = mid + 1
          } else {
            hiI = mid
          }
        }
        for (let i = loI, bLen = bucket.length; i < bLen; i++) {
          const d = bucket[i]!
          if (d >= end) {
            break
          }
          selfLo[d - rootIdx] = (selfLo[d - rootIdx]! | cLo) >>> 0
          selfHi[d - rootIdx] = (selfHi[d - rootIdx]! | cHi) >>> 0
        }
      }
    })
  }

  for (let d = rootIdx + 1; d < end; d++) {
    const p = parentIdx[d]!
    const pSelfLo = p >= rootIdx ? selfLo[p - rootIdx]! : 0
    const pSelfHi = p >= rootIdx ? selfHi[p - rootIdx]! : 0
    ancestorBloomLo[d] = (ancestorBloomLo[p]! | pSelfLo) >>> 0
    ancestorBloomHi[d] = (ancestorBloomHi[p]! | pSelfHi) >>> 0
  }
}

/**
 * Lazily materializes `snap.ancestorBloomLo` and `snap.ancestorBloomHi` on
 * first demand (SelectorSet, explain, or multi-step descendant pruning).
 */
export function ensureAncestorBlooms(snap: SoaSnapshot): void {
  if (
    snap.ancestorBloomReady &&
    snap.ancestorBloomLo.length === snap.nodes.length
  ) {
    return
  }
  const built = buildAncestorBloomsFromSoa(
    snap.tagId,
    snap.idId,
    snap.classBits,
    snap.classBitsHi,
    snap.parentIdx,
    snap.tagIds,
    snap.idIds,
    snap.classIds,
    snap.overflowClassNodes,
    snap.capacity,
  )
  snap._bloomLo = built.backingLo
  snap._bloomHi = built.backingHi
  snap.ancestorBloomLo = built.ancestorBloomLo
  snap.ancestorBloomHi = built.ancestorBloomHi
  snap.ancestorBloomReady = true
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
