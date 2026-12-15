import { asciiLower } from '../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import { isHiddenElement } from './hidden.mts'
import type { DistilledElement, DistillResult } from './distill.mts'
import { escapeIdent } from '../uniqueness.mts'
import {
  INTERACTIVE_ROLES,
  INTERACTIVE_TAGS,
  LANDMARK_TAGS,
  readBoundedText,
  readElementLabel,
} from '../text.mts'

const VOLATILE_ID_RE =
  /^(?::r[\da-z]+:|react-|ember\d+|mui-\d+|radix-|headlessui-|[0-9a-f]{8}-[0-9a-f]{4}-)/i

interface ColdStackFrame {
  el: Element
  tag: string
  childIndex: number
  onlyChild: boolean
  uniqueAnchor: string | null
}

function isInteractiveElement(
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

function hasHiddenAncestorDom(el: Element): boolean {
  let cur = el.parentElement
  while (cur) {
    if (isHiddenElement(cur)) {
      return true
    }
    cur = cur.parentElement
  }
  return false
}

function tryDocUniqueId(
  engine: EngineState,
  doc: Document,
  el: Element,
  id: string,
): string | null {
  if (engine.Config.IDS_DUPES === false) {
    return doc.getElementById(id) === el ? '#' + escapeIdent(id) : null
  }
  if ('all' in doc) {
    const allMap = doc.all as unknown as Record<string, unknown>
    return allMap[id] === el ? '#' + escapeIdent(id) : null
  }
  return null
}

function tryFastUniqueId(
  engine: EngineState,
  el: Element,
  scope: EngineContext,
): string | null {
  const id = typeof el.id === 'string' ? el.id : el.getAttribute('id') || ''
  if (!id || VOLATILE_ID_RE.test(id)) {
    return null
  }
  if (scope.nodeType === 9) {
    return tryDocUniqueId(engine, scope as Document, el, id)
  }
  if (scope.nodeType === 1 && el.isConnected && el !== scope) {
    const doc = scope.ownerDocument as Document | null
    return doc ? tryDocUniqueId(engine, doc, el, id) : null
  }
  if (scope.nodeType === 11 || !el.isConnected) {
    const hits = engine.byId(id, scope)
    return hits.length === 1 && hits[0] === el ? '#' + escapeIdent(id) : null
  }
  return null
}

function formatStackSegment(frame: ColdStackFrame): string {
  return frame.onlyChild
    ? frame.tag
    : `${frame.tag}:nth-child(${frame.childIndex})`
}

function synthesizeColdSelector(
  engine: EngineState,
  el: Element,
  scope: EngineContext,
  stack: ColdStackFrame[],
  topIdx: number,
): string {
  const cur = stack[topIdx]!
  const fastId = cur.uniqueAnchor ?? tryFastUniqueId(engine, el, scope)
  if (fastId !== null) {
    cur.uniqueAnchor = fastId
    return fastId
  }
  if (el === scope) {
    return cur.tag
  }
  let anchorIdx = -1
  for (let i = topIdx - 1; i >= 0; i--) {
    const f = stack[i]!
    if (f.el === scope) {
      break
    }
    if (f.uniqueAnchor === null) {
      f.uniqueAnchor = tryFastUniqueId(engine, f.el, scope)
    }
    if (f.uniqueAnchor !== null) {
      anchorIdx = i
      break
    }
  }
  const parts: string[] = []
  if (anchorIdx >= 0) {
    parts[0] = stack[anchorIdx]!.uniqueAnchor!
    for (let i = anchorIdx + 1; i <= topIdx; i++) {
      parts[parts.length] = formatStackSegment(stack[i]!)
    }
    return parts.join(' > ')
  }
  const startIdx = stack[0]!.el === scope ? 1 : 0
  if (scope.nodeType === 1) {
    parts[0] = ':scope'
  }
  for (let i = startIdx; i <= topIdx; i++) {
    parts[parts.length] = formatStackSegment(stack[i]!)
  }
  return parts.join(' > ') || cur.tag
}

function distillColdElement(
  engine: EngineState,
  el: Element,
  tag: string,
  scope: EngineContext,
  stack: ColdStackFrame[],
  topIdx: number,
  interactiveOnly: boolean,
  maxTextLength: number,
): DistilledElement | null {
  const roleAttr = el.getAttribute('role')
  const role = roleAttr ? asciiLower(roleAttr) : null
  const interactive = isInteractiveElement(el, tag, role)
  if (interactiveOnly && !interactive) {
    return null
  }
  if (!interactive && !LANDMARK_TAGS.has(tag) && !role) {
    return null
  }
  return {
    selector: synthesizeColdSelector(engine, el, scope, stack, topIdx),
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

function createColdFrame(el: Element, childIndex: number): ColdStackFrame {
  const onlyChild =
    childIndex === 1 &&
    el.previousElementSibling === null &&
    el.nextElementSibling === null
  return {
    el,
    tag: asciiLower(el.localName || el.nodeName),
    childIndex,
    onlyChild,
    uniqueAnchor: null,
  }
}

function advanceColdSibling(
  stack: ColdStackFrame[],
  scope: EngineContext,
): boolean {
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!
    if (top.el === scope) {
      stack.pop()
      return false
    }
    const next = top.el.nextElementSibling
    if (next !== null) {
      stack[stack.length - 1] = createColdFrame(next, top.childIndex + 1)
      return true
    }
    stack.pop()
  }
  return false
}

function resolveColdStart(scope: EngineContext): Element | null {
  if (scope.nodeType === 1) {
    return scope as Element
  }
  if (scope.nodeType === 9) {
    return (scope as Document).documentElement
  }
  return scope.firstElementChild
}

/**
 * Iterative cold-DOM fast path using `firstElementChild`/`nextElementSibling`
 * without allocating `byTag('*')` or building a full `SoaSnapshot`. Prunes
 * hidden subtrees completely and aborts immediately once `maxElements` is met.
 */
export function distillFromDom(
  engine: EngineState,
  scope: EngineContext,
  interactiveOnly: boolean,
  maxElements: number,
  maxTextLength: number,
  outNodes?: Element[],
): DistillResult {
  const elements: DistilledElement[] = []
  if (
    maxElements <= 0 ||
    (scope.nodeType === 1 && hasHiddenAncestorDom(scope as Element))
  ) {
    return { totalElements: 0, distilledCount: 0, elements }
  }
  const startEl = resolveColdStart(scope)
  if (startEl === null) {
    return { totalElements: 0, distilledCount: 0, elements }
  }

  const stack: ColdStackFrame[] = [createColdFrame(startEl, 1)]
  let visited = 0
  let count = 0

  while (stack.length > 0) {
    const topIdx = stack.length - 1
    const frame = stack[topIdx]!
    const el = frame.el
    visited++

    if (isHiddenElement(el)) {
      if (!advanceColdSibling(stack, scope)) {
        break
      }
      continue
    }

    const item = distillColdElement(
      engine,
      el,
      frame.tag,
      scope,
      stack,
      topIdx,
      interactiveOnly,
      maxTextLength,
    )
    if (item !== null) {
      if (outNodes !== undefined) {
        outNodes[count] = el
      }
      elements[count++] = item
      if (count >= maxElements) {
        break
      }
    }

    const firstChild = el.firstElementChild
    if (firstChild !== null) {
      stack[stack.length] = createColdFrame(firstChild, 1)
    } else if (!advanceColdSibling(stack, scope)) {
      break
    }
  }

  return {
    totalElements: visited,
    distilledCount: count,
    elements,
  }
}
