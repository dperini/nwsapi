import type { EngineState } from '../../state/types.mts'
import type { AttrIndex } from './attr.mts'
import {
  internClassTokens,
  MAX_CLASS_BITS,
  readClassString,
} from './buckets.mts'
import type { ClassInternState } from './buckets.mts'

export {
  computeAncestorSpans,
  getClassBucket,
  getIdBucket,
  getOverflowMembership,
  getTagBucket,
  hasOverflowClass,
  resolveOverflowTables,
} from './buckets.mts'

export interface SoaSnapshot {
  nodes: Element[]
  parentIdx: Int32Array
  prevSiblingIdx: Int32Array
  firstChildIdx: Int32Array
  nextSiblingIdx: Int32Array
  subtreeEnd: Int32Array
  tagId: Int32Array
  tagIds: Map<string, number>
  idId: Int32Array
  idIds: Map<string, number>
  classBits: Int32Array
  classIds: Map<string, number>
  classExact: boolean
  overflowClassNodes: Map<number, Int32Array> | null
  overflowMembership: Map<number, Uint8Array> | null
  attrIndex: Map<string, AttrIndex> | null
  formFlags: Uint8Array | null
  childIndex: Int32Array
  childCount: Int32Array
  nodeToDense: WeakMap<Element, number>
  tagBuckets: Array<Int32Array | undefined> | null
  classBuckets: Array<Int32Array | undefined>
  idBuckets: Map<number, Int32Array> | null
  MapCtor: MapConstructor
  resolvedPlans: Map<string, unknown> | null
  lastPlanSel: string | null
  lastPlanVal: unknown
}

export type SoaState =
  | { kind: 'cold'; queries: number; observer: MutationObserver | null }
  | { kind: 'ready'; snapshot: SoaSnapshot; observer: MutationObserver }

let documentStates: WeakMap<Document, SoaState> | null = null
let lastDoc: Document | null = null
let lastState: SoaState | undefined = undefined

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

function internName(ids: Map<string, number>, name: string): number {
  let id = ids.get(name)
  if (id === undefined) {
    id = ids.size + 1
    ids.set(name, id)
  }
  return id
}

function internId(idIds: Map<string, number>, el: Element): number {
  const raw = typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
  return raw ? internName(idIds, raw) : 0
}

function ensureObserver(
  doc: Document,
  ObserverCtor: typeof MutationObserver,
  observer: MutationObserver | null,
): MutationObserver {
  if (observer) {
    return observer
  }
  const created = new ObserverCtor(records => {
    const current = documentStates?.get(doc)
    if (current) {
      applyMutations(doc, current, records)
    }
  })
  created.observe(doc, { childList: true, subtree: true, attributes: true })
  return created
}

function patchClassAttr(snap: SoaSnapshot, el: Element, d: number): boolean {
  if (snap.overflowClassNodes !== null) {
    return false
  }
  const state: ClassInternState = {
    classIds: snap.classIds,
    overflowLists: null,
    MapCtor: snap.MapCtor,
    hasOverflow: false,
  }
  const oldBits = snap.classBits[d]!
  const newBits = internClassTokens(state, readClassString(el), -1)
  if (state.hasOverflow) {
    return false
  }
  snap.classBits[d] = newBits
  let diff = oldBits ^ newBits
  for (let b = 0; diff !== 0 && b < MAX_CLASS_BITS; b++, diff >>>= 1) {
    if ((diff & 1) !== 0) {
      snap.classBuckets[b] = undefined
    }
  }
  return true
}

const FORM_ATTRS = /^(?:disabled|readonly|required|type|contenteditable)$/

function clearResolvedPlans(snap: SoaSnapshot): void {
  snap.resolvedPlans = null
  snap.lastPlanSel = null
  snap.lastPlanVal = null
}

function patchAttr(
  snap: SoaSnapshot,
  target: Node,
  attrName: string | null,
): boolean {
  if (target.nodeType !== 1) {
    return true
  }
  clearResolvedPlans(snap)
  if (!attrName) {
    snap.attrIndex = null
    snap.formFlags = null
    return false
  }
  const lower = asciiLower(attrName)
  snap.attrIndex?.delete(lower)
  if (FORM_ATTRS.test(lower)) {
    snap.formFlags = null
  }
  if (lower !== 'class' && lower !== 'id') {
    return true
  }
  const el = target as Element
  const d = snap.nodeToDense.get(el)
  if (d === undefined) {
    return false
  }
  if (lower === 'class') {
    return patchClassAttr(snap, el, d)
  }
  const newId = internId(snap.idIds, el)
  if (snap.idId[d] !== newId) {
    snap.idId[d] = newId
    snap.idBuckets = null
  }
  return true
}

function applyMutations(
  doc: Document,
  state: SoaState,
  records: MutationRecord[],
): SoaState {
  for (let i = 0, len = records.length; i < len; i++) {
    const rec = records[i]!
    const invalidate =
      rec.type === 'childList' ||
      (state.kind === 'ready' &&
        rec.type === 'attributes' &&
        !patchAttr(state.snapshot, rec.target, rec.attributeName))
    if (invalidate) {
      if (state.kind === 'cold') {
        state.queries = 0
        return state
      }
      const cold: SoaState = {
        kind: 'cold',
        queries: 0,
        observer: state.observer,
      }
      documentStates?.set(doc, cold)
      if (doc === lastDoc) {
        lastState = cold
      }
      return cold
    }
  }
  return state
}

function flushSiblings(
  sibsAtDepth: number[][],
  depth: number,
  childCntArr: number[],
): void {
  const sibs = sibsAtDepth[depth]!
  const count = sibs.length
  for (let i = 0; i < count; i++) {
    childCntArr[sibs[i]!] = count
  }
  sibs.length = 0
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
  const nodeToDense = new WeakMapCtor<Element, number>()
  const openStack: number[] = []
  const sibsAtDepth: number[][] = [[]]
  let depth = 0
  let cur: Element | null = root

  while (cur) {
    const d = nodes.length
    nodes[d] = cur
    nodeToDense.set(cur, d)
    parentArr[d] = openStack.length > 0 ? openStack[openStack.length - 1]! : -1
    firstChildArr[d] = -1
    nextSibArr[d] = -1
    tagArr[d] = internName(tagIds, asciiLower(cur.localName))
    idArr[d] = internId(idIds, cur)
    classArr[d] = internClassTokens(classState, readClassString(cur), d)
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

  const classBuckets: Array<Int32Array | undefined> = []
  classBuckets.length = MAX_CLASS_BITS
  let overflowClassNodes: Map<number, Int32Array> | null = null
  if (classState.overflowLists) {
    overflowClassNodes = new MapCtor<number, Int32Array>()
    classState.overflowLists.forEach((arr, id) => {
      overflowClassNodes!.set(id, new Int32Array(arr))
    })
  }
  return {
    nodes,
    parentIdx: new Int32Array(parentArr),
    prevSiblingIdx: new Int32Array(prevSibArr),
    firstChildIdx: new Int32Array(firstChildArr),
    nextSiblingIdx: new Int32Array(nextSibArr),
    subtreeEnd: new Int32Array(subtreeArr),
    tagId: new Int32Array(tagArr),
    tagIds,
    idId: new Int32Array(idArr),
    idIds,
    classBits: new Int32Array(classArr),
    classIds: classState.classIds,
    classExact: true,
    overflowClassNodes,
    overflowMembership: null,
    attrIndex: null,
    formFlags: null,
    childIndex: new Int32Array(childIdxArr),
    childCount: new Int32Array(childCntArr),
    nodeToDense,
    tagBuckets: null,
    classBuckets,
    idBuckets: null,
    MapCtor,
    resolvedPlans: null,
    lastPlanSel: null,
    lastPlanVal: null,
  }
}

function advanceColdState(
  engine: EngineState,
  doc: Document,
  existing: SoaState | undefined,
  ObserverCtor: typeof MutationObserver,
): SoaSnapshot | undefined {
  const states =
    documentStates ||
    (documentStates = engine.createWeakMap<Document, SoaState>() || null)
  if (!states) {
    return undefined
  }
  let state = existing
  if (!state) {
    state = { kind: 'cold', queries: 0, observer: null }
    states.set(doc, state)
  } else if (state.observer) {
    const records = state.observer.takeRecords()
    if (records.length > 0) {
      state = applyMutations(doc, state, records)
    }
  }
  lastDoc = doc
  lastState = state
  if (state.kind === 'ready') {
    return state.snapshot
  }
  state.observer = ensureObserver(doc, ObserverCtor, state.observer)
  if (++state.queries < 2) {
    return undefined
  }
  const { MapCtor, WeakMapCtor } = engine.primordials
  const snapshot = buildSoaSnapshot(doc, MapCtor!, WeakMapCtor!)
  if (snapshot) {
    lastState = { kind: 'ready', snapshot, observer: state.observer }
    states.set(doc, lastState)
  }
  return snapshot
}

function getColdSoaSnapshot(
  engine: EngineState,
  doc: Document,
  existing: SoaState | undefined,
): SoaSnapshot | undefined {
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
  return advanceColdState(engine, doc, existing, ObserverCtor)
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
  let state: SoaState | undefined
  if (documentStates !== null && MapCtor && WeakMapCtor) {
    state =
      doc === lastDoc && lastState !== undefined
        ? lastState
        : documentStates.get(doc)
    if (state !== undefined && state.kind === 'ready') {
      const records = state.observer.takeRecords()
      if (records.length > 0) {
        state = applyMutations(doc, state, records)
      }
      if (state.kind === 'ready') {
        lastDoc = doc
        lastState = state
        return state.snapshot
      }
    }
  }
  return getColdSoaSnapshot(engine, doc, state)
}
