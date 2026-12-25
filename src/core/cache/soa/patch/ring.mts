import { getNodeDense } from '../snapshot.mts'
import { patchAttr } from '../incremental.mts'
import { patchAttrWithVal, patchSingleClassToken } from './payload.mts'
import {
  spliceInsertElement,
  spliceInsertShadowRootElement,
  spliceRemoveNode,
} from '../splice/splice.mts'
import type { SoaRoot, SoaSnapshot } from '../types.mts'

export function applyRingRemove(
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
  const removed = spliceRemoveNode(snap, d, maxBatch - touched)
  if (removed < 0) {
    return -1
  }
  if (removed === 0) {
    return touched
  }
  snap.structureGen++
  snap.generation++
  snap.incrementalPatches++
  return touched + removed
}

export function applyRingAdd(
  root: SoaRoot,
  snap: SoaSnapshot,
  target: Node,
  child: Node | null,
  maxBatch: number,
  touched: number,
  isAppend: boolean,
): number {
  if (!child || child.nodeType !== 1 || child.parentNode !== target) {
    return touched
  }
  if (target.nodeType !== 1) {
    if (target === root && snap.isShadowRoot) {
      const added = spliceInsertShadowRootElement(
        snap,
        child as Element,
        maxBatch - touched,
        isAppend,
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
    return target === root ? -1 : touched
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
    isAppend,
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

export function applyRingAttrOp(
  snap: SoaSnapshot,
  op: number,
  classTokenOp: number,
  attrValOp: number,
  target: Node,
  arg: Node | string | null,
  val: string | null,
  flag: number,
  touched: number,
): number {
  const d = getNodeDense(snap, target as Element)
  if (d === undefined) {
    return touched
  }
  if (op === classTokenOp) {
    return patchSingleClassToken(
      snap,
      target as Element,
      d,
      arg as string,
      flag === 1,
    )
      ? touched
      : -1
  }
  if (op === attrValOp) {
    return patchAttrWithVal(snap, target as Element, d, arg as string, val)
      ? touched
      : -1
  }
  return patchAttr(snap, target, arg as string | null) ? touched : -1
}

export function isRingTargetInRoot(
  root: SoaRoot,
  ownerDoc: Document | null,
  snap: SoaSnapshot,
  target: Node,
): boolean {
  if (target === root) {
    return true
  }
  const nt = target.nodeType
  if (nt === 9 || nt === 11) {
    return false
  }
  if (nt === 1) {
    if (getNodeDense(snap, target as Element) !== undefined) {
      return true
    }
    if (target.ownerDocument !== ownerDoc) {
      return false
    }
    return typeof target.getRootNode === 'function'
      ? target.getRootNode() === root
      : !snap.isShadowRoot
  }
  const parent = target.parentNode
  if (parent === root) {
    return true
  }
  if (
    parent !== null &&
    parent.nodeType === 1 &&
    getNodeDense(snap, parent as Element) !== undefined
  ) {
    return true
  }
  if (target.ownerDocument !== ownerDoc) {
    return false
  }
  return typeof target.getRootNode === 'function'
    ? target.getRootNode() === root
    : !snap.isShadowRoot
}

export function applyRingGlobalOp(
  root: SoaRoot,
  ownerDoc: Document | null,
  snap: SoaSnapshot,
  isTextOp: boolean,
  target: Node | null,
  touched: number,
): number {
  const matchesRoot =
    target === null || isRingTargetInRoot(root, ownerDoc, snap, target)
  if (isTextOp) {
    if (matchesRoot) {
      snap.structureGen++
      snap.generation++
    }
    return touched
  }
  return matchesRoot ? -1 : touched
}
