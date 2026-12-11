import {
  internClassTokens,
  internId,
  internName,
  lastInternClassHi,
  MAX_CLASS_BITS_TOTAL,
  readClassString,
} from './buckets.mts'
import type { ClassInternState } from './buckets.mts'
import { asciiLower } from './snapshot.mts'
import type { SoaSnapshot } from './types.mts'

const EMPTY_U32 = new Uint32Array(0)

function allocBackedInt32(src: number[], cap: number): Int32Array {
  const backing = new Int32Array(cap)
  backing.set(src, 0)
  return backing
}

/**
 * Performs a single preorder traversal of `doc.documentElement` to build a
 * freshly interned, geometrically backed `SoaSnapshot`.
 */
export function buildSoaSnapshot(
  doc: Document,
  MapCtor: MapConstructor,
  WeakMapCtor: WeakMapConstructor,
): SoaSnapshot | undefined {
  const root = doc.documentElement
  if (!root) {
    return undefined
  }
  const nodes: Element[] = []
  const parentArr: number[] = []
  const prevSibArr: number[] = []
  const firstChildArr: number[] = []
  const nextSibArr: number[] = []
  const subtreeArr: number[] = []
  const tagArr: number[] = []
  const idArr: number[] = []
  const classArr: number[] = []
  const classHiArr: number[] = []
  const childIdxArr: number[] = []
  const childCntArr: number[] = []
  const tagIds = new MapCtor<string, number>()
  const idIds = new MapCtor<string, number>()
  const classState: ClassInternState = {
    classIds: new MapCtor<string, number>(),
    overflowLists: null,
    MapCtor,
    hasOverflow: false,
  }
  const openStack: number[] = []
  const sibsAtDepth: number[][] = [[]]
  let depth = 0
  let cur: Element | null = root

  while (cur) {
    const d = nodes.length
    nodes[d] = cur
    const p = openStack.length > 0 ? openStack[openStack.length - 1]! : -1
    parentArr[d] = p
    firstChildArr[d] = -1
    nextSibArr[d] = -1
    childCntArr[d] = 0
    if (p >= 0) {
      childCntArr[p] = childCntArr[p]! + 1
    }
    tagArr[d] = internName(tagIds, asciiLower(cur.localName))
    idArr[d] = internId(idIds, cur)
    classArr[d] = internClassTokens(classState, readClassString(cur), d)
    classHiArr[d] = lastInternClassHi
    const sibs = sibsAtDepth[depth] || (sibsAtDepth[depth] = [])
    const prev = sibs.length > 0 ? sibs[sibs.length - 1]! : -1
    prevSibArr[d] = prev
    if (prev >= 0) {
      nextSibArr[prev] = d
    } else if (p >= 0) {
      firstChildArr[p] = d
    }
    sibs[sibs.length] = d
    childIdxArr[d] = sibs.length

    const firstChild: Element | null = cur.firstElementChild
    if (firstChild) {
      openStack[openStack.length] = d
      depth++
      cur = firstChild
      continue
    }

    subtreeArr[d] = nodes.length
    let next: Element | null = null
    while (openStack.length > 0) {
      const sibling: Element | null = cur.nextElementSibling
      if (sibling) {
        next = sibling
        break
      }
      sibsAtDepth[depth]!.length = 0
      const finished = openStack.pop()!
      depth--
      subtreeArr[finished] = nodes.length
      cur = nodes[finished]!
    }
    if (openStack.length === 0 && !next) {
      sibsAtDepth[0]!.length = 0
    }
    cur = next
  }

  const len = nodes.length
  const capacity = Math.max(64, len + Math.max(32, len >> 2))
  const classBuckets: Array<Int32Array | undefined> = []
  classBuckets.length = MAX_CLASS_BITS_TOTAL
  const classBitsets: Array<Uint32Array | undefined> = []
  classBitsets.length = MAX_CLASS_BITS_TOTAL
  let overflowClassNodes: Map<number, Int32Array> | null = null
  if (classState.overflowLists) {
    overflowClassNodes = new MapCtor<number, Int32Array>()
    classState.overflowLists.forEach((arr, id) => {
      overflowClassNodes!.set(id, new Int32Array(arr))
    })
  }
  const _parentIdx = allocBackedInt32(parentArr, capacity)
  const _prevSiblingIdx = allocBackedInt32(prevSibArr, capacity)
  const _firstChildIdx = allocBackedInt32(firstChildArr, capacity)
  const _nextSiblingIdx = allocBackedInt32(nextSibArr, capacity)
  const _subtreeEnd = allocBackedInt32(subtreeArr, capacity)
  const _tagId = allocBackedInt32(tagArr, capacity)
  const _idId = allocBackedInt32(idArr, capacity)
  const _classBits = allocBackedInt32(classArr, capacity)
  const _classBitsHi = allocBackedInt32(classHiArr, capacity)
  const _childIndex = allocBackedInt32(childIdxArr, capacity)
  const _childCount = allocBackedInt32(childCntArr, capacity)

  return {
    nodes,
    capacity,
    _parentIdx,
    _prevSiblingIdx,
    _firstChildIdx,
    _nextSiblingIdx,
    _subtreeEnd,
    _tagId,
    _idId,
    _classBits,
    _classBitsHi,
    _childIndex,
    _childCount,
    _bloomLo: EMPTY_U32,
    _bloomHi: EMPTY_U32,
    _selfBloomLo: EMPTY_U32,
    _selfBloomHi: EMPTY_U32,
    _tagBloomLo: EMPTY_U32,
    _tagBloomHi: EMPTY_U32,
    _tagBloomLen: 0,
    _idBloomLo: EMPTY_U32,
    _idBloomHi: EMPTY_U32,
    _idBloomLen: 0,
    _classBloomLo: EMPTY_U32,
    _classBloomHi: EMPTY_U32,
    _classBloomLen: 0,
    parentIdx: _parentIdx,
    prevSiblingIdx: _prevSiblingIdx,
    firstChildIdx: _firstChildIdx,
    nextSiblingIdx: _nextSiblingIdx,
    subtreeEnd: _subtreeEnd,
    tagId: _tagId,
    tagIds,
    idId: _idId,
    idIds,
    classBits: _classBits,
    classBitsHi: _classBitsHi,
    classIds: classState.classIds,
    classExact: true,
    overflowClassNodes,
    overflowMembership: null,
    attrIndex: null,
    formFlags: null,
    formEditableReady: false,
    childIndex: _childIndex,
    childCount: _childCount,
    nodeToDense: null,
    _spliceCount: 0,
    _splicePos: new Int32Array(8),
    _spliceDelta: new Int32Array(8),
    _spliceNew: null,
    tagBuckets: null,
    classBuckets,
    idBuckets: null,
    tagBitsets: null,
    classBitsets,
    MapCtor,
    WeakMapCtor,
    resolvedPlans: null,
    elemPlans: null,
    matchedDenseBytes: 0,
    lastPlanSel: null,
    lastPlanVal: null,
    prevPlanSel: null,
    prevPlanVal: null,
    lastElemPlanSel: null,
    lastElemPlanVal: null,
    prevElemPlanSel: null,
    prevElemPlanVal: null,
    lastIdsDupes: true,
    ancestorBloomLo: EMPTY_U32,
    ancestorBloomHi: EMPTY_U32,
    ancestorBloomReady: false,
    generation: 0,
    structureGen: 0,
    classGen: 0,
    idGen: 0,
    attrGens: new MapCtor<string, number>(),
    incrementalPatches: 0,
    isDenseOrdered: true,
    liveCount: len,
    slotAlive: null,
    enterKey: null,
    exitKey: null,
    freeSlots: [],
    outOfOrderSlots: [],
    hasOutOfOrder: false,
    _tagNames: null,
    _tagNamesLen: 0,
    _classNames: null,
    _classNamesLen: 0,
    _idNames: null,
    _idNamesLen: 0,
    _distillCache: null,
  }
}
