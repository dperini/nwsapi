import {
  internClassTokens,
  internId,
  internName,
  lastInternClassHi,
  readClassString,
} from './buckets.mts'
import type { ClassInternState } from './buckets.mts'
import { asciiLower } from './snapshot.mts'
import type { SoaRoot } from './types.mts'
import { getDomHookVersion } from './hook-ring.mts'
import { isDomHooksActive } from './dom-hooks.mts'

export interface ComposedSoaSnapshot {
  doc: Document
  nodes: Element[]
  parentIdx: Int32Array
  composedParentIdx: Int32Array
  shadowHostIdx: Int32Array
  shadowSubtreeEnd: Int32Array
  treeId: Int32Array
  treeRoots: SoaRoot[]
  treeHostIdx: Int32Array
  treeStart: Int32Array
  treeEnd: Int32Array
  tagId: Int32Array
  idId: Int32Array
  classBits: Int32Array
  classBitsHi: Int32Array
  tagIds: Map<string, number>
  idIds: Map<string, number>
  classIds: Map<string, number>
  nodeToIdx: WeakMap<Element, number>
  rootToTreeId: WeakMap<SoaRoot, number>
  hasShadowRoots: boolean
  generation: number
}

interface ComposedDocCell {
  doc: Document
  snapshot: ComposedSoaSnapshot | null
  observer: MutationObserver | null
  observedRoots: WeakSet<Node>
  observerCount: number
  dirty: boolean
  generation: number
  lastHookVer: number
  attachShadowInstalled: boolean
}

const OBSERVER_OPTS: MutationObserverInit = {
  childList: true,
  attributes: true,
  subtree: true,
}

let composedCells: WeakMap<Document, ComposedDocCell> | null | undefined =
  undefined

let patchedRealms: WeakSet<object> | null | undefined = undefined

function getComposedCells(): WeakMap<Document, ComposedDocCell> | null {
  if (composedCells === undefined) {
    try {
      composedCells =
        typeof WeakMap === 'function'
          ? new WeakMap<Document, ComposedDocCell>()
          : null
    } catch {
      composedCells = null
    }
  }
  return composedCells
}

function getPatchedRealms(): WeakSet<object> | null {
  if (patchedRealms === undefined) {
    try {
      patchedRealms = typeof WeakSet === 'function' ? new WeakSet() : null
    } catch {
      patchedRealms = null
    }
  }
  return patchedRealms
}

function getOpenShadowRoot(el: Element): ShadowRoot | null {
  const sr = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot
  if (!sr || sr.nodeType !== 11) {
    return null
  }
  return sr
}

function getAssignedSlot(el: Element): Element | null {
  const slot = (el as Element & { assignedSlot?: Element | null }).assignedSlot
  return slot && slot.nodeType === 1 ? slot : null
}

function observeRootOnce(cell: ComposedDocCell, root: Node): void {
  if (!cell.observer || cell.observedRoots.has(root)) {
    return
  }
  try {
    cell.observer.observe(root, OBSERVER_OPTS)
    cell.observedRoots.add(root)
  } catch {
    // Ignore detached or non-observable roots.
  }
}

function ensureStandaloneAttachShadowHook(doc: Document): void {
  const win = doc.defaultView as
    | (Window & { Element?: { prototype?: object } })
    | null
    | undefined
  const realm: object | null =
    win && typeof win === 'object'
      ? win
      : typeof globalThis === 'object'
        ? globalThis
        : null
  const realms = getPatchedRealms()
  if (!realm || !realms || realms.has(realm)) {
    return
  }
  const elemProto = (
    realm as { Element?: { prototype?: Record<string, unknown> } }
  ).Element?.prototype
  if (!elemProto) {
    return
  }
  const desc = Object.getOwnPropertyDescriptor(elemProto, 'attachShadow')
  if (!desc || !desc.configurable || typeof desc.value !== 'function') {
    return
  }
  const orig = desc.value as (init: ShadowRootInit) => ShadowRoot
  Object.defineProperty(elemProto, 'attachShadow', {
    configurable: true,
    enumerable: Boolean(desc.enumerable),
    writable: Boolean(desc.writable),
    value: function attachShadowHook(this: Element, init: ShadowRootInit) {
      const sr = orig.call(this, init)
      notifyShadowRootAttached(this, sr)
      return sr
    },
  })
  realms.add(realm)
}

function getOrCreateCell(doc: Document): ComposedDocCell {
  const cells = getComposedCells()
  let cell = cells ? cells.get(doc) : undefined
  if (cell) {
    return cell
  }
  const win = doc.defaultView as
    | (Window & { MutationObserver?: typeof MutationObserver })
    | null
    | undefined
  const MOCtor =
    (win && typeof win.MutationObserver === 'function'
      ? win.MutationObserver
      : typeof MutationObserver === 'function'
        ? MutationObserver
        : null) || null
  cell = {
    doc,
    snapshot: null,
    observer: null,
    observedRoots: new WeakSet<Node>(),
    observerCount: 0,
    dirty: true,
    generation: 0,
    lastHookVer: -1,
    attachShadowInstalled: false,
  }
  if (MOCtor) {
    const targetCell = cell
    targetCell.observer = new MOCtor(() => {
      targetCell.dirty = true
      targetCell.generation++
    })
    targetCell.observerCount = 1
    observeRootOnce(targetCell, doc)
  }
  ensureStandaloneAttachShadowHook(doc)
  cell.attachShadowInstalled = true
  if (cells) {
    cells.set(doc, cell)
  }
  return cell
}

/**
 * Called by `Element.prototype.attachShadow` hooks to register newly created
 * shadow roots on the document's single shared `MutationObserver` and mark any
 * cached `ComposedSoaSnapshot` dirty.
 */
export function notifyShadowRootAttached(
  host: Element | null,
  shadowRoot: ShadowRoot | null,
): void {
  const cells = getComposedCells()
  if (!host || !cells) {
    return
  }
  const doc = host.ownerDocument
  if (!doc) {
    return
  }
  const cell = cells.get(doc)
  if (!cell) {
    return
  }
  cell.dirty = true
  cell.generation++
  if (shadowRoot && shadowRoot.nodeType === 11) {
    observeRootOnce(cell, shadowRoot)
  }
}

export function invalidateComposedSnapshot(doc: Document): void {
  const cells = getComposedCells()
  const cell = cells ? cells.get(doc) : undefined
  if (cell) {
    cell.dirty = true
    cell.generation++
  }
}

export function getComposedObserverCount(doc: Document): number {
  const cells = getComposedCells()
  const cell = cells ? cells.get(doc) : undefined
  return cell ? cell.observerCount : 0
}

export function disposeComposedSnapshot(doc: Document): void {
  const cells = getComposedCells()
  const cell = cells ? cells.get(doc) : undefined
  if (!cell) {
    return
  }
  if (cell.observer) {
    cell.observer.disconnect()
    cell.observer = null
    cell.observerCount = 0
  }
  cell.snapshot = null
  cell.dirty = true
  cells?.delete(doc)
}

interface BuildBuffers {
  nodes: Element[]
  parentIdx: number[]
  composedParentIdx: number[]
  shadowHostIdx: number[]
  shadowSubtreeEnd: number[]
  treeId: number[]
  tagId: number[]
  idId: number[]
  classBits: number[]
  classBitsHi: number[]
  treeRoots: SoaRoot[]
  treeHostIdx: number[]
  treeStart: number[]
  treeEnd: number[]
  tagIds: Map<string, number>
  idIds: Map<string, number>
  classState: ClassInternState
  nodeToIdx: WeakMap<Element, number>
  rootToTreeId: WeakMap<SoaRoot, number>
  hasShadowRoots: boolean
  cell: ComposedDocCell | null
}

function internTagFast(ids: Map<string, number>, raw: string): number {
  const hit = ids.get(raw)
  return hit !== undefined ? hit : internName(ids, asciiLower(raw))
}

function visitComposedElement(
  buf: BuildBuffers,
  el: Element,
  lightParent: number,
  composedParent: number,
  curTreeId: number,
  curHostIdx: number,
): void {
  const d = buf.nodes.length
  buf.nodes[d] = el
  buf.nodeToIdx.set(el, d)
  buf.parentIdx[d] = lightParent
  buf.composedParentIdx[d] = composedParent
  buf.shadowHostIdx[d] = curHostIdx
  buf.treeId[d] = curTreeId
  buf.tagId[d] = internTagFast(buf.tagIds, el.localName)
  buf.idId[d] = internId(buf.idIds, el)
  const rawClass = readClassString(el)
  if (rawClass) {
    buf.classBits[d] = internClassTokens(buf.classState, rawClass, d)
    buf.classBitsHi[d] = lastInternClassHi
  } else {
    buf.classBits[d] = 0
    buf.classBitsHi[d] = 0
  }
  buf.shadowSubtreeEnd[d] = d + 1

  const sr = getOpenShadowRoot(el)
  if (sr) {
    buf.hasShadowRoots = true
    if (buf.cell) {
      observeRootOnce(buf.cell, sr)
    }
    const childTreeId = buf.treeRoots.length
    buf.treeRoots[childTreeId] = sr
    buf.rootToTreeId.set(sr, childTreeId)
    buf.treeHostIdx[childTreeId] = d
    buf.treeStart[childTreeId] = buf.nodes.length
    let srChild = sr.firstElementChild
    while (srChild) {
      visitComposedElement(buf, srChild, -1, d, childTreeId, d)
      srChild = srChild.nextElementSibling
    }
    buf.treeEnd[childTreeId] = buf.nodes.length
  }

  let child = el.firstElementChild
  while (child) {
    let compParent = d
    if (sr) {
      const slot = getAssignedSlot(child)
      if (slot) {
        const slotIdx = buf.nodeToIdx.get(slot)
        if (slotIdx !== undefined) {
          compParent = slotIdx
        }
      }
    }
    visitComposedElement(buf, child, d, compParent, curTreeId, curHostIdx)
    child = child.nextElementSibling
  }
  buf.shadowSubtreeEnd[d] = buf.nodes.length
}

/**
 * Builds a single contiguous `ComposedSoaSnapshot` packing `doc` and all open
 * `ShadowRoot`s (including nested shadow trees) into one SoA slab.
 */
export function buildComposedSoaSnapshot(
  doc: Document,
  MapCtor: MapConstructor,
  WeakMapCtor: WeakMapConstructor,
  cell: ComposedDocCell | null = null,
  generation = 0,
): ComposedSoaSnapshot {
  const buf: BuildBuffers = {
    nodes: [],
    parentIdx: [],
    composedParentIdx: [],
    shadowHostIdx: [],
    shadowSubtreeEnd: [],
    treeId: [],
    tagId: [],
    idId: [],
    classBits: [],
    classBitsHi: [],
    treeRoots: [doc],
    treeHostIdx: [-1],
    treeStart: [0],
    treeEnd: [0],
    tagIds: new MapCtor<string, number>(),
    idIds: new MapCtor<string, number>(),
    classState: {
      classIds: new MapCtor<string, number>(),
      overflowLists: null,
      MapCtor,
      hasOverflow: false,
    },
    nodeToIdx: new WeakMapCtor<Element, number>(),
    rootToTreeId: new WeakMapCtor<SoaRoot, number>(),
    hasShadowRoots: false,
    cell,
  }
  buf.rootToTreeId.set(doc, 0)
  const docEl = doc.documentElement
  if (docEl) {
    visitComposedElement(buf, docEl, -1, -1, 0, -1)
  }
  buf.treeEnd[0] = buf.nodes.length

  return {
    doc,
    nodes: buf.nodes,
    parentIdx: new Int32Array(buf.parentIdx),
    composedParentIdx: new Int32Array(buf.composedParentIdx),
    shadowHostIdx: new Int32Array(buf.shadowHostIdx),
    shadowSubtreeEnd: new Int32Array(buf.shadowSubtreeEnd),
    treeId: new Int32Array(buf.treeId),
    treeRoots: buf.treeRoots,
    treeHostIdx: new Int32Array(buf.treeHostIdx),
    treeStart: new Int32Array(buf.treeStart),
    treeEnd: new Int32Array(buf.treeEnd),
    tagId: new Int32Array(buf.tagId),
    idId: new Int32Array(buf.idId),
    classBits: new Int32Array(buf.classBits),
    classBitsHi: new Int32Array(buf.classBitsHi),
    tagIds: buf.tagIds,
    idIds: buf.idIds,
    classIds: buf.classState.classIds,
    nodeToIdx: buf.nodeToIdx,
    rootToTreeId: buf.rootToTreeId,
    hasShadowRoots: buf.hasShadowRoots,
    generation,
  }
}

/**
 * Returns the cached `ComposedSoaSnapshot` for `doc`, backed by ONE shared
 * `MutationObserver` across `doc` and all open `ShadowRoot`s plus the
 * `Element.prototype.attachShadow` hook.
 */
export function getComposedSoaSnapshot(
  doc: Document,
  MapCtor: MapConstructor = Map,
  WeakMapCtor: WeakMapConstructor = WeakMap,
): ComposedSoaSnapshot {
  const cell = getOrCreateCell(doc)
  const hookActive = isDomHooksActive(doc)
  const hookVer = hookActive ? getDomHookVersion() : -1
  if (cell.observer) {
    const pending = cell.observer.takeRecords()
    if (pending.length > 0) {
      cell.dirty = true
      cell.generation++
    }
  }
  if (hookActive && hookVer !== cell.lastHookVer) {
    cell.dirty = true
    cell.generation++
    cell.lastHookVer = hookVer
  }
  if (!cell.dirty && cell.snapshot !== null) {
    return cell.snapshot
  }
  const snap = buildComposedSoaSnapshot(
    doc,
    MapCtor,
    WeakMapCtor,
    cell,
    cell.generation,
  )
  cell.snapshot = snap
  cell.dirty = false
  cell.lastHookVer = hookVer
  return snap
}
