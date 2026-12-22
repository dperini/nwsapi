import { getComposedSoaSnapshot } from '../../cache/soa/composed.mts'
import type { ComposedSoaSnapshot } from '../../cache/soa/composed.mts'
import { asciiLower, isShadowRoot } from '../../cache/soa/snapshot.mts'
import { firstDeep } from '../../select/deep.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import { escapeIdent } from '../uniqueness.mts'
import {
  INTERACTIVE_ROLES,
  INTERACTIVE_TAGS,
  LANDMARK_TAGS,
  readBoundedText,
  readElementLabel,
} from '../text.mts'
import { isHiddenElement } from './hidden.mts'
import type { DistilledElement, DistillResult } from './distill.mts'

const VOLATILE_ID_RE =
  /^(?::r[\da-z]+:|react-|ember\d+|mui-\d+|radix-|headlessui-|[0-9a-f]{8}-[0-9a-f]{4}-)/i

function isInteractiveComposed(
  el: Element,
  tag: string,
  role: string | null,
): boolean {
  if (INTERACTIVE_TAGS.has(tag)) {
    if (tag === 'a') {
      return el.hasAttribute('href')
    }
    return (
      tag !== 'input' || asciiLower(el.getAttribute('type') || '') !== 'hidden'
    )
  }
  if (role && INTERACTIVE_ROLES.has(role)) {
    return true
  }
  const tabIndex = el.getAttribute('tabindex')
  return (
    (tabIndex !== null && tabIndex !== '-1') ||
    el.getAttribute('contenteditable') === 'true'
  )
}

interface ComposedDistillIndex {
  idCounts: Int32Array
  childIndex: Int32Array
  siblingCount: Int32Array
}

function buildComposedDistillIndex(
  snap: ComposedSoaSnapshot,
): ComposedDistillIndex {
  const n = snap.nodes.length
  const idCounts = new Int32Array(snap.idIds.size + 1)
  const childIndex = new Int32Array(n)
  const siblingCount = new Int32Array(n)
  const parentCounts = new Int32Array(n + snap.treeRoots.length)
  const { idId, parentIdx, treeId } = snap
  for (let i = 0; i < n; i++) {
    const iid = idId[i]!
    if (iid > 0) {
      idCounts[iid] = idCounts[iid]! + 1
    }
    const p = parentIdx[i]!
    const slot = p >= 0 ? p : n + treeId[i]!
    const next = parentCounts[slot]! + 1
    parentCounts[slot] = next
    childIndex[i] = next
  }
  for (let i = 0; i < n; i++) {
    const p = parentIdx[i]!
    const slot = p >= 0 ? p : n + treeId[i]!
    siblingCount[i] = parentCounts[slot]!
  }
  return { idCounts, childIndex, siblingCount }
}

function intraTreeNthSegmentFast(
  snap: ComposedSoaSnapshot,
  idx: number,
  index: ComposedDistillIndex,
): string {
  const tag = asciiLower(snap.nodes[idx]!.localName)
  return index.siblingCount[idx]! <= 1
    ? tag
    : tag + ':nth-child(' + index.childIndex[idx]! + ')'
}

function readUniqueStableId(
  snap: ComposedSoaSnapshot,
  idx: number,
  idCounts: Int32Array,
): string | null {
  const iid = snap.idId[idx]!
  if (iid <= 0 || idCounts[iid]! !== 1) {
    return null
  }
  const el = snap.nodes[idx]!
  const id = typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
  return id && !VOLATILE_ID_RE.test(id) ? '#' + escapeIdent(id) : null
}

function intraTreeSelectorFast(
  snap: ComposedSoaSnapshot,
  idx: number,
  stopIdx: number,
  allowId: boolean,
  index: ComposedDistillIndex,
): string {
  if (allowId) {
    const idSel = readUniqueStableId(snap, idx, index.idCounts)
    if (idSel) {
      return idSel
    }
  }
  const parts: string[] = []
  let curIdx = idx
  while (curIdx >= 0 && curIdx !== stopIdx) {
    const idSel = allowId
      ? readUniqueStableId(snap, curIdx, index.idCounts)
      : null
    if (idSel) {
      parts[parts.length] = idSel
      break
    }
    parts[parts.length] = intraTreeNthSegmentFast(snap, curIdx, index)
    curIdx = snap.parentIdx[curIdx]!
  }
  const reversed: string[] = []
  for (let i = 0, len = parts.length; i < len; i++) {
    reversed[i] = parts[len - 1 - i]!
  }
  return reversed.join(' > ')
}

function buildComposedChain(
  snap: ComposedSoaSnapshot,
  idx: number,
  scope: EngineContext,
  allowId: boolean,
  index: ComposedDistillIndex,
): string {
  const shadowTreeId = isShadowRoot(scope)
    ? snap.rootToTreeId.get(scope as ShadowRoot)
    : undefined
  const elemIdx =
    scope.nodeType === 1 ? snap.nodeToIdx.get(scope as Element) : undefined
  const elemTreeId = elemIdx !== undefined ? snap.treeId[elemIdx] : undefined
  const isElemScope = scope.nodeType === 1
  const chain: string[] = []
  let curIdx = idx
  let guard = 0
  while (curIdx >= 0 && guard < 32) {
    guard++
    const curTree = snap.treeId[curIdx]!
    const inElemScopeTree = isElemScope && curTree === elemTreeId
    chain[chain.length] = intraTreeSelectorFast(
      snap,
      curIdx,
      inElemScopeTree && elemIdx !== undefined ? elemIdx : -1,
      allowId,
      index,
    )
    if (curTree === shadowTreeId || inElemScopeTree) {
      break
    }
    const hostIdx = snap.shadowHostIdx[curIdx]!
    if (hostIdx < 0 || (isElemScope && hostIdx === elemIdx)) {
      break
    }
    curIdx = hostIdx
  }
  const ordered: string[] = []
  for (let i = 0, len = chain.length; i < len; i++) {
    ordered[i] = chain[len - 1 - i]!
  }
  return ordered.join(' >>> ')
}

function synthesizeComposedSelector(
  engine: EngineState,
  snap: ComposedSoaSnapshot,
  idx: number,
  scope: EngineContext,
  index: ComposedDistillIndex,
): string {
  const candidate = buildComposedChain(snap, idx, scope, true, index)
  if (!snap.hasShadowRoots || candidate.indexOf('#') !== -1) {
    return candidate
  }
  if (firstDeep(engine, candidate, scope) === snap.nodes[idx]) {
    return candidate
  }
  const structural = buildComposedChain(snap, idx, scope, false, index)
  return firstDeep(engine, structural, scope) === snap.nodes[idx]
    ? structural
    : candidate
}

function resolveDoc(engine: EngineState, scope: EngineContext): Document {
  if (scope.nodeType === 9) {
    return scope as Document
  }
  if (isShadowRoot(scope)) {
    return (
      (scope as ShadowRoot).host?.ownerDocument ||
      scope.ownerDocument ||
      engine.doc
    )
  }
  return scope.ownerDocument || engine.doc
}

function resolveDistillRange(
  snap: ComposedSoaSnapshot,
  scope: EngineContext,
): { start: number; end: number } | null {
  if (isShadowRoot(scope)) {
    const tId = snap.rootToTreeId.get(scope as ShadowRoot)
    return tId === undefined
      ? null
      : { start: snap.treeStart[tId]!, end: snap.treeEnd[tId]! }
  }
  if (scope.nodeType === 1) {
    const sIdx = snap.nodeToIdx.get(scope as Element)
    return sIdx === undefined
      ? null
      : { start: sIdx, end: snap.shadowSubtreeEnd[sIdx]! }
  }
  return { start: 0, end: snap.nodes.length }
}

function buildComposedDistillEntry(
  engine: EngineState,
  snap: ComposedSoaSnapshot,
  i: number,
  el: Element,
  scope: EngineContext,
  interactiveOnly: boolean,
  maxTextLength: number,
  index: ComposedDistillIndex,
): DistilledElement | null {
  const tag = asciiLower(el.localName)
  const rawRole = el.getAttribute('role')
  const role = rawRole ? asciiLower(rawRole) : null
  const interactive = isInteractiveComposed(el, tag, role)
  const landmark = !interactive && LANDMARK_TAGS.has(tag)
  if (!interactive && (interactiveOnly || !landmark)) {
    return null
  }
  return {
    selector: synthesizeComposedSelector(engine, snap, i, scope, index),
    tag,
    role,
    label: readElementLabel(el),
    text: readBoundedText(el, maxTextLength),
    interactive,
    disabled:
      el.hasAttribute('disabled') ||
      el.getAttribute('aria-disabled') === 'true',
    href:
      tag === 'a' || tag === 'area' || tag === 'link'
        ? el.getAttribute('href')
        : null,
    type: tag === 'input' || tag === 'button' ? el.getAttribute('type') : null,
  }
}

/**
 * Distills elements across the unified composed tree (`Document` + all open
 * `ShadowRoot`s), emitting `>>>` selectors for elements inside open
 * ShadowRoots.
 */
export function distillComposed(
  engine: EngineState,
  scope: EngineContext,
  interactiveOnly: boolean,
  maxElements: number,
  maxTextLength: number,
  outNodes?: Element[],
): DistillResult {
  const doc = resolveDoc(engine, scope)
  const snap = getComposedSoaSnapshot(
    doc,
    engine.primordials.MapCtor || Map,
    engine.primordials.WeakMapCtor || WeakMap,
  )
  const range = resolveDistillRange(snap, scope)
  if (!range) {
    return { totalElements: 0, distilledCount: 0, elements: [] }
  }
  const { start, end } = range
  const nodes = snap.nodes
  const subtreeEnd = snap.shadowSubtreeEnd
  const elements: DistilledElement[] = []
  let index: ComposedDistillIndex | null = null
  let totalElements = 0

  for (let i = start; i < end; i++) {
    const el = nodes[i]!
    if (isHiddenElement(el)) {
      i = subtreeEnd[i]! - 1
      continue
    }
    totalElements++
    if (index === null) {
      index = buildComposedDistillIndex(snap)
    }
    const entry = buildComposedDistillEntry(
      engine,
      snap,
      i,
      el,
      scope,
      interactiveOnly,
      maxTextLength,
      index,
    )
    if (entry !== null) {
      elements[elements.length] = entry
      if (outNodes !== undefined) {
        outNodes[outNodes.length] = el
      }
      if (elements.length >= maxElements) {
        break
      }
    }
  }
  return { totalElements, distilledCount: elements.length, elements }
}
