import { elementSelfBloom, recomputeSubtreeBlooms } from './bloom.mts'
import {
  flushSiblings,
  internClassTokens,
  internId,
  internName,
  invalidateDerivedCaches,
  mergeOverflowInserts,
  readClassString,
  shiftOverflowNodes,
  updateParentChildrenMeta,
} from './buckets.mts'
import type { ClassInternState } from './buckets.mts'
import { asciiLower, getNodeDense } from './snapshot.mts'
import type { SoaSnapshot } from './snapshot.mts'

export const MAX_INCREMENTAL_RATIO = 0.25

interface SubtreeCollectResult {
  nodes: Element[]
  parentArr: number[]
  prevSibArr: number[]
  firstChildArr: number[]
  nextSibArr: number[]
  subtreeArr: number[]
  tagArr: number[]
  idArr: number[]
  classArr: number[]
  childIdxArr: number[]
  childCntArr: number[]
  bloomLoArr: number[]
  bloomHiArr: number[]
  overflowLists: Map<number, number[]> | null
}

type Int32SnapField =
  | 'parentIdx'
  | 'prevSiblingIdx'
  | 'firstChildIdx'
  | 'nextSiblingIdx'
  | 'subtreeEnd'
  | 'tagId'
  | 'idId'
  | 'classBits'
  | 'childIndex'
  | 'childCount'

type SubArrField = keyof Omit<
  SubtreeCollectResult,
  'nodes' | 'bloomLoArr' | 'bloomHiArr' | 'overflowLists'
>

const SHIFT_FIELDS = [
  'parentIdx',
  'prevSiblingIdx',
  'firstChildIdx',
  'nextSiblingIdx',
  'subtreeEnd',
] as const

const INSERT_INT32_PAIRS: ReadonlyArray<
  readonly [Int32SnapField, SubArrField]
> = [
  ['parentIdx', 'parentArr'],
  ['prevSiblingIdx', 'prevSibArr'],
  ['firstChildIdx', 'firstChildArr'],
  ['nextSiblingIdx', 'nextSibArr'],
  ['subtreeEnd', 'subtreeArr'],
  ['tagId', 'tagArr'],
  ['idId', 'idArr'],
  ['classBits', 'classArr'],
  ['childIndex', 'childIdxArr'],
  ['childCount', 'childCntArr'],
]

function spliceTypedInsert<T extends Int32Array | Uint32Array>(
  Ctor: { new (length: number): T },
  src: T,
  pos: number,
  inserted: number[],
): T {
  const k = inserted.length
  const out = new Ctor(src.length + k)
  if (pos > 0) {
    out.set(src.subarray(0, pos), 0)
  }
  for (let i = 0; i < k; i++) {
    out[pos + i] = inserted[i]!
  }
  if (pos < src.length) {
    out.set(src.subarray(pos), pos + k)
  }
  return out
}

function spliceTypedRemove<T extends Int32Array | Uint32Array>(
  Ctor: { new (length: number): T },
  src: T,
  start: number,
  end: number,
): T {
  const removed = end - start
  const out = new Ctor(src.length - removed)
  if (start > 0) {
    out.set(src.subarray(0, start), 0)
  }
  if (end < src.length) {
    out.set(src.subarray(end), start)
  }
  return out
}

function spliceElementArray(
  src: Element[],
  pos: number,
  inserted: Element[],
): Element[] {
  const out = src.slice(0, pos)
  for (let i = 0, k = inserted.length; i < k; i++) {
    out[out.length] = inserted[i]!
  }
  for (let i = pos, len = src.length; i < len; i++) {
    out[out.length] = src[i]!
  }
  return out
}

function shiftIndices(
  arr: Int32Array,
  threshold: number,
  delta: number,
  skipStart: number,
  skipEnd: number,
): void {
  for (let i = 0, len = arr.length; i < len; i++) {
    if (i >= skipStart && i < skipEnd) {
      continue
    }
    const v = arr[i]!
    if (v >= threshold) {
      arr[i] = v + delta
    }
  }
}

function advanceSubtreeWalk(
  cur: Element,
  openStack: number[],
  sibsAtDepth: number[][],
  depthRef: { depth: number },
  nodes: Element[],
  subtreeArr: number[],
  childCntArr: number[],
  insertPos: number,
): Element | null {
  let node = cur
  while (openStack.length > 0) {
    const sibling: Element | null = node.nextElementSibling
    if (sibling) {
      return sibling
    }
    flushSiblings(sibsAtDepth, depthRef.depth, childCntArr)
    const finished = openStack.pop()!
    depthRef.depth--
    subtreeArr[finished] = insertPos + nodes.length
    node = nodes[finished]!
  }
  childCntArr[0] = 1
  sibsAtDepth[0]!.length = 0
  return null
}

function collectSubtreeElements(
  root: Element,
  parentIdx: number,
  insertPos: number,
  parentBloomLo: number,
  parentBloomHi: number,
  snap: SoaSnapshot,
  maxNodes: number,
): SubtreeCollectResult | null {
  const nodes: Element[] = []
  const parentArr: number[] = []
  const prevSibArr: number[] = []
  const firstChildArr: number[] = []
  const nextSibArr: number[] = []
  const subtreeArr: number[] = []
  const tagArr: number[] = []
  const idArr: number[] = []
  const classArr: number[] = []
  const childIdxArr: number[] = []
  const childCntArr: number[] = []
  const bloomLoArr: number[] = []
  const bloomHiArr: number[] = []
  const selfLoArr: number[] = []
  const selfHiArr: number[] = []
  const classState: ClassInternState = {
    classIds: snap.classIds,
    overflowLists: null,
    MapCtor: snap.MapCtor,
    hasOverflow: false,
  }
  const openStack: number[] = []
  const sibsAtDepth: number[][] = [[]]
  const depthRef = { depth: 0 }
  let cur: Element | null = root

  while (cur) {
    if (nodes.length >= maxNodes) {
      return null
    }
    const localIdx = nodes.length
    const absIdx = insertPos + localIdx
    nodes[localIdx] = cur
    const pLocal = openStack.length > 0 ? openStack[openStack.length - 1]! : -1
    parentArr[localIdx] = pLocal >= 0 ? insertPos + pLocal : parentIdx
    firstChildArr[localIdx] = -1
    nextSibArr[localIdx] = -1
    tagArr[localIdx] = internName(snap.tagIds, asciiLower(cur.nodeName))
    idArr[localIdx] = internId(snap.idIds, cur)
    classArr[localIdx] = internClassTokens(
      classState,
      readClassString(cur),
      absIdx,
    )
    const selfBloom = elementSelfBloom(cur)
    selfLoArr[localIdx] = selfBloom[0]
    selfHiArr[localIdx] = selfBloom[1]
    bloomLoArr[localIdx] =
      pLocal >= 0
        ? (bloomLoArr[pLocal]! | selfLoArr[pLocal]!) >>> 0
        : parentBloomLo
    bloomHiArr[localIdx] =
      pLocal >= 0
        ? (bloomHiArr[pLocal]! | selfHiArr[pLocal]!) >>> 0
        : parentBloomHi

    const sibs =
      sibsAtDepth[depthRef.depth] || (sibsAtDepth[depthRef.depth] = [])
    const prevLocal = sibs.length > 0 ? sibs[sibs.length - 1]! : -1
    prevSibArr[localIdx] = prevLocal >= 0 ? insertPos + prevLocal : -1
    if (prevLocal >= 0) {
      nextSibArr[prevLocal] = absIdx
    } else if (pLocal >= 0) {
      firstChildArr[pLocal] = absIdx
    }
    sibs[sibs.length] = localIdx
    childIdxArr[localIdx] = sibs.length

    const firstChild: Element | null = cur.firstElementChild
    if (firstChild) {
      openStack[openStack.length] = localIdx
      depthRef.depth++
      cur = firstChild
      continue
    }

    subtreeArr[localIdx] = insertPos + nodes.length
    cur = advanceSubtreeWalk(
      cur,
      openStack,
      sibsAtDepth,
      depthRef,
      nodes,
      subtreeArr,
      childCntArr,
      insertPos,
    )
  }

  return {
    nodes,
    parentArr,
    prevSibArr,
    firstChildArr,
    nextSibArr,
    subtreeArr,
    tagArr,
    idArr,
    classArr,
    childIdxArr,
    childCntArr,
    bloomLoArr,
    bloomHiArr,
    overflowLists: classState.overflowLists,
  }
}

/**
 * Removes the dense subtree rooted at `d` from `snap`.
 */
export function spliceRemoveNode(snap: SoaSnapshot, d: number): boolean {
  if (d <= 0 || d >= snap.nodes.length) {
    return false
  }
  const end = snap.subtreeEnd[d]!
  const removed = end - d
  if (removed <= 0 || removed > snap.nodes.length * MAX_INCREMENTAL_RATIO) {
    return false
  }
  const parent = snap.parentIdx[d]!
  const prevSib = snap.prevSiblingIdx[d]!
  const nextSib = snap.nextSiblingIdx[d]!
  if (prevSib >= 0) {
    snap.nextSiblingIdx[prevSib] = nextSib
  } else if (parent >= 0) {
    snap.firstChildIdx[parent] = nextSib
  }
  if (nextSib >= 0) {
    snap.prevSiblingIdx[nextSib] = prevSib
  }

  snap.nodes.splice(d, removed)
  for (let i = 0, len = INSERT_INT32_PAIRS.length; i < len; i++) {
    const key = INSERT_INT32_PAIRS[i]![0]
    snap[key] = spliceTypedRemove(Int32Array, snap[key], d, end)
  }
  snap.ancestorBloomLo = spliceTypedRemove(
    Uint32Array,
    snap.ancestorBloomLo,
    d,
    end,
  )
  snap.ancestorBloomHi = spliceTypedRemove(
    Uint32Array,
    snap.ancestorBloomHi,
    d,
    end,
  )

  const delta = -removed
  for (let i = 0, len = SHIFT_FIELDS.length; i < len; i++) {
    shiftIndices(snap[SHIFT_FIELDS[i]!], end, delta, -1, -1)
  }
  shiftOverflowNodes(snap, end, delta, d, end)

  const adjParent = parent >= end ? parent + delta : parent
  if (adjParent >= 0) {
    updateParentChildrenMeta(snap, adjParent)
  }
  invalidateDerivedCaches(snap)
  return true
}

function findSiblingDense(
  snap: SoaSnapshot,
  el: Element,
  backward: boolean,
): number {
  let sib = backward ? el.previousElementSibling : el.nextElementSibling
  while (sib) {
    const idx = getNodeDense(snap, sib)
    if (idx !== undefined) {
      return idx
    }
    sib = backward ? sib.previousElementSibling : sib.nextElementSibling
  }
  return -1
}

function applyInsertedArrays(
  snap: SoaSnapshot,
  insertPos: number,
  sub: SubtreeCollectResult,
): void {
  const k = sub.nodes.length
  const subEnd = insertPos + k
  snap.nodes = spliceElementArray(snap.nodes, insertPos, sub.nodes)
  for (let i = 0, len = INSERT_INT32_PAIRS.length; i < len; i++) {
    const [field, subField] = INSERT_INT32_PAIRS[i]!
    snap[field] = spliceTypedInsert(
      Int32Array,
      snap[field],
      insertPos,
      sub[subField],
    )
  }
  snap.ancestorBloomLo = spliceTypedInsert(
    Uint32Array,
    snap.ancestorBloomLo,
    insertPos,
    sub.bloomLoArr,
  )
  snap.ancestorBloomHi = spliceTypedInsert(
    Uint32Array,
    snap.ancestorBloomHi,
    insertPos,
    sub.bloomHiArr,
  )
  for (let i = 0, len = SHIFT_FIELDS.length; i < len; i++) {
    shiftIndices(snap[SHIFT_FIELDS[i]!], insertPos, k, insertPos, subEnd)
  }
}

function fixPrevSiblingSubtreeEnds(
  snap: SoaSnapshot,
  prevSib: number,
  insertPos: number,
  subEnd: number,
): void {
  // Ancestors whose subtreeEnd equaled insertPos before shifting got +k above.
  // Only true ancestors of parentIdx (and parentIdx itself) should include the
  // newly inserted subtree; previous siblings ending at insertPos must NOT!
  let cur = prevSib
  while (cur >= 0 && snap.subtreeEnd[cur] === subEnd) {
    snap.subtreeEnd[cur] = insertPos
    const fc = snap.firstChildIdx[cur]!
    if (fc < 0) {
      break
    }
    let last = fc
    while (snap.nextSiblingIdx[last]! >= 0) {
      last = snap.nextSiblingIdx[last]!
    }
    cur = last
  }
}

/**
 * Inserts `el` and its subtree under `parentIdx` into `snap`, returning the
 * inserted node count or `-1` when `budget` is exceeded.
 */
export function spliceInsertElement(
  snap: SoaSnapshot,
  parentIdx: number,
  el: Element,
  budget: number,
): number {
  if (getNodeDense(snap, el) !== undefined) {
    return 0
  }
  const prevSib = findSiblingDense(snap, el, true)
  const nextSib = findSiblingDense(snap, el, false)
  let insertPos = snap.subtreeEnd[parentIdx]!
  if (prevSib >= 0) {
    insertPos = snap.subtreeEnd[prevSib]!
  } else if (nextSib >= 0) {
    insertPos = nextSib
  }

  const parentSelf = elementSelfBloom(snap.nodes[parentIdx]!)
  const pBloomLo = (snap.ancestorBloomLo[parentIdx]! | parentSelf[0]) >>> 0
  const pBloomHi = (snap.ancestorBloomHi[parentIdx]! | parentSelf[1]) >>> 0

  const sub = collectSubtreeElements(
    el,
    parentIdx,
    insertPos,
    pBloomLo,
    pBloomHi,
    snap,
    budget,
  )
  if (!sub) {
    return -1
  }
  const k = sub.nodes.length
  const adjPrev = prevSib >= insertPos ? prevSib + k : prevSib
  const adjNext = nextSib >= insertPos ? nextSib + k : nextSib

  sub.prevSibArr[0] = adjPrev
  sub.nextSibArr[0] = adjNext
  applyInsertedArrays(snap, insertPos, sub)

  if (prevSib >= 0) {
    fixPrevSiblingSubtreeEnds(snap, prevSib, insertPos, insertPos + k)
  }

  const adjParent = parentIdx >= insertPos ? parentIdx + k : parentIdx
  if (adjPrev >= 0) {
    snap.nextSiblingIdx[adjPrev] = insertPos
  } else {
    snap.firstChildIdx[adjParent] = insertPos
  }
  if (adjNext >= 0) {
    snap.prevSiblingIdx[adjNext] = insertPos
  }
  updateParentChildrenMeta(snap, adjParent)

  shiftOverflowNodes(snap, insertPos, k, -1, -1)
  mergeOverflowInserts(snap, sub.overflowLists)
  invalidateDerivedCaches(snap)
  return k
}

export { recomputeSubtreeBlooms }
