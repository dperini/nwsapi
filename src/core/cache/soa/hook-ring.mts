import { patchAttr } from './incremental.mts'
import { getNodeDense } from './snapshot.mts'
import {
  MAX_INCREMENTAL_RATIO,
  spliceInsertElement,
  spliceRemoveNode,
} from './splice.mts'
import type { SoaSnapshot, SoaStateCell } from './types.mts'

export const HOOK_OP_ATTR = 1
export const HOOK_OP_CHILD_ADD = 2
export const HOOK_OP_CHILD_REMOVE = 3
export const HOOK_OP_REBUILD = 4
export const HOOK_OP_TEXT = 5

export const OBSERVER_OPTS: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributes: true,
}

export function reconnectObserverAfterHookDisable(
  doc: Document,
  cell: SoaStateCell,
): void {
  cell.current.observer.observe(doc, OBSERVER_OPTS)
  cell.observerConnected = true
  invalidateCellToWarming(cell)
}

/**
 * Ensures `cell`'s `MutationObserver` is connected (replaying any queued
 * `DOM_HOOKS` ring entries first) so live `watch()` subscribers receive full
 * `MutationRecord` batches.
 */
export function ensureObserverConnected(
  doc: Document,
  cell: SoaStateCell,
): void {
  if (cell.observerConnected) {
    return
  }
  const ver = getDomHookVersion()
  if (cell.lastHookVersion !== ver) {
    const prev = cell.lastHookVersion
    cell.lastHookVersion = ver
    drainHookRing(doc, cell, prev, ver)
  }
  cell.current.observer.observe(doc, OBSERVER_OPTS)
  cell.observerConnected = true
}
export const HOOK_RING_SIZE = 256
export const HOOK_RING_MASK = HOOK_RING_SIZE - 1

const MAX_RING_BATCH_NODES = 256

const hookRingOp = new Uint8Array(HOOK_RING_SIZE)
const hookRingTarget: Array<Node | null> = Array.from<Node | null>({
  length: HOOK_RING_SIZE,
}).fill(null)
const hookRingArg: Array<Node | string | null> = Array.from<
  Node | string | null
>({ length: HOOK_RING_SIZE }).fill(null)

let globalHookVersion = 1

/**
 * Returns the monotonically increasing DOM hook version counter.
 */
export function getDomHookVersion(): number {
  return globalHookVersion
}

/**
 * Appends a mutation record into the fixed-size JS ring buffer and advances
 * `globalHookVersion`.
 */
export function pushHookRecord(
  op: number,
  target: Node | null,
  arg: Node | string | null,
): void {
  const seq = ++globalHookVersion
  const slot = seq & HOOK_RING_MASK
  hookRingOp[slot] = op
  hookRingTarget[slot] = target
  hookRingArg[slot] = arg
}

/**
 * Releases DOM node references stored in the ring buffer (called on hook
 * uninstall).
 */
export function clearHookRingRefs(): void {
  hookRingTarget.fill(null)
  hookRingArg.fill(null)
}

export function invalidateCellToWarming(cell: SoaStateCell): void {
  const state = cell.current
  if (state.kind === 'warming') {
    state.queries = 0
  } else {
    cell.current = {
      kind: 'warming',
      queries: 0,
      observer: state.observer,
    }
  }
}

function drainWarmingRing(
  state: { kind: 'warming'; queries: number },
  fromVer: number,
  toVer: number,
): void {
  for (let seq = fromVer + 1; seq <= toVer; seq++) {
    const op = hookRingOp[seq & HOOK_RING_MASK]!
    if (
      op === HOOK_OP_REBUILD ||
      op === HOOK_OP_CHILD_ADD ||
      op === HOOK_OP_CHILD_REMOVE
    ) {
      state.queries = 0
      return
    }
  }
}

function applyRingRemove(
  snap: SoaSnapshot,
  child: Node | null,
  maxBatch: number,
  touched: number,
): number {
  if (!child || child.nodeType !== 1) {
    return touched
  }
  const d = getNodeDense(snap, child as Element)
  if (d === undefined) {
    return touched
  }
  const nextTouched = touched + (snap.subtreeEnd[d]! - d)
  if (nextTouched > maxBatch || !spliceRemoveNode(snap, d)) {
    return -1
  }
  snap.structureGen++
  snap.generation++
  snap.incrementalPatches++
  return nextTouched
}

function applyRingAdd(
  doc: Document,
  snap: SoaSnapshot,
  target: Node,
  child: Node | null,
  maxBatch: number,
  touched: number,
): number {
  if (!child || child.nodeType !== 1 || child.parentNode !== target) {
    return touched
  }
  if (target.nodeType !== 1) {
    return target === doc ? -1 : touched
  }
  const parentIdx = getNodeDense(snap, target as Element)
  if (parentIdx === undefined) {
    return touched
  }
  const added = spliceInsertElement(
    snap,
    parentIdx,
    child as Element,
    maxBatch - touched,
  )
  if (added < 0) {
    return -1
  }
  if (added > 0) {
    snap.structureGen++
    snap.generation++
    snap.incrementalPatches++
  }
  return touched + added
}

function applyRingSlot(
  doc: Document,
  snap: SoaSnapshot,
  slot: number,
  maxBatch: number,
  touched: number,
): number {
  const op = hookRingOp[slot]!
  if (op === HOOK_OP_TEXT) {
    snap.structureGen++
    snap.generation++
    return touched
  }
  if (op === HOOK_OP_REBUILD) {
    return -1
  }
  const target = hookRingTarget[slot]
  if (!target || (target !== doc && target.ownerDocument !== doc)) {
    return touched
  }
  if (op === HOOK_OP_ATTR) {
    if (
      target.nodeType !== 1 ||
      getNodeDense(snap, target as Element) === undefined
    ) {
      return touched
    }
    return patchAttr(snap, target, hookRingArg[slot] as string | null)
      ? touched
      : -1
  }
  if (op === HOOK_OP_CHILD_REMOVE) {
    return applyRingRemove(
      snap,
      hookRingArg[slot] as Node | null,
      maxBatch,
      touched,
    )
  }
  if (op === HOOK_OP_CHILD_ADD) {
    return applyRingAdd(
      doc,
      snap,
      target,
      hookRingArg[slot] as Node | null,
      maxBatch,
      touched,
    )
  }
  return touched
}

/**
 * Replays queued `DOM_HOOKS` ring buffer mutations `(fromVer, toVer]` directly
 * into `cell`'s `SoaSnapshot` without invoking `MutationObserver.takeRecords`.
 */
export function drainHookRing(
  doc: Document,
  cell: SoaStateCell,
  fromVer: number,
  toVer: number,
): void {
  const count = toVer - fromVer
  if (count <= 0) {
    return
  }
  if (count > HOOK_RING_SIZE) {
    invalidateCellToWarming(cell)
    return
  }
  const state = cell.current
  if (state.kind !== 'ready') {
    drainWarmingRing(state, fromVer, toVer)
    return
  }
  const snap = state.snapshot
  const maxBatch = Math.max(
    16,
    Math.min(
      MAX_RING_BATCH_NODES,
      Math.floor(snap.nodes.length * MAX_INCREMENTAL_RATIO),
    ),
  )
  let touched = 0
  for (let seq = fromVer + 1; seq <= toVer; seq++) {
    touched = applyRingSlot(doc, snap, seq & HOOK_RING_MASK, maxBatch, touched)
    if (touched < 0) {
      invalidateCellToWarming(cell)
      return
    }
  }
}
