import {
  internClassTokens,
  internId,
  internName,
  lastInternClassHi,
  MAX_CLASS_BITS_TOTAL,
  OVERFLOW_CLASS_FLAG,
  readClassString,
} from './buckets.mts'
import type { ClassInternState } from './buckets.mts'
import { asciiLower } from './snapshot.mts'
import { allocSnapIdShift, NODE_SLOT_MASK, NODE_SLOT_SYM } from './root.mts'
import type { SoaRoot, SoaSnapshot } from './types.mts'

const EMPTY_U32 = new Uint32Array(0)
const COL_COUNT = 11
const INITIAL_BUILD_CAP = 512

let buildOpenStack = new Int32Array(64)
let buildPrevSibStack = new Int32Array(64)
let buildChildCntStack = new Int32Array(64)

function ensureDepthStacks(depth: number): void {
  if (depth < buildOpenStack.length) {
    return
  }
  const nextLen = Math.max(depth + 16, buildOpenStack.length * 2)
  const nextOpen = new Int32Array(nextLen)
  nextOpen.set(buildOpenStack)
  buildOpenStack = nextOpen
  const nextPrev = new Int32Array(nextLen)
  nextPrev.set(buildPrevSibStack)
  buildPrevSibStack = nextPrev
  const nextCnt = new Int32Array(nextLen)
  nextCnt.set(buildChildCntStack)
  buildChildCntStack = nextCnt
}

interface BuildCols {
  cap: number
  parent: Int32Array
  prevSib: Int32Array
  firstChild: Int32Array
  nextSib: Int32Array
  subtreeEnd: Int32Array
  tagId: Int32Array
  idId: Int32Array
  classBits: Int32Array
  classBitsHi: Int32Array
  childIndex: Int32Array
  childCount: Int32Array
}

function allocBuildCols(cap: number): BuildCols {
  const stride = cap * 4
  const buf = new ArrayBuffer(stride * COL_COUNT)
  return {
    cap,
    parent: new Int32Array(buf, 0, cap),
    prevSib: new Int32Array(buf, stride, cap),
    firstChild: new Int32Array(buf, stride * 2, cap),
    nextSib: new Int32Array(buf, stride * 3, cap),
    subtreeEnd: new Int32Array(buf, stride * 4, cap),
    tagId: new Int32Array(buf, stride * 5, cap),
    idId: new Int32Array(buf, stride * 6, cap),
    classBits: new Int32Array(buf, stride * 7, cap),
    classBitsHi: new Int32Array(buf, stride * 8, cap),
    childIndex: new Int32Array(buf, stride * 9, cap),
    childCount: new Int32Array(buf, stride * 10, cap),
  }
}

function growBuildCols(
  cols: BuildCols,
  len: number,
  nextCap: number,
): BuildCols {
  const next = allocBuildCols(nextCap)
  next.parent.set(cols.parent.subarray(0, len))
  next.prevSib.set(cols.prevSib.subarray(0, len))
  next.firstChild.set(cols.firstChild.subarray(0, len))
  next.nextSib.set(cols.nextSib.subarray(0, len))
  next.subtreeEnd.set(cols.subtreeEnd.subarray(0, len))
  next.tagId.set(cols.tagId.subarray(0, len))
  next.idId.set(cols.idId.subarray(0, len))
  next.classBits.set(cols.classBits.subarray(0, len))
  next.classBitsHi.set(cols.classBitsHi.subarray(0, len))
  next.childIndex.set(cols.childIndex.subarray(0, len))
  next.childCount.set(cols.childCount.subarray(0, len))
  return next
}

function internTagMissOnly(
  ids: Map<string, number>,
  raw: string,
  aliasRef: { map: Map<string, number> | null },
  MapCtor: MapConstructor,
): number {
  const hit = ids.get(raw)
  if (hit !== undefined) {
    return hit
  }
  const aliasMap = aliasRef.map
  if (aliasMap !== null) {
    const aliasHit = aliasMap.get(raw)
    if (aliasHit !== undefined) {
      return aliasHit
    }
  }
  const lower = asciiLower(raw)
  const id = internName(ids, lower)
  if (lower !== raw) {
    const m = aliasMap ?? (aliasRef.map = new MapCtor<string, number>())
    m.set(raw, id)
  }
  return id
}

function firstElementOfRoot(root: SoaRoot, isShadow: boolean): Element | null {
  return isShadow
    ? (root as ShadowRoot).firstElementChild
    : (root as Document).documentElement
}

function buildOverflowClassNodes(
  MapCtor: MapConstructor,
  overflowLists: Map<number, number[]> | null,
): Map<number, Int32Array> | null {
  if (!overflowLists) {
    return null
  }
  const map = new MapCtor<number, Int32Array>()
  overflowLists.forEach((arr, id) => {
    map.set(id, new Int32Array(arr))
  })
  return map
}

function internCachedClass(
  classState: ClassInternState,
  rawClassLo: Map<string, number>,
  rawClassHiRef: { map: Map<string, number> | null },
  cols: BuildCols,
  d: number,
  rawClass: string,
): void {
  if (!rawClass) {
    cols.classBits[d] = 0
    cols.classBitsHi[d] = 0
    return
  }
  const cachedLo = rawClassLo.get(rawClass)
  if (cachedLo !== undefined) {
    cols.classBits[d] = cachedLo
    cols.classBitsHi[d] =
      rawClassHiRef.map !== null ? (rawClassHiRef.map.get(rawClass) ?? 0) : 0
    return
  }
  const lo = internClassTokens(classState, rawClass, d)
  const hi = lastInternClassHi
  cols.classBits[d] = lo
  cols.classBitsHi[d] = hi
  if ((hi & OVERFLOW_CLASS_FLAG) === 0) {
    rawClassLo.set(rawClass, lo)
    if (hi !== 0) {
      let hiMap = rawClassHiRef.map
      if (hiMap === null) {
        hiMap = new classState.MapCtor<string, number>()
        rawClassHiRef.map = hiMap
      }
      hiMap.set(rawClass, hi)
    }
  }
}

/**
 * Performs a single preorder traversal of `root` (`Document.documentElement` or
 * all top-level element children of a `ShadowRoot`) to build a freshly
 * interned, single-`ArrayBuffer`-backed `SoaSnapshot`.
 */
function tryStampBuildNode(
  cur: Element,
  d: number,
  snapIdShift: number,
): boolean {
  if (d > NODE_SLOT_MASK) {
    return true
  }
  try {
    ;(cur as unknown as Record<symbol, number>)[NODE_SLOT_SYM!] =
      snapIdShift | d
    return true
  } catch {
    return false
  }
}

function canUseNodeSlot(allowNodeSlot?: boolean): boolean {
  return Boolean(allowNodeSlot) && NODE_SLOT_SYM !== null
}

function linkBuildSiblings(
  cols: BuildCols,
  d: number,
  p: number,
  depth: number,
): void {
  const prev = buildPrevSibStack[depth]!
  cols.prevSib[d] = prev
  if (prev >= 0) {
    cols.nextSib[prev] = d
  } else if (p >= 0) {
    cols.firstChild[p] = d
  }
  buildPrevSibStack[depth] = d
  const sibNum = buildChildCntStack[depth]! + 1
  buildChildCntStack[depth] = sibNum
  cols.childIndex[d] = sibNum
}

export function buildSoaSnapshot(
  root: SoaRoot,
  MapCtor: MapConstructor,
  WeakMapCtor: WeakMapConstructor,
  allowNodeSlot?: boolean,
): SoaSnapshot | undefined {
  const isShadow = root.nodeType === 11
  const firstRoot = firstElementOfRoot(root, isShadow)
  if (!firstRoot) {
    return undefined
  }
  const snapIdShift = allocSnapIdShift()
  let useNodeSlot = canUseNodeSlot(allowNodeSlot)
  const nodes: Element[] = []
  let cols = allocBuildCols(isShadow ? 32 : INITIAL_BUILD_CAP)
  const rootNs = firstRoot.namespaceURI
  let hasForeignNs = false
  const tagIds = new MapCtor<string, number>()
  const tagAliasRef: { map: Map<string, number> | null } = { map: null }
  const idIds = new MapCtor<string, number>()
  const classState: ClassInternState = {
    classIds: new MapCtor<string, number>(),
    overflowLists: null,
    MapCtor,
    hasOverflow: false,
  }
  const rawClassLo = new MapCtor<string, number>()
  const rawClassHiRef: { map: Map<string, number> | null } = { map: null }
  buildPrevSibStack[0] = -1
  buildChildCntStack[0] = 0
  let openTop = 0
  let depth = 0
  let cur: Element | null = firstRoot

  while (cur) {
    const d = nodes.length
    if (d >= cols.cap) {
      cols = growBuildCols(cols, d, cols.cap * 2)
    }
    nodes[d] = cur
    if (useNodeSlot) {
      useNodeSlot = tryStampBuildNode(cur, d, snapIdShift)
    }
    const p = openTop > 0 ? buildOpenStack[openTop - 1]! : -1
    cols.parent[d] = p
    cols.firstChild[d] = -1
    cols.nextSib[d] = -1
    cols.childCount[d] = 0
    if (p >= 0) {
      cols.childCount[p] = cols.childCount[p]! + 1
    }
    cols.tagId[d] = internTagMissOnly(
      tagIds,
      cur.localName,
      tagAliasRef,
      MapCtor,
    )
    hasForeignNs = hasForeignNs || cur.namespaceURI !== rootNs
    cols.idId[d] = internId(idIds, cur)
    internCachedClass(
      classState,
      rawClassLo,
      rawClassHiRef,
      cols,
      d,
      readClassString(cur),
    )
    linkBuildSiblings(cols, d, p, depth)

    const firstChild: Element | null = cur.firstElementChild
    if (firstChild) {
      depth++
      ensureDepthStacks(depth)
      buildOpenStack[openTop++] = d
      buildPrevSibStack[depth] = -1
      buildChildCntStack[depth] = 0
      cur = firstChild
      continue
    }

    cols.subtreeEnd[d] = nodes.length
    let next: Element | null = null
    while (openTop > 0) {
      const sibling: Element | null = cur.nextElementSibling
      if (sibling) {
        next = sibling
        break
      }
      const finished = buildOpenStack[--openTop]!
      depth--
      cols.subtreeEnd[finished] = nodes.length
      cur = nodes[finished]!
    }
    if (next === null && isShadow) {
      next = cur.nextElementSibling
    }
    cur = next
  }

  const rootChildCount = buildChildCntStack[0]!

  const len = nodes.length
  const capacity = cols.cap
  const classBuckets: Array<Int32Array | undefined> = []
  const classBitsets: Array<Uint32Array | undefined> = []
  for (let i = 0; i < MAX_CLASS_BITS_TOTAL; i++) {
    classBuckets[i] = undefined
    classBitsets[i] = undefined
  }
  const overflowClassNodes = buildOverflowClassNodes(
    MapCtor,
    classState.overflowLists,
  )
  const _parentIdx = cols.parent
  const _prevSiblingIdx = cols.prevSib
  const _firstChildIdx = cols.firstChild
  const _nextSiblingIdx = cols.nextSib
  const _subtreeEnd = cols.subtreeEnd
  const _tagId = cols.tagId
  const _idId = cols.idId
  const _classBits = cols.classBits
  const _classBitsHi = cols.classBitsHi
  const _childIndex = cols.childIndex
  const _childCount = cols.childCount

  return {
    root,
    snapIdShift,
    useNodeSlot,
    nodes,
    capacity,
    isShadowRoot: isShadow,
    firstRootChild: 0,
    rootChildCount,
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
    rootNs,
    hasForeignNs,
    typeIndex: null,
    typeCount: null,
    typeGen: -1,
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
    _planIndex: null,
    bitsetPlanCount: 0,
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
    classGens: null,
    classOverflowGen: 0,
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
