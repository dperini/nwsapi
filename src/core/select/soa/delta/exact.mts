import { lowerBoundByEnterKey } from '../../../cache/soa/euler/euler.mts'
import { getNodeDense } from '../../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../../cache/soa/snapshot.mts'
import type { PreparedSoa } from '../cache.mts'
import { lowerBoundInt32From, spliceDenseRange } from './dense.mts'

const EMPTY_NODES: Element[] = []
const EMPTY_INT32 = new Int32Array(0)

function insertPackedNode(
  matchedNodes: Element[],
  pos: number,
  el: Element,
): Element[] {
  const oldLen = matchedNodes.length
  const next: Element[] = []
  for (let i = 0; i < pos; i++) {
    next[i] = matchedNodes[i]!
  }
  next[pos] = el
  for (let i = pos; i < oldLen; i++) {
    next[i + 1] = matchedNodes[i]!
  }
  return next
}

function removePackedNode(matchedNodes: Element[], pos: number): Element[] {
  const oldLen = matchedNodes.length
  const next: Element[] = []
  for (let i = 0; i < pos; i++) {
    next[i] = matchedNodes[i]!
  }
  for (let i = pos + 1; i < oldLen; i++) {
    next[i - 1] = matchedNodes[i]!
  }
  return next
}

export function spliceMatchedSingle(
  matchedNodes: Element[],
  pos: number,
  el: Element | null,
): Element[] {
  return el !== null
    ? insertPackedNode(matchedNodes, pos, el)
    : removePackedNode(matchedNodes, pos)
}

export function spliceMatchedRange(
  matchedNodes: Element[],
  idxLo: number,
  idxHi: number,
  delta: Element[],
): Element[] {
  const oldLen = matchedNodes.length
  const deltaLen = delta.length
  const next: Element[] = []
  for (let i = 0; i < idxLo; i++) {
    next[i] = matchedNodes[i]!
  }
  for (let i = 0; i < deltaLen; i++) {
    next[idxLo + i] = delta[i]!
  }
  const tailOffset = idxLo + deltaLen
  for (let i = idxHi; i < oldLen; i++) {
    next[tailOffset + (i - idxHi)] = matchedNodes[i]!
  }
  return next
}

export function patchSingleExactNode(
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  matchedNodes: Element[],
  bucket: Int32Array,
  d: number,
  nowMatches: boolean,
): boolean {
  const oldLen = matchedNodes.length
  const bLen = bucket.length
  if (bLen === oldLen) {
    return true
  }
  const enterKey = snap.enterKey
  const pos =
    enterKey !== null
      ? lowerBoundByEnterKey(bucket, enterKey, enterKey[d]!, false)
      : lowerBoundInt32From(bucket, d, 0)
  if (nowMatches) {
    if (bLen !== oldLen + 1 || pos >= bLen || bucket[pos] !== d) {
      return false
    }
    const next = insertPackedNode(matchedNodes, pos, snap.nodes[d]!)
    prepared.matchedNodes = next
    prepared.firstNode = next[0]!
    snap.matchedDenseBytes += 8
    return true
  }
  if (
    bLen + 1 !== oldLen ||
    pos >= oldLen ||
    matchedNodes[pos] !== snap.nodes[d]
  ) {
    return false
  }
  snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes - 8)
  if (oldLen === 1) {
    prepared.matchedNodes = EMPTY_NODES
    prepared.firstNode = null
    return true
  }
  const next = removePackedNode(matchedNodes, pos)
  prepared.matchedNodes = next
  prepared.firstNode = next[0]!
  return true
}

export function patchRangeExactNodes(
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  matchedNodes: Element[],
  bucket: Int32Array,
  lo: number,
  hi: number,
): boolean {
  const bLen = bucket.length
  const bLo = lowerBoundInt32From(bucket, lo, 0)
  const bHi = lowerBoundInt32From(bucket, hi, bLo)
  const oldLen = matchedNodes.length
  const idxLo = bLo
  const idxHi = oldLen - (bLen - bHi)
  if (idxLo < 0 || idxLo > idxHi || idxHi > oldLen) {
    return false
  }
  const deltaLen = bHi - bLo
  if (idxHi - idxLo === 0 && deltaLen === 0) {
    return true
  }
  snap.matchedDenseBytes = Math.max(
    0,
    snap.matchedDenseBytes + (bLen - oldLen) * 8,
  )
  if (bLen === 0) {
    prepared.matchedNodes = EMPTY_NODES
    prepared.firstNode = null
    return true
  }
  const { nodes } = snap
  const next: Element[] = []
  for (let i = 0; i < idxLo; i++) {
    next[i] = matchedNodes[i]!
  }
  for (let i = 0; i < deltaLen; i++) {
    next[idxLo + i] = nodes[bucket[bLo + i]!]!
  }
  const tailOffset = idxLo + deltaLen
  for (let i = idxHi; i < oldLen; i++) {
    next[tailOffset + (i - idxHi)] = matchedNodes[i]!
  }
  prepared.matchedNodes = next
  prepared.firstNode = next[0]!
  return true
}

function isTailAppend(
  snap: SoaSnapshot,
  matchedNodes: Element[],
  existingDense: Int32Array | null,
  lo: number,
): boolean {
  const oldLen = matchedNodes.length
  if (oldLen === 0) {
    return true
  }
  if (existingDense !== null && existingDense.length === oldLen) {
    return existingDense[oldLen - 1]! < lo
  }
  const lastD = getNodeDense(snap, matchedNodes[oldLen - 1]!)
  return lastD !== undefined && lastD < lo
}

export function tryPureTailAppend(
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  matchedNodes: Element[],
  lo: number,
  delta: Element[],
  deltaDense: number[],
): boolean {
  const existingDense = prepared.matchedDense
  if (!isTailAppend(snap, matchedNodes, existingDense, lo)) {
    return false
  }
  const deltaLen = delta.length
  if (deltaLen === 0) {
    return true
  }
  const oldLen = matchedNodes.length
  snap.matchedDenseBytes = Math.max(0, snap.matchedDenseBytes + deltaLen * 8)
  if (existingDense !== null && existingDense.length === oldLen) {
    spliceDenseRange(snap, prepared, existingDense, oldLen, oldLen, deltaDense)
  }
  if (oldLen === 0) {
    prepared.matchedNodes = delta
    prepared.firstNode = delta[0]!
    return true
  }
  const next: Element[] = []
  for (let i = 0; i < oldLen; i++) {
    next[i] = matchedNodes[i]!
  }
  for (let i = 0; i < deltaLen; i++) {
    next[oldLen + i] = delta[i]!
  }
  prepared.matchedNodes = next
  prepared.firstNode = next[0]!
  return true
}

export function applyTailCut(
  snap: SoaSnapshot,
  prepared: PreparedSoa,
  tailCut: number,
): void {
  const matchedNodes = prepared.matchedNodes
  if (matchedNodes === null) {
    prepared.firstNode = undefined
    return
  }
  const oldLen = matchedNodes.length
  if (oldLen === 0) {
    return
  }
  const dense = prepared.matchedDense
  let cutLen = oldLen
  if (dense !== null && dense.length === oldLen) {
    while (cutLen > 0 && dense[cutLen - 1]! >= tailCut) {
      cutLen--
    }
    if (cutLen === oldLen) {
      return
    }
    prepared.matchedDense =
      cutLen === 0 ? EMPTY_INT32 : dense.subarray(0, cutLen)
    snap.matchedDenseBytes = Math.max(
      0,
      snap.matchedDenseBytes - (oldLen - cutLen) * 4,
    )
  } else {
    while (cutLen > 0) {
      const d = getNodeDense(snap, matchedNodes[cutLen - 1]!)
      if (d !== undefined && d < tailCut) {
        break
      }
      cutLen--
    }
    if (cutLen === oldLen) {
      return
    }
  }
  snap.matchedDenseBytes = Math.max(
    0,
    snap.matchedDenseBytes - (oldLen - cutLen) * 8,
  )
  if (cutLen === 0) {
    prepared.matchedNodes = EMPTY_NODES
    prepared.firstNode = null
    return
  }
  const next = matchedNodes.slice(0, cutLen)
  prepared.matchedNodes = next
  prepared.firstNode = next[0]!
}
