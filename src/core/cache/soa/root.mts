import type { SoaRoot, SoaSnapshot, SoaStateCell } from './types.mts'

export const NODE_SLOT_SYM: symbol | null =
  typeof Symbol === 'function' ? Symbol('nwsapi.slot') : null
export const NODE_SLOT_MASK = 0x7ffff // 19 bits = up to 524,287 dense slots
let nextSnapId = 1

export function allocSnapIdShift(): number {
  const id = nextSnapId
  nextSnapId = id >= 0x7ff ? 1 : id + 1
  return id << 19
}

export function lookupNodeDenseSlot(
  snap: SoaSnapshot,
  el: Element,
): number | undefined {
  const packed = (el as unknown as Record<symbol, number | undefined>)[
    NODE_SLOT_SYM!
  ]
  if (packed === undefined || (packed & ~NODE_SLOT_MASK) !== snap.snapIdShift) {
    return undefined
  }
  const d = packed & NODE_SLOT_MASK
  return d < snap.nodes.length &&
    snap.nodes[d] === el &&
    (snap.slotAlive === null || snap.slotAlive[d] === 1)
    ? d
    : undefined
}

export function stampNodeSlot(snap: SoaSnapshot, el: Element, d: number): void {
  if (NODE_SLOT_SYM === null || !snap.useNodeSlot || d > NODE_SLOT_MASK) {
    return
  }
  try {
    ;(el as unknown as Record<symbol, number>)[NODE_SLOT_SYM] =
      snap.snapIdShift | d
  } catch {
    snap.useNodeSlot = false
  }
}

export function disableNodeSlot(cell: SoaStateCell): void {
  if (cell.current.kind === 'ready' && cell.current.snapshot.useNodeSlot) {
    cell.current.snapshot.useNodeSlot = false
  }
}

/**
 * Returns the dense index for `el` in `snap`, lazily building
 * `snap.nodeToDense` and replaying the O(1) splice-offset log when mid-tree
 * splices occurred.
 */
function buildNodeToDenseMap(snap: SoaSnapshot): WeakMap<Element, number> {
  const map = new snap.WeakMapCtor<Element, number>()
  const { nodes, slotAlive } = snap
  for (let d = 0, len = nodes.length; d < len; d++) {
    if (slotAlive === null || slotAlive[d] === 1) {
      map.set(nodes[d]!, d)
    }
  }
  snap.nodeToDense = map
  snap._spliceCount = 0
  snap._spliceNew = null
  return map
}

function replaySpliceLogIndex(snap: SoaSnapshot, startIdx: number): number {
  let idx = startIdx
  const posArr = snap._splicePos
  const deltaArr = snap._spliceDelta
  for (let i = 0, sCount = snap._spliceCount; i < sCount; i++) {
    const pos = posArr[i]!
    const delta = deltaArr[i]!
    if (delta > 0) {
      if (idx >= pos) {
        idx += delta
      }
    } else if (idx >= pos - delta) {
      idx += delta
    } else if (idx >= pos) {
      return -1
    }
  }
  return idx
}

export function getNodeDense(
  snap: SoaSnapshot,
  el: Element,
): number | undefined {
  if (NODE_SLOT_SYM !== null && snap._spliceCount === 0 && snap.useNodeSlot) {
    const hit = lookupNodeDenseSlot(snap, el)
    if (hit !== undefined || snap.nodes.length <= NODE_SLOT_MASK) {
      return hit
    }
  }
  const map = snap.nodeToDense
  if (map === null) {
    return buildNodeToDenseMap(snap).get(el)
  }
  if (snap._spliceCount === 0) {
    return map.get(el)
  }
  const addedIdx = snap._spliceNew?.get(el)
  if (addedIdx !== undefined) {
    return addedIdx
  }
  const rawIdx = map.get(el)
  if (rawIdx === undefined) {
    return undefined
  }
  const idx = replaySpliceLogIndex(snap, rawIdx)
  return idx >= 0 && idx < snap.nodes.length && snap.nodes[idx] === el
    ? idx
    : undefined
}

/**
 * Returns `true` when `node` is a `ShadowRoot` (`nodeType === 11` with a
 * `host` property — excluding plain detached `DocumentFragment` instances).
 */
export function isShadowRoot(
  node: Node | null | undefined,
): node is ShadowRoot {
  return node != null && node.nodeType === 11 && 'host' in node
}

/**
 * Returns `true` when `node` is a valid SoA root (`Document` or `ShadowRoot`).
 */
export function isSoaRoot(node: Node | null | undefined): node is SoaRoot {
  return (
    node != null &&
    (node.nodeType === 9 || (node.nodeType === 11 && 'host' in node))
  )
}

/**
 * Returns the owning `Document` for a `Document` or `ShadowRoot`.
 */
export function getOwnerDocumentForRoot(root: SoaRoot): Document | null {
  return root.nodeType === 9
    ? (root as Document)
    : (root as ShadowRoot).host?.ownerDocument || root.ownerDocument || null
}

/**
 * Resolves the `Document` or `ShadowRoot` containing `el`. Callers on the
 * light-DOM hot path should avoid calling this unless `el` missed the light
 * document snapshot.
 */
export function resolveElementRoot(el: Element): SoaRoot | null {
  if (typeof el.getRootNode === 'function') {
    const root = el.getRootNode()
    if (root.nodeType === 9) {
      return root as Document
    }
    if (root.nodeType === 11 && 'host' in root) {
      return root as ShadowRoot
    }
  }
  return el.ownerDocument || null
}

/**
 * Resolves the `MutationObserver` constructor for `root` (supporting
 * `ShadowRoot` via `root.host?.ownerDocument?.defaultView?.MutationObserver`).
 */
export function resolveObserverCtor(
  root: SoaRoot,
): typeof MutationObserver | undefined {
  const ownerDoc = getOwnerDocumentForRoot(root)
  const winObs = ownerDoc?.defaultView?.MutationObserver
  if (typeof winObs === 'function') {
    return winObs
  }
  if (
    typeof globalThis === 'object' &&
    typeof globalThis.MutationObserver === 'function'
  ) {
    return globalThis.MutationObserver
  }
  return typeof MutationObserver === 'function' ? MutationObserver : undefined
}

/**
 * Returns `true` when `node` belongs to a live document or any `ShadowRoot`
 * (including a `ShadowRoot` attached to a detached host), while keeping the
 * fast path free of `getRootNode()` calls for connected nodes and freshly
 * created detached elements.
 */
export function isNodeLiveForHooks(node: Node): boolean {
  if (node.isConnected !== false) {
    return true
  }
  if (isShadowRoot(node)) {
    return true
  }
  if (node.parentNode === null || typeof node.getRootNode !== 'function') {
    return false
  }
  return isShadowRoot(node.getRootNode())
}

/**
 * Returns the best hook target after a mutating operation that may detach
 * `node` (such as `outerHTML` or `replaceWith`), preserving `prevParent` so
 * both ready and warming roots recognize the mutation.
 */
export function liveTargetAfterMutation(
  node: Node,
  prevParent: Node | null,
): Node {
  return node.parentNode === null &&
    node.isConnected === false &&
    prevParent !== null
    ? prevParent
    : node
}

export function findLiveArgTarget(args: IArguments): Node | null | undefined {
  let found: Node | null | undefined
  for (let i = 0, len = args.length; i < len; i++) {
    const a = args[i]
    if (
      a !== null &&
      a !== undefined &&
      typeof a === 'object' &&
      'nodeType' in a &&
      isNodeLiveForHooks(a as Node)
    ) {
      const p = (a as Node).parentNode
      if (found === undefined) {
        found = p
      } else if (found !== p) {
        return null
      }
    }
  }
  return found
}
