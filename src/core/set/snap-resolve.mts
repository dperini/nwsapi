import {
  getNodeDense,
  getOrBuildSoaSnapshot,
  isShadowRoot,
  resolveElementRoot,
} from '../cache/soa/snapshot.mts'
import type { SoaRoot, SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'

export interface SnapRange {
  snap: SoaSnapshot
  start: number
  end: number
  scopeDense: number
  isEuler: boolean
  scanned: number
}

export function resolveSnapRange(
  engine: EngineState,
  scope: EngineContext,
): SnapRange | null {
  const isRoot = scope.nodeType === 9 || isShadowRoot(scope)
  const root: SoaRoot | null = isRoot
    ? (scope as SoaRoot)
    : scope.nodeType === 1
      ? resolveElementRoot(scope as Element) || engine.doc
      : null
  const snap = root ? getOrBuildSoaSnapshot(engine, root) : undefined
  if (!snap) {
    return null
  }
  if (isRoot) {
    return {
      snap,
      start: 0,
      end: snap.nodes.length,
      scopeDense: -1,
      isEuler: !snap.isDenseOrdered,
      scanned: snap.liveCount,
    }
  }
  const scopeDense = getNodeDense(snap, scope as Element)
  if (scopeDense === undefined) {
    return null
  }
  if (!snap.isDenseOrdered) {
    return {
      snap,
      start: 0,
      end: snap.nodes.length,
      scopeDense,
      isEuler: true,
      scanned: snap.liveCount,
    }
  }
  const start = scopeDense + 1
  const end = snap.subtreeEnd[scopeDense]!
  return {
    snap,
    start,
    end,
    scopeDense,
    isEuler: false,
    scanned: end - start,
  }
}

let lastResolvedSnap: SoaSnapshot | undefined

export function getLastResolvedSnap(): SoaSnapshot | undefined {
  return lastResolvedSnap
}

export function resolveSnapAndDense(
  engine: EngineState,
  element: Element,
): number {
  let root: SoaRoot | null = element.ownerDocument || engine.doc
  let snap = root ? getOrBuildSoaSnapshot(engine, root) : undefined
  let denseIdx = snap !== undefined ? (getNodeDense(snap, element) ?? -1) : -1
  if (denseIdx === -1) {
    const elRoot = resolveElementRoot(element)
    if (elRoot && elRoot !== root) {
      root = elRoot
      snap = getOrBuildSoaSnapshot(engine, root)
      denseIdx = snap !== undefined ? (getNodeDense(snap, element) ?? -1) : -1
    }
  }
  lastResolvedSnap = snap
  return denseIdx
}

export function sortNumberArray(arr: number[]): void {
  for (let i = 1, len = arr.length; i < len; i++) {
    const val = arr[i]!
    let j = i - 1
    while (j >= 0 && arr[j]! > val) {
      arr[j + 1] = arr[j]!
      j--
    }
    arr[j + 1] = val
  }
}
