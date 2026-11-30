import type { EngineState } from '../state/types.mts'

export interface SoaSnapshot {
  nodes: Element[]
  parentIdx: Int32Array
  subtreeEnd: Int32Array
  tagId: Int32Array
  tagIds: Map<string, number>
  idId: Int32Array
  idIds: Map<string, number>
  classBits: Int32Array
  classIds: Map<string, number>
  classExact: boolean
  childIndex: Int32Array
  childCount: Int32Array
  nodeToDense: WeakMap<Element, number>
}

export type SoaState =
  | { kind: 'cold'; queries: number; observer: MutationObserver | null }
  | { kind: 'ready'; snapshot: SoaSnapshot; observer: MutationObserver }

interface ClassInternState {
  classIds: Map<string, number>
  classExact: boolean
}

const MAX_CLASS_BITS = 30
let documentStates: WeakMap<Document, SoaState> | null = null

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13
}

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

function readClassString(el: Element): string {
  const raw = el.className as string | SVGAnimatedString
  if (typeof raw === 'string') {
    return raw
  }
  if (raw && typeof raw.baseVal === 'string') {
    return raw.baseVal
  }
  return el.getAttribute('class') || ''
}

function internClassTokens(state: ClassInternState, raw: string): number {
  if (!raw || !state.classExact) {
    return 0
  }
  let bits = 0
  for (let i = 0, len = raw.length; i < len;) {
    while (i < len && isSpace(raw.charCodeAt(i))) {
      i++
    }
    if (i >= len) {
      break
    }
    let end = i + 1
    while (end < len && !isSpace(raw.charCodeAt(end))) {
      end++
    }
    const token = i === 0 && end === len ? raw : raw.slice(i, end)
    let bit = state.classIds.get(token)
    if (bit === undefined) {
      bit = state.classIds.size
      if (bit >= MAX_CLASS_BITS) {
        state.classExact = false
        return 0
      }
      state.classIds.set(token, bit)
    }
    bits |= 1 << bit
    i = end + 1
  }
  return bits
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
  created.observe(doc, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'id'],
  })
  return created
}

function patchAttr(
  snap: SoaSnapshot,
  target: Node,
  attrName: string | null,
): boolean {
  if (target.nodeType !== 1) {
    return true
  }
  const el = target as Element
  const d = snap.nodeToDense.get(el)
  if (d === undefined) {
    return false
  }
  if (attrName === 'class') {
    snap.classBits[d] = internClassTokens(snap, readClassString(el))
  } else if (attrName === 'id') {
    snap.idId[d] = internId(snap.idIds, el)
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
    classExact: true,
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
    tagArr[d] = internName(tagIds, asciiLower(cur.localName))
    idArr[d] = internId(idIds, cur)
    classArr[d] = internClassTokens(classState, readClassString(cur))
    const sibs = sibsAtDepth[depth] || (sibsAtDepth[depth] = [])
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

  return {
    nodes,
    parentIdx: new Int32Array(parentArr),
    subtreeEnd: new Int32Array(subtreeArr),
    tagId: new Int32Array(tagArr),
    tagIds,
    idId: new Int32Array(idArr),
    idIds,
    classBits: new Int32Array(classArr),
    classIds: classState.classIds,
    classExact: classState.classExact,
    childIndex: new Int32Array(childIdxArr),
    childCount: new Int32Array(childCntArr),
    nodeToDense,
  }
}

function getDocumentStates(engine: EngineState) {
  return (
    documentStates ||
    (documentStates = engine.createWeakMap<Document, SoaState>() || null)
  )
}

export function getSoaSnapshot(
  engine: EngineState,
  doc: Document,
): SoaSnapshot | undefined {
  const { MapCtor, WeakMapCtor } = engine.primordials
  const ObserverCtor =
    doc.defaultView?.MutationObserver ||
    (typeof MutationObserver === 'function' ? MutationObserver : undefined)
  const states =
    MapCtor &&
    WeakMapCtor &&
    typeof ObserverCtor === 'function' &&
    typeof Int32Array === 'function'
      ? getDocumentStates(engine)
      : null
  if (!states) {
    return undefined
  }
  let state = states.get(doc)
  if (!state) {
    state = { kind: 'cold', queries: 0, observer: null }
    states.set(doc, state)
  } else if (state.observer) {
    const records = state.observer.takeRecords()
    if (records.length > 0) {
      state = applyMutations(doc, state, records)
    }
  }
  if (state.kind === 'ready') {
    return state.snapshot
  }
  state.observer = ensureObserver(doc, ObserverCtor!, state.observer)
  if (++state.queries < 2) {
    return undefined
  }
  const snapshot = buildSoaSnapshot(doc, MapCtor!, WeakMapCtor!)
  if (!snapshot) {
    return undefined
  }
  states.set(doc, { kind: 'ready', snapshot, observer: state.observer })
  return snapshot
}
