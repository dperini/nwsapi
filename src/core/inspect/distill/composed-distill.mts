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

function intraTreeNthSegment(el: Element): string {
  const tag = asciiLower(el.localName)
  const parent = el.parentNode
  if (!parent || (parent.nodeType !== 1 && parent.nodeType !== 11)) {
    return tag
  }
  let idx = 1
  let total = 0
  let sib = (parent as ParentNode).firstElementChild
  while (sib) {
    total++
    if (sib === el) {
      idx = total
    }
    sib = sib.nextElementSibling
  }
  return total <= 1 ? tag : tag + ':nth-child(' + idx + ')'
}

function readStableId(el: Element): string | null {
  const id = typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
  return id && !VOLATILE_ID_RE.test(id) ? '#' + escapeIdent(id) : null
}

function intraTreeSelector(
  el: Element,
  stopAt: Node | null,
  allowId: boolean,
): string {
  if (allowId) {
    const idSel = readStableId(el)
    if (idSel) {
      return idSel
    }
  }
  const parts: string[] = []
  let cur: Element | null = el
  while (cur && cur !== stopAt) {
    const idSel = allowId ? readStableId(cur) : null
    if (idSel) {
      parts[parts.length] = idSel
      break
    }
    parts[parts.length] = intraTreeNthSegment(cur)
    const parent: Node | null = cur.parentNode
    if (!parent || parent.nodeType !== 1) {
      break
    }
    cur = parent as Element
  }
  const reversed: string[] = []
  for (let i = 0, len = parts.length; i < len; i++) {
    reversed[i] = parts[len - 1 - i]!
  }
  return reversed.join(' > ')
}

function resolveScopeStopTree(
  snap: ComposedSoaSnapshot,
  scope: EngineContext,
): { shadowTreeId: number | undefined; elemTreeId: number | undefined } {
  const shadowTreeId = isShadowRoot(scope)
    ? snap.rootToTreeId.get(scope as ShadowRoot)
    : undefined
  const elemIdx =
    scope.nodeType === 1 ? snap.nodeToIdx.get(scope as Element) : undefined
  const elemTreeId = elemIdx !== undefined ? snap.treeId[elemIdx] : undefined
  return { shadowTreeId, elemTreeId }
}

function buildComposedChain(
  snap: ComposedSoaSnapshot,
  idx: number,
  scope: EngineContext,
  allowId: boolean,
): string {
  const { shadowTreeId, elemTreeId } = resolveScopeStopTree(snap, scope)
  const isElemScope = scope.nodeType === 1
  const chain: string[] = []
  let curIdx = idx
  let guard = 0
  while (curIdx >= 0 && guard < 32) {
    guard++
    const curEl = snap.nodes[curIdx]!
    const curTree = snap.treeId[curIdx]!
    const inElemScopeTree = isElemScope && curTree === elemTreeId
    chain[chain.length] = intraTreeSelector(
      curEl,
      inElemScopeTree ? scope : null,
      allowId,
    )
    if (curTree === shadowTreeId || inElemScopeTree) {
      break
    }
    const hostIdx = snap.shadowHostIdx[curIdx]!
    if (hostIdx < 0 || (isElemScope && snap.nodes[hostIdx] === scope)) {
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
): string {
  const el = snap.nodes[idx]!
  const candidate = buildComposedChain(snap, idx, scope, true)
  if (firstDeep(engine, candidate, scope) === el) {
    return candidate
  }
  const structural = buildComposedChain(snap, idx, scope, false)
  if (firstDeep(engine, structural, scope) === el) {
    return structural
  }
  return candidate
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
    selector: synthesizeComposedSelector(engine, snap, i, scope),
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
  let totalElements = 0

  for (let i = start; i < end; i++) {
    const el = nodes[i]!
    if (isHiddenElement(el)) {
      i = subtreeEnd[i]! - 1
      continue
    }
    totalElements++
    if (elements.length >= maxElements) {
      continue
    }
    const entry = buildComposedDistillEntry(
      engine,
      snap,
      i,
      el,
      scope,
      interactiveOnly,
      maxTextLength,
    )
    if (entry !== null) {
      elements[elements.length] = entry
      if (outNodes !== undefined) {
        outNodes[outNodes.length] = el
      }
    }
  }
  return { totalElements, distilledCount: elements.length, elements }
}
