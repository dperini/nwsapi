import {
  MAX_CLASS_BITS,
  MAX_CLASS_BITS_TOTAL,
  OVERFLOW_CLASS_FLAG,
  readClassString,
} from './buckets.mts'
import { collectLivePreorder, lowerBoundByEnterKey } from './euler/euler.mts'
import {
  BLOOM_H1_SHIFT,
  BLOOM_H2_PRIME,
  BLOOM_H2_SEED,
  BLOOM_H2_SHIFT,
  FNV1A_32_OFFSET,
  FNV1A_32_PRIME,
} from './hash-constants.generated.mts'
import { asciiLower } from './snapshot.mts'
import type { SoaSnapshot } from './snapshot.mts'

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
  let h1 = FNV1A_32_OFFSET ^ prefix
  h1 = Math.imul(h1, FNV1A_32_PRIME)
  let h2 = BLOOM_H2_SEED ^ prefix
  for (let i = 0, len = token.length; i < len; i++) {
    const ch = token.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, FNV1A_32_PRIME)
    h2 = Math.imul(h2 ^ ch, BLOOM_H2_PRIME)
  }
  h1 ^= h1 >>> BLOOM_H1_SHIFT
  h2 ^= h2 >>> BLOOM_H2_SHIFT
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

function growUint32(src: Uint32Array, needed: number): Uint32Array {
  if (src.length >= needed) {
    return src
  }
  const next = new Uint32Array(Math.max(needed, src.length * 2, 32))
  if (src.length > 0) {
    next.set(src, 0)
  }
  return next
}

function syncOneTokenBloom(
  ids: Map<string, number>,
  prefix: number,
  oneBased: boolean,
  lo: Uint32Array,
  hi: Uint32Array,
  prevLen: number,
): { lo: Uint32Array; hi: Uint32Array; len: number } {
  const curSize = ids.size
  if (curSize === prevLen) {
    return { lo, hi, len: prevLen }
  }
  const needed = curSize + (oneBased ? 1 : 0)
  const outLo = growUint32(lo, needed)
  const outHi = growUint32(hi, needed)
  const minId = oneBased ? prevLen + 1 : prevLen
  ids.forEach((id, token) => {
    if (id >= minId && id < outLo.length) {
      computeBloomBits(prefix, token)
      outLo[id] = bloomTmpLo
      outHi[id] = bloomTmpHi
    }
  })
  return { lo: outLo, hi: outHi, len: curSize }
}

/**
 * Incrementally syncs persistent per-token Bloom tables on `snap`, hashing
 * ONLY newly interned tags/IDs/classes (O(1) zero-alloc when unchanged).
 */
export function syncTokenBloomTables(snap: SoaSnapshot): void {
  if (snap.tagIds.size !== snap._tagBloomLen) {
    const res = syncOneTokenBloom(
      snap.tagIds,
      116,
      true,
      snap._tagBloomLo,
      snap._tagBloomHi,
      snap._tagBloomLen,
    )
    snap._tagBloomLo = res.lo
    snap._tagBloomHi = res.hi
    snap._tagBloomLen = res.len
  }
  if (snap.idIds.size !== snap._idBloomLen) {
    const res = syncOneTokenBloom(
      snap.idIds,
      105,
      true,
      snap._idBloomLo,
      snap._idBloomHi,
      snap._idBloomLen,
    )
    snap._idBloomLo = res.lo
    snap._idBloomHi = res.hi
    snap._idBloomLen = res.len
  }
  if (snap.classIds.size !== snap._classBloomLen) {
    const res = syncOneTokenBloom(
      snap.classIds,
      99,
      false,
      snap._classBloomLo,
      snap._classBloomHi,
      snap._classBloomLen,
    )
    snap._classBloomLo = res.lo
    snap._classBloomHi = res.hi
    snap._classBloomLen = res.len
  }
}

function computeSingleNodeSelfBloom(snap: SoaSnapshot, d: number): void {
  const tid = snap.tagId[d]!
  const iid = snap.idId[d]!
  const cLoTbl = snap._classBloomLo
  const cHiTbl = snap._classBloomHi
  let lo = (snap._tagBloomLo[tid]! | snap._idBloomLo[iid]!) >>> 0
  let hi = (snap._tagBloomHi[tid]! | snap._idBloomHi[iid]!) >>> 0
  let bits = snap.classBits[d]!
  while (bits !== 0) {
    const lsb = bits & -bits
    const bit = 31 - Math.clz32(lsb)
    lo = (lo | cLoTbl[bit]!) >>> 0
    hi = (hi | cHiTbl[bit]!) >>> 0
    bits ^= lsb
  }
  const rawHi = snap.classBitsHi[d]!
  let bitsHi = rawHi & ~OVERFLOW_CLASS_FLAG
  while (bitsHi !== 0) {
    const lsb = bitsHi & -bitsHi
    const bit = MAX_CLASS_BITS + (31 - Math.clz32(lsb))
    lo = (lo | cLoTbl[bit]!) >>> 0
    hi = (hi | cHiTbl[bit]!) >>> 0
    bitsHi ^= lsb
  }
  if ((rawHi & OVERFLOW_CLASS_FLAG) !== 0 && snap.overflowClassNodes !== null) {
    const enterKey = snap.enterKey
    const dKey = enterKey !== null ? enterKey[d]! : 0
    snap.overflowClassNodes.forEach((bucket, cid) => {
      if (cid >= MAX_CLASS_BITS_TOTAL && cid < cLoTbl.length) {
        let loI: number
        if (enterKey !== null) {
          loI = lowerBoundByEnterKey(bucket, enterKey, dKey, false)
        } else {
          loI = 0
          let hiI = bucket.length
          while (loI < hiI) {
            const mid = (loI + hiI) >>> 1
            if (bucket[mid]! < d) {
              loI = mid + 1
            } else {
              hiI = mid
            }
          }
        }
        if (loI < bucket.length && bucket[loI] === d) {
          lo = (lo | cLoTbl[cid]!) >>> 0
          hi = (hi | cHiTbl[cid]!) >>> 0
        }
      }
    })
  }
  bloomTmpLo = lo
  bloomTmpHi = hi
}

/**
 * Writes `_selfBloomLo[d]` / `_selfBloomHi[d]` from cached per-token Bloom
 * tables (syncing only newly interned tokens, ZERO string FNV re-hashing).
 */
export function writeSelfBloomFromTables(snap: SoaSnapshot, d: number): void {
  if (
    snap.tagIds.size !== snap._tagBloomLen ||
    snap.idIds.size !== snap._idBloomLen ||
    snap.classIds.size !== snap._classBloomLen
  ) {
    syncTokenBloomTables(snap)
  }
  computeSingleNodeSelfBloom(snap, d)
  snap._selfBloomLo[d] = bloomTmpLo
  snap._selfBloomHi[d] = bloomTmpHi
}

/**
 * Recomputes `ancestorBloomLo`/`ancestorBloomHi` for the strict descendants of
 * dense node `rootIdx` (`[rootIdx + 1, subtreeEnd[rootIdx])`) using cached
 * per-token Bloom tables and per-node `_selfBloomLo/Hi` (ZERO allocations,
 * ZERO DOM reads, O(subtree) propagation only).
 */
export function recomputeSubtreeBlooms(
  snap: SoaSnapshot,
  rootIdx: number,
): void {
  if (!snap.ancestorBloomReady) {
    return
  }
  syncTokenBloomTables(snap)
  const selfLo = snap._selfBloomLo
  const selfHi = snap._selfBloomHi
  const oldLo = selfLo[rootIdx]!
  const oldHi = selfHi[rootIdx]!
  computeSingleNodeSelfBloom(snap, rootIdx)
  const newLo = bloomTmpLo
  const newHi = bloomTmpHi
  if (newLo === oldLo && newHi === oldHi) {
    return
  }
  selfLo[rootIdx] = newLo
  selfHi[rootIdx] = newHi
  const { parentIdx, ancestorBloomLo, ancestorBloomHi } = snap
  if (!snap.isDenseOrdered) {
    const desc = collectLivePreorder(snap, rootIdx, true)
    for (let i = 0, len = desc.length; i < len; i++) {
      const d = desc[i]!
      const p = parentIdx[d]!
      ancestorBloomLo[d] = (ancestorBloomLo[p]! | selfLo[p]!) >>> 0
      ancestorBloomHi[d] = (ancestorBloomHi[p]! | selfHi[p]!) >>> 0
    }
    return
  }
  const end = snap.subtreeEnd[rootIdx]!
  if (rootIdx + 1 >= end) {
    return
  }
  for (let d = rootIdx + 1; d < end; d++) {
    const p = parentIdx[d]!
    ancestorBloomLo[d] = (ancestorBloomLo[p]! | selfLo[p]!) >>> 0
    ancestorBloomHi[d] = (ancestorBloomHi[p]! | selfHi[p]!) >>> 0
  }
}

/**
 * Lazily materializes `snap.ancestorBloomLo`, `snap.ancestorBloomHi`, and
 * persistent `_selfBloomLo`/`_selfBloomHi` on first demand (ZERO DOM reads).
 */
export function ensureAncestorBlooms(snap: SoaSnapshot): void {
  const len = snap.nodes.length
  if (snap.ancestorBloomReady && snap.ancestorBloomLo.length >= len) {
    return
  }
  syncTokenBloomTables(snap)
  const cap = snap.capacity >= len ? snap.capacity : len
  const selfLo = new Uint32Array(cap)
  const selfHi = new Uint32Array(cap)
  const {
    tagId,
    idId,
    classBits,
    classBitsHi,
    parentIdx,
    overflowClassNodes,
    _tagBloomLo: tLo,
    _tagBloomHi: tHi,
    _idBloomLo: iLo,
    _idBloomHi: iHi,
    _classBloomLo: cLo,
    _classBloomHi: cHi,
  } = snap

  for (let d = 0; d < len; d++) {
    const tid = tagId[d]!
    const iid = idId[d]!
    let lo = tLo[tid]! | iLo[iid]!
    let hi = tHi[tid]! | iHi[iid]!
    let bits = classBits[d]!
    while (bits !== 0) {
      const lsb = bits & -bits
      const bit = 31 - Math.clz32(lsb)
      lo |= cLo[bit]!
      hi |= cHi[bit]!
      bits ^= lsb
    }
    let bitsHi = classBitsHi[d]! & ~OVERFLOW_CLASS_FLAG
    while (bitsHi !== 0) {
      const lsb = bitsHi & -bitsHi
      const bit = MAX_CLASS_BITS + (31 - Math.clz32(lsb))
      lo |= cLo[bit]!
      hi |= cHi[bit]!
      bitsHi ^= lsb
    }
    selfLo[d] = lo
    selfHi[d] = hi
  }

  if (overflowClassNodes !== null) {
    overflowClassNodes.forEach((bucket, cid) => {
      if (cid >= MAX_CLASS_BITS_TOTAL && cid < cLo.length) {
        const ovLo = cLo[cid]!
        const ovHi = cHi[cid]!
        for (let i = 0, bLen = bucket.length; i < bLen; i++) {
          const d = bucket[i]!
          selfLo[d] = selfLo[d]! | ovLo
          selfHi[d] = selfHi[d]! | ovHi
        }
      }
    })
  }

  const bloomBuf = new ArrayBuffer(cap * 8)
  const backingLo = new Uint32Array(bloomBuf, 0, cap)
  const backingHi = new Uint32Array(bloomBuf, cap * 4, cap)
  if (snap.isDenseOrdered) {
    for (let d = 0; d < len; d++) {
      const p = parentIdx[d]!
      if (p >= 0) {
        backingLo[d] = backingLo[p]! | selfLo[p]!
        backingHi[d] = backingHi[p]! | selfHi[p]!
      }
    }
  } else {
    const order = collectLivePreorder(snap, 0, false)
    for (let i = 0, oLen = order.length; i < oLen; i++) {
      const d = order[i]!
      const p = parentIdx[d]!
      if (p >= 0) {
        backingLo[d] = backingLo[p]! | selfLo[p]!
        backingHi[d] = backingHi[p]! | selfHi[p]!
      }
    }
  }
  snap._selfBloomLo = selfLo
  snap._selfBloomHi = selfHi
  snap._bloomLo = backingLo
  snap._bloomHi = backingHi
  snap.ancestorBloomLo = backingLo
  snap.ancestorBloomHi = backingHi
  snap.ancestorBloomReady = true
}

/**
 * Tests whether node `d`'s ancestor Bloom filter contains all bits of `(lo,
 * hi)` using signed 32-bit bitwise ops (avoids unsigned heap-number boxing).
 */
export function ancestorBloomMayMatch(
  ancestorBloomLo: Uint32Array,
  ancestorBloomHi: Uint32Array,
  d: number,
  lo: number,
  hi: number,
): boolean {
  const sLo = lo | 0
  const sHi = hi | 0
  return (
    (ancestorBloomLo[d]! & sLo) === sLo && (ancestorBloomHi[d]! & sHi) === sHi
  )
}
