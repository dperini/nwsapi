import type { SoaRoot } from './types.mts'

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
