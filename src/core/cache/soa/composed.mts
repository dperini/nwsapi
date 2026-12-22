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
import { allocComposedSlab, growComposedSlab } from './slab.mts'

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

interface ComposedFrame {
  el: Element
  d: number
  treeId: number
  hostIdx: number
  sr: ShadowRoot | null
  childTreeId: number
  phase: 0 | 1
  nextChild: Element | null
}

function internTagFast(ids: Map<string, number>, raw: string): number {
  const hit = ids.get(raw)
  return hit !== undefined ? hit : internName(ids, asciiLower(raw))
}

function resolveSlottedParent(
  child: Element,
  lightParent: number,
  nodeToIdx: WeakMap<Element, number>,
): number {
  const slot = getAssignedSlot(child)
  if (slot) {
    const slotIdx = nodeToIdx.get(slot)
    if (slotIdx !== undefined) {
      return slotIdx
    }
  }
  return lightParent
}

/**
 * Builds a single contiguous `ComposedSoaSnapshot` packing `doc` and all open
 * `ShadowRoot`s (including nested shadow trees) into one single-`ArrayBuffer`
 * SoA slab using an iterative traversal.
 */
export function buildComposedSoaSnapshot(
  doc: Document,
  MapCtor: MapConstructor,
  WeakMapCtor: WeakMapConstructor,
  cell: ComposedDocCell | null = null,
  generation = 0,
): ComposedSoaSnapshot {
  const nodes: Element[] = []
  let slab = allocComposedSlab(128)
  const treeRoots: SoaRoot[] = [doc]
  const treeHostIdx: number[] = [-1]
  const treeStart: number[] = [0]
  const treeEnd: number[] = [0]
  const tagIds = new MapCtor<string, number>()
  const idIds = new MapCtor<string, number>()
  const classState: ClassInternState = {
    classIds: new MapCtor<string, number>(),
    overflowLists: null,
    MapCtor,
    hasOverflow: false,
  }
  const nodeToIdx = new WeakMapCtor<Element, number>()
  const rootToTreeId = new WeakMapCtor<SoaRoot, number>()
  let hasShadowRoots = false
  rootToTreeId.set(doc, 0)

  const stack: ComposedFrame[] = []
  const pushNode = (
    el: Element,
    lightParent: number,
    composedParent: number,
    curTreeId: number,
    curHostIdx: number,
  ): void => {
    const d = nodes.length
    if (d >= slab.cap) {
      slab = growComposedSlab(slab, d, slab.cap * 2)
    }
    nodes[d] = el
    nodeToIdx.set(el, d)
    slab.parentIdx[d] = lightParent
    slab.composedParentIdx[d] = composedParent
    slab.shadowHostIdx[d] = curHostIdx
    slab.treeId[d] = curTreeId
    slab.tagId[d] = internTagFast(tagIds, el.localName)
    slab.idId[d] = internId(idIds, el)
    const rawClass = readClassString(el)
    if (rawClass) {
      slab.classBits[d] = internClassTokens(classState, rawClass, d)
      slab.classBitsHi[d] = lastInternClassHi
    } else {
      slab.classBits[d] = 0
      slab.classBitsHi[d] = 0
    }
    slab.shadowSubtreeEnd[d] = d + 1
    const sr = getOpenShadowRoot(el)
    let childTreeId = -1
    if (sr) {
      hasShadowRoots = true
      if (cell) {
        observeRootOnce(cell, sr)
      }
      childTreeId = treeRoots.length
      treeRoots[childTreeId] = sr
      rootToTreeId.set(sr, childTreeId)
      treeHostIdx[childTreeId] = d
      treeStart[childTreeId] = nodes.length
      stack[stack.length] = {
        el,
        d,
        treeId: curTreeId,
        hostIdx: curHostIdx,
        sr,
        childTreeId,
        phase: 0,
        nextChild: sr.firstElementChild,
      }
      return
    }
    stack[stack.length] = {
      el,
      d,
      treeId: curTreeId,
      hostIdx: curHostIdx,
      sr: null,
      childTreeId: -1,
      phase: 1,
      nextChild: el.firstElementChild,
    }
  }

  const docEl = doc.documentElement
  if (docEl) {
    pushNode(docEl, -1, -1, 0, -1)
  }
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!
    const child = top.nextChild
    if (child !== null) {
      top.nextChild = child.nextElementSibling
      if (top.phase === 0) {
        pushNode(child, -1, top.d, top.childTreeId, top.d)
      } else {
        const compParent =
          top.sr !== null
            ? resolveSlottedParent(child, top.d, nodeToIdx)
            : top.d
        pushNode(child, top.d, compParent, top.treeId, top.hostIdx)
      }
      continue
    }
    if (top.phase === 0) {
      treeEnd[top.childTreeId] = nodes.length
      top.phase = 1
      top.nextChild = top.el.firstElementChild
      continue
    }
    slab.shadowSubtreeEnd[top.d] = nodes.length
    stack.pop()
  }
  const len = nodes.length
  treeEnd[0] = len

  return {
    doc,
    nodes,
    parentIdx: slab.parentIdx.subarray(0, len),
    composedParentIdx: slab.composedParentIdx.subarray(0, len),
    shadowHostIdx: slab.shadowHostIdx.subarray(0, len),
    shadowSubtreeEnd: slab.shadowSubtreeEnd.subarray(0, len),
    treeId: slab.treeId.subarray(0, len),
    treeRoots,
    treeHostIdx: new Int32Array(treeHostIdx),
    treeStart: new Int32Array(treeStart),
    treeEnd: new Int32Array(treeEnd),
    tagId: slab.tagId.subarray(0, len),
    idId: slab.idId.subarray(0, len),
    classBits: slab.classBits.subarray(0, len),
    classBitsHi: slab.classBitsHi.subarray(0, len),
    tagIds,
    idIds,
    classIds: classState.classIds,
    nodeToIdx,
    rootToTreeId,
    hasShadowRoots,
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
  if (
    hookActive &&
    hookVer === cell.lastHookVer &&
    !cell.dirty &&
    cell.snapshot !== null
  ) {
    return cell.snapshot
  }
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
