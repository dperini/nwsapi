import type { EngineState } from '../../state/types.mts'
import {
  flushSiblings,
  internClassTokens,
  internId,
  internName,
  lastInternClassHi,
  MAX_CLASS_BITS_TOTAL,
  readClassString,
} from './buckets.mts'
import type { ClassInternState } from './buckets.mts'
import { patchAttr, patchChildListRecord } from './incremental.mts'
import type { SoaSnapshot, SoaStateCell } from './types.mts'

export {
  computeAncestorSpans,
  getClassBucket,
  getIdBucket,
  getOverflowMembership,
  getTagBucket,
  hasOverflowClass,
  resolveOverflowTables,
} from './buckets.mts'
export type {
  SoaSnapshot,
  SoaState,
  SoaStateCell,
  SoaWatcherEntry,
} from './types.mts'

const EMPTY_U32 = new Uint32Array(0)

let documentStates: WeakMap<Document, SoaStateCell> | null = null

/**
 * Lowercases ASCII uppercase letters in `name` without allocating when clean.
 */
export function asciiLower(name: string): string {
  for (let i = 0, len = name.length; i < len; i++) {
    const c = name.charCodeAt(i)
    if (c >= 65 && c <= 90) {
      return name.toLowerCase()
    }
  }
  return name
}

function createObserver(
  doc: Document,
  ObserverCtor: typeof MutationObserver,
): MutationObserver {
  const observer = new ObserverCtor(records => {
    const cell = documentStates?.get(doc)
    if (cell) {
      applyMutations(cell, records)
    }
  })
  observer.observe(doc, { childList: true, subtree: true, attributes: true })
  return observer
}

/**
 * Returns the dense index for `el` in `snap`, lazily building
 * `snap.nodeToDense`.
 */
export function getNodeDense(
  snap: SoaSnapshot,
  el: Element,
): number | undefined {
  let map = snap.nodeToDense
  if (map === null) {
    map = new snap.WeakMapCtor<Element, number>()
    const { nodes } = snap
    for (let d = 0, len = nodes.length; d < len; d++) {
      map.set(nodes[d]!, d)
    }
    snap.nodeToDense = map
  }
  return map.get(el)
}

function notifyWatchers(cell: SoaStateCell, records: MutationRecord[]): void {
  const watchers = cell.watchers
  if (!watchers || watchers.size === 0 || records.length === 0) {
    return
  }
  if (watchers.size === 1) {
    const first = watchers.values().next().value
    if (first) {
      first.onMutations(records)
    }
    return
  }
  const list = Array.from(watchers)
  for (let i = 0, len = list.length; i < len; i++) {
    list[i]!.onMutations(records)
  }
}

export function applyMutations(
  cell: SoaStateCell,
  records: MutationRecord[],
): void {
  for (let i = 0, len = records.length; i < len; i++) {
    const state = cell.current
    const rec = records[i]!
    let invalidate = false
    if (state.kind === 'ready') {
      if (rec.type === 'childList') {
        invalidate = !patchChildListRecord(state.snapshot, rec)
      } else if (rec.type === 'attributes') {
        invalidate = !patchAttr(state.snapshot, rec.target, rec.attributeName)
      }
    } else if (rec.type === 'childList') {
      invalidate = true
    }
    if (invalidate) {
      if (state.kind === 'warming') {
        state.queries = 0
      } else {
        cell.current = {
          kind: 'warming',
          queries: 0,
          observer: state.observer,
        }
      }
      break
    }
  }
  notifyWatchers(cell, records)
}

function allocBackedInt32(src: number[], cap: number): Int32Array {
  const backing = new Int32Array(cap)
  backing.set(src, 0)
  return backing
}

function buildSoaSnapshot(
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
    parentArr[d] = openStack.length > 0 ? openStack[openStack.length - 1]! : -1
    firstChildArr[d] = -1
    nextSibArr[d] = -1
    tagArr[d] = internName(tagIds, asciiLower(cur.localName))
    idArr[d] = internId(idIds, cur)
    classArr[d] = internClassTokens(classState, readClassString(cur), d)
    classHiArr[d] = lastInternClassHi
    const sibs = sibsAtDepth[depth] || (sibsAtDepth[depth] = [])
    const prev = sibs.length > 0 ? sibs[sibs.length - 1]! : -1
    prevSibArr[d] = prev
    if (prev >= 0) {
      nextSibArr[prev] = d
    } else if (parentArr[d]! >= 0) {
      firstChildArr[parentArr[d]!] = d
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
      flushSiblings(sibsAtDepth, depth, childCntArr)
      const finished = openStack.pop()!
      depth--
      subtreeArr[finished] = nodes.length
      cur = nodes[finished]!
    }
    if (openStack.length === 0 && !next) {
      flushSiblings(sibsAtDepth, 0, childCntArr)
    }
    cur = next
  }

  const len = nodes.length
  const capacity = Math.max(64, len + Math.max(32, len >> 2))
  const classBuckets: Array<Int32Array | undefined> = []
  classBuckets.length = MAX_CLASS_BITS_TOTAL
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
    parentIdx: _parentIdx.subarray(0, len),
    prevSiblingIdx: _prevSiblingIdx.subarray(0, len),
    firstChildIdx: _firstChildIdx.subarray(0, len),
    nextSiblingIdx: _nextSiblingIdx.subarray(0, len),
    subtreeEnd: _subtreeEnd.subarray(0, len),
    tagId: _tagId.subarray(0, len),
    tagIds,
    idId: _idId.subarray(0, len),
    idIds,
    classBits: _classBits.subarray(0, len),
    classBitsHi: _classBitsHi.subarray(0, len),
    classIds: classState.classIds,
    classExact: true,
    overflowClassNodes,
    overflowMembership: null,
    attrIndex: null,
    formFlags: null,
    formEditableReady: false,
    childIndex: _childIndex.subarray(0, len),
    childCount: _childCount.subarray(0, len),
    nodeToDense: null,
    tagBuckets: null,
    classBuckets,
    idBuckets: null,
    MapCtor,
    WeakMapCtor,
    resolvedPlans: null,
    elemPlans: null,
    matchedDenseBytes: 0,
    lastPlanSel: null,
    lastPlanVal: null,
    lastElemPlanSel: null,
    lastElemPlanVal: null,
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
  }
}

/**
 * Ensures `doc` has an observed `SoaStateCell` attached for incremental
 * updates and live selector watchers.
 */
export function ensureSoaCell(
  engine: EngineState,
  doc: Document,
): SoaStateCell | undefined {
  const { MapCtor, WeakMapCtor } = engine.primordials
  const ObserverCtor =
    doc.defaultView?.MutationObserver ||
    (typeof MutationObserver === 'function' ? MutationObserver : undefined)
  if (
    !MapCtor ||
    !WeakMapCtor ||
    typeof ObserverCtor !== 'function' ||
    typeof Int32Array !== 'function' ||
    typeof Uint8Array !== 'function'
  ) {
    return undefined
  }
  const states =
    documentStates ||
    (documentStates = engine.createWeakMap<Document, SoaStateCell>() || null)
  if (!states) {
    return undefined
  }
  let cell = states.get(doc)
  if (!cell) {
    const created: SoaStateCell = {
      current: {
        kind: 'warming',
        queries: 0,
        observer: createObserver(doc, ObserverCtor),
      },
      frozenBatchDepth: 0,
    }
    created.onExternalFlush = records => {
      applyMutations(created, records)
    }
    states.set(doc, created)
    cell = created
  }
  return cell
}

/**
 * Immediately returns (or builds) a ready `SoaSnapshot` for `doc`, bypassing
 * the 2-query warming gate for inspection, `SelectorSet`, `batch`, and
 * `minimalSelector`.
 */
export function getOrBuildSoaSnapshot(
  engine: EngineState,
  doc: Document,
): SoaSnapshot | undefined {
  const cell = ensureSoaCell(engine, doc)
  if (!cell) {
    return undefined
  }
  if (cell.frozenBatchDepth === 0) {
    const records = cell.current.observer.takeRecords()
    if (records.length > 0) {
      applyMutations(cell, records)
    }
  }
  if (cell.current.kind === 'ready') {
    engine.soaLastDoc = doc
    engine.soaLastState = cell
    return cell.current.snapshot
  }
  const { MapCtor, WeakMapCtor } = engine.primordials
  const snapshot = buildSoaSnapshot(doc, MapCtor!, WeakMapCtor!)
  if (snapshot) {
    cell.current = { kind: 'ready', snapshot, observer: cell.current.observer }
    engine.soaLastDoc = doc
    engine.soaLastState = cell
  }
  return snapshot
}

function getWarmingSoaSnapshot(
  engine: EngineState,
  doc: Document,
): SoaSnapshot | undefined {
  const cell = ensureSoaCell(engine, doc)
  if (!cell) {
    return undefined
  }
  if (cell.frozenBatchDepth === 0) {
    const records = cell.current.observer.takeRecords()
    if (records.length > 0) {
      applyMutations(cell, records)
    }
  }
  engine.soaLastDoc = doc
  engine.soaLastState = cell
  const state = cell.current
  if (state.kind === 'ready') {
    return state.snapshot
  }
  if (++state.queries < 2) {
    return undefined
  }
  const { MapCtor, WeakMapCtor } = engine.primordials
  const snapshot = buildSoaSnapshot(doc, MapCtor!, WeakMapCtor!)
  if (snapshot) {
    cell.current = { kind: 'ready', snapshot, observer: state.observer }
  }
  return snapshot
}

/**
 * Disconnects the SoA `MutationObserver` for `doc` and clears cached SoA state.
 */
export function resetSoaState(engine: EngineState, doc: Document): void {
  const cell = documentStates?.get(doc)
  if (cell) {
    cell.current.observer.disconnect()
    cell.current = {
      kind: 'warming',
      queries: 0,
      observer: cell.current.observer,
    }
    cell.frozenBatchDepth = 0
    documentStates?.delete(doc)
  }
  engine.soaLastDoc = null
  engine.soaLastState = undefined
}

/**
 * Returns a ready SoA DOM snapshot for `doc` after the 2nd-query gate, or
 * `undefined` when SoA cannot be used.
 */
export function getSoaSnapshot(
  engine: EngineState,
  doc: Document,
): SoaSnapshot | undefined {
  const { MapCtor, WeakMapCtor } = engine.primordials
  if (documentStates !== null && MapCtor && WeakMapCtor) {
    const cell =
      doc === engine.soaLastDoc
        ? (engine.soaLastState as SoaStateCell | undefined)
        : documentStates.get(doc)
    if (cell !== undefined && cell.current.kind === 'ready') {
      if (cell.frozenBatchDepth === 0) {
        const records = cell.current.observer.takeRecords()
        if (records.length > 0) {
          applyMutations(cell, records)
        }
      }
      if (cell.current.kind === 'ready') {
        engine.soaLastDoc = doc
        engine.soaLastState = cell
        return cell.current.snapshot
      }
    }
  }
  return getWarmingSoaSnapshot(engine, doc)
}
