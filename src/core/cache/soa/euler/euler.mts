import { invalidateDerivedCaches } from '../buckets.mts'
import { evictUnsafeEulerModes } from '../evict/splice.mts'
import { allocSnapIdShift, stampNodeSlot } from '../root.mts'
import type { SoaSnapshot } from '../types.mts'

export const EULER_STRIDE = 1048576 // 2^20
export const MAX_OUT_OF_ORDER_SLOTS = 64

/**
 * Binary search in a bucket sorted by `enterKey[slot]` ascending.
 */
export function lowerBoundByEnterKey(
  bucket: Int32Array,
  enterKey: Float64Array,
  targetKey: number,
  strictGreater = false,
): number {
  let lo = 0
  let hi = bucket.length
  if (strictGreater) {
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (enterKey[bucket[mid]!]! <= targetKey) {
        lo = mid + 1
      } else {
        hi = mid
      }
    }
    return lo
  }
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (enterKey[bucket[mid]!]! < targetKey) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

/**
 * Inserts or removes slot `d` in `bucket` sorted by `enterKey[slot]` ascending,
 * using headroom-backed in-place `copyWithin` when capacity permits.
 */
export function patchBucketByEnterKey(
  bucket: Int32Array,
  enterKey: Float64Array,
  d: number,
  add: boolean,
): Int32Array {
  const len = bucket.length
  const lo = lowerBoundByEnterKey(bucket, enterKey, enterKey[d]!, false)
  const present = lo < len && bucket[lo] === d
  if (add) {
    if (present) {
      return bucket
    }
    const nextLen = len + 1
    if (bucket.byteOffset === 0 && nextLen * 4 <= bucket.buffer.byteLength) {
      const view = new Int32Array(bucket.buffer, 0, nextLen)
      if (lo < len) {
        view.copyWithin(lo + 1, lo, len)
      }
      view[lo] = d
      return view
    }
    const cap = nextLen + Math.max(8, nextLen >>> 2)
    const view = new Int32Array(new ArrayBuffer(cap * 4), 0, nextLen)
    if (lo > 0) {
      view.set(bucket.subarray(0, lo), 0)
    }
    view[lo] = d
    if (lo < len) {
      view.set(bucket.subarray(lo), lo + 1)
    }
    return view
  }
  if (!present) {
    return bucket
  }
  const nextLen = len - 1
  if (nextLen === 0) {
    return bucket.subarray(0, 0)
  }
  if (lo + 1 < len) {
    bucket.copyWithin(lo, lo + 1, len)
  }
  return bucket.subarray(0, nextLen)
}

function resolvePreorderStop(
  snap: SoaSnapshot,
  origRootSlot: number,
  startSlot: number,
  strictDescendants: boolean,
): number {
  return !strictDescendants && origRootSlot === 0 && snap.isShadowRoot
    ? -1
    : startSlot
}

/**
 * Collects live slot IDs in exact document preorder starting from `rootSlot`
 * (or strict descendants when `strictDescendants` is true) — ZERO DOM reads.
 */
export function collectLivePreorder(
  snap: SoaSnapshot,
  rootSlot = 0,
  strictDescendants = false,
): Int32Array {
  const { firstChildIdx, nextSiblingIdx, parentIdx } = snap
  const out = new Int32Array(snap.liveCount)
  let count = 0
  const startSlot =
    !strictDescendants && rootSlot === 0 ? snap.firstRootChild : rootSlot
  const stopAtRoot = resolvePreorderStop(
    snap,
    rootSlot,
    startSlot,
    strictDescendants,
  )
  let cur = strictDescendants ? firstChildIdx[startSlot]! : startSlot
  while (cur >= 0) {
    out[count++] = cur
    const fc = firstChildIdx[cur]!
    if (fc >= 0) {
      cur = fc
      continue
    }
    if (cur === stopAtRoot) {
      break
    }
    let next = nextSiblingIdx[cur]!
    while (next < 0) {
      const p = parentIdx[cur]!
      if (p < 0 || p === stopAtRoot) {
        return count === out.length ? out : out.subarray(0, count)
      }
      cur = p
      next = nextSiblingIdx[cur]!
    }
    cur = next
  }
  return count === out.length ? out : out.subarray(0, count)
}

/**
 * Transitions a dense-ordered `snap` into Stable-Slot + `Float64` Euler-key
 * mode once on the first mid-tree edit (O(N), ~2 µs for 1,500 nodes).
 */
export function enterEulerMode(snap: SoaSnapshot): void {
  if (!snap.isDenseOrdered) {
    return
  }
  const len = snap.nodes.length
  const cap = Math.max(snap.capacity, len)
  const enterKey = new Float64Array(cap)
  const exitKey = new Float64Array(cap)
  const slotAlive = new Uint8Array(cap)
  const { subtreeEnd } = snap
  let tick = EULER_STRIDE
  const stack: number[] = []
  for (let d = 0; d < len; d++) {
    slotAlive[d] = 1
    while (stack.length > 0 && subtreeEnd[stack[stack.length - 1]!]! <= d) {
      const fin = stack.pop()!
      exitKey[fin] = tick
      tick += EULER_STRIDE
    }
    enterKey[d] = tick
    tick += EULER_STRIDE
    stack[stack.length] = d
  }
  while (stack.length > 0) {
    const fin = stack.pop()!
    exitKey[fin] = tick
    tick += EULER_STRIDE
  }
  snap.enterKey = enterKey
  snap.exitKey = exitKey
  snap.slotAlive = slotAlive
  snap.liveCount = len
  snap.isDenseOrdered = false
  if (snap._spliceCount > 0) {
    const nodeMap = new snap.WeakMapCtor<Element, number>()
    const { nodes } = snap
    for (let d = 0; d < len; d++) {
      nodeMap.set(nodes[d]!, d)
    }
    snap.nodeToDense = nodeMap
    snap._spliceCount = 0
    snap._spliceNew = null
  }
  evictUnsafeEulerModes(snap, false)
}

function remapOverflowOnCompact(
  overflow: Map<number, Int32Array> | null,
  oldToNew: Int32Array,
): void {
  if (overflow === null || overflow.size === 0) {
    return
  }
  overflow.forEach((bucket, cid) => {
    const remapped: number[] = []
    for (let i = 0, len = bucket.length; i < len; i++) {
      const mapped = oldToNew[bucket[i]!]!
      if (mapped >= 0) {
        remapped[remapped.length] = mapped
      }
    }
    if (remapped.length === 0) {
      overflow.delete(cid)
    } else {
      overflow.set(cid, new Int32Array(remapped))
    }
  })
}

function recomputeDenseSubtreeEnd(
  nextFirst: Int32Array,
  nextNext: Int32Array,
  nextSubtree: Int32Array,
  newLen: number,
): void {
  for (let i = newLen - 1; i >= 0; i--) {
    let end = i + 1
    const fc = nextFirst[i]!
    if (fc >= 0) {
      let last = fc
      while (nextNext[last]! >= 0) {
        last = nextNext[last]!
      }
      end = nextSubtree[last]!
    }
    nextSubtree[i] = end
  }
}

function copyCompactBloomCols(
  snap: SoaSnapshot,
  order: Int32Array,
  nextCap: number,
): void {
  if (!snap.ancestorBloomReady) {
    return
  }
  const newLen = order.length
  const nextBloomLo = new Uint32Array(nextCap)
  const nextBloomHi = new Uint32Array(nextCap)
  const nextSelfLo = new Uint32Array(nextCap)
  const nextSelfHi = new Uint32Array(nextCap)
  const { _bloomLo, _bloomHi, _selfBloomLo, _selfBloomHi } = snap
  for (let i = 0; i < newLen; i++) {
    const s = order[i]!
    nextBloomLo[i] = _bloomLo[s]!
    nextBloomHi[i] = _bloomHi[s]!
    nextSelfLo[i] = _selfBloomLo[s]!
    nextSelfHi[i] = _selfBloomHi[s]!
  }
  snap._bloomLo = nextBloomLo
  snap.ancestorBloomLo = nextBloomLo
  snap._bloomHi = nextBloomHi
  snap.ancestorBloomHi = nextBloomHi
  snap._selfBloomLo = nextSelfLo
  snap._selfBloomHi = nextSelfHi
}

/**
 * Compacts a Stable-Slot Euler snapshot back into contiguous dense preorder
 * `[0..liveCount)` using ONLY TypedArray reads (ZERO DOM reads!).
 */
export function compactEulerToDense(snap: SoaSnapshot): void {
  if (snap.isDenseOrdered) {
    return
  }
  const order = collectLivePreorder(snap, 0, false)
  const newLen = order.length
  const oldToNew = new Int32Array(snap.nodes.length)
  oldToNew.fill(-1)
  for (let i = 0; i < newLen; i++) {
    oldToNew[order[i]!] = i
  }
  const nextCap = Math.max(64, newLen + Math.max(32, newLen >> 2))
  const nextNodes: Element[] = []
  const slab = new ArrayBuffer(nextCap * 4 * 11)
  const stride = nextCap * 4
  const nextParent = new Int32Array(slab, 0, nextCap)
  const nextPrev = new Int32Array(slab, stride, nextCap)
  const nextFirst = new Int32Array(slab, stride * 2, nextCap)
  const nextNext = new Int32Array(slab, stride * 3, nextCap)
  const nextSubtree = new Int32Array(slab, stride * 4, nextCap)
  const nextTag = new Int32Array(slab, stride * 5, nextCap)
  const nextId = new Int32Array(slab, stride * 6, nextCap)
  const nextCls = new Int32Array(slab, stride * 7, nextCap)
  const nextClsHi = new Int32Array(slab, stride * 8, nextCap)
  const nextChildIdx = new Int32Array(slab, stride * 9, nextCap)
  const nextChildCnt = new Int32Array(slab, stride * 10, nextCap)

  for (let i = 0; i < newLen; i++) {
    const s = order[i]!
    nextNodes[i] = snap.nodes[s]!
    const p = snap.parentIdx[s]!
    nextParent[i] = p >= 0 ? oldToNew[p]! : -1
    const pv = snap.prevSiblingIdx[s]!
    nextPrev[i] = pv >= 0 ? oldToNew[pv]! : -1
    const fc = snap.firstChildIdx[s]!
    nextFirst[i] = fc >= 0 ? oldToNew[fc]! : -1
    const nx = snap.nextSiblingIdx[s]!
    nextNext[i] = nx >= 0 ? oldToNew[nx]! : -1
    nextTag[i] = snap.tagId[s]!
    nextId[i] = snap.idId[s]!
    nextCls[i] = snap.classBits[s]!
    nextClsHi[i] = snap.classBitsHi[s]!
    nextChildIdx[i] = snap.childIndex[s]!
    nextChildCnt[i] = snap.childCount[s]!
  }

  recomputeDenseSubtreeEnd(nextFirst, nextNext, nextSubtree, newLen)
  remapOverflowOnCompact(snap.overflowClassNodes, oldToNew)
  copyCompactBloomCols(snap, order, nextCap)

  snap.nodes = nextNodes
  snap.snapIdShift = allocSnapIdShift()
  if (snap.useNodeSlot) {
    for (let i = 0; i < newLen; i++) {
      stampNodeSlot(snap, nextNodes[i]!, i)
    }
  }
  snap.capacity = nextCap
  snap.liveCount = newLen
  snap.firstRootChild = 0
  snap._parentIdx = snap.parentIdx = nextParent
  snap._prevSiblingIdx = snap.prevSiblingIdx = nextPrev
  snap._firstChildIdx = snap.firstChildIdx = nextFirst
  snap._nextSiblingIdx = snap.nextSiblingIdx = nextNext
  snap._subtreeEnd = snap.subtreeEnd = nextSubtree
  snap._tagId = snap.tagId = nextTag
  snap._idId = snap.idId = nextId
  snap._classBits = snap.classBits = nextCls
  snap._classBitsHi = snap.classBitsHi = nextClsHi
  snap._childIndex = snap.childIndex = nextChildIdx
  snap._childCount = snap.childCount = nextChildCnt
  snap.isDenseOrdered = true
  snap.enterKey = null
  snap.exitKey = null
  snap.slotAlive = null
  snap.freeSlots.length = 0
  snap.outOfOrderSlots.length = 0
  snap.hasOutOfOrder = false
  snap._spliceCount = 0
  snap._spliceNew = null

  const hadNodeMap = snap.nodeToDense !== null
  invalidateDerivedCaches(snap, false)
  if (hadNodeMap) {
    const nodeMap = new snap.WeakMapCtor<Element, number>()
    for (let i = 0; i < newLen; i++) {
      nodeMap.set(nextNodes[i]!, i)
    }
    snap.nodeToDense = nodeMap
  }
}
