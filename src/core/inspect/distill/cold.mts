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
  onlyChild: boolean | undefined
  uniqueAnchor: string | null | undefined
}

interface ScannedColdAttrs {
  role: string | null
  href: string | null
  type: string | null
  tabindex: string | null
  contenteditable: string | null
  disabled: boolean
  ariaLabel: string | null
  ariaLabelledBy: string | null
  title: string | null
  alt: string | null
  placeholder: string | null
}

function assignColdAttr(
  out: ScannedColdAttrs,
  name: string,
  val: string,
): void {
  switch (name) {
    case 'role':
      out.role = val ? asciiLower(val) : null
      break
    case 'href':
      out.href = val
      break
    case 'type':
      out.type = val
      break
    case 'tabindex':
      out.tabindex = val
      break
    case 'contenteditable':
      out.contenteditable = val
      break
    case 'disabled':
      out.disabled = true
      break
    case 'aria-disabled':
      if (val === 'true') {
        out.disabled = true
      }
      break
    case 'aria-label':
      out.ariaLabel = val
      break
    case 'aria-labelledby':
      out.ariaLabelledBy = val
      break
    case 'title':
      out.title = val
      break
    case 'alt':
      out.alt = val
      break
    case 'placeholder':
      out.placeholder = val
      break
    default:
      break
  }
}

function scanColdElementAttrs(el: Element): ScannedColdAttrs {
  const out: ScannedColdAttrs = {
    role: null,
    href: null,
    type: null,
    tabindex: null,
    contenteditable: null,
    disabled: false,
    ariaLabel: null,
    ariaLabelledBy: null,
    title: null,
    alt: null,
    placeholder: null,
  }
  const attrs = el.attributes
  if (!attrs) {
    return out
  }
  for (let i = 0, len = attrs.length; i < len; i++) {
    const a = attrs[i]!
    assignColdAttr(out, a.name, a.value)
  }
  return out
}

function isInteractiveScanned(tag: string, a: ScannedColdAttrs): boolean {
  if (INTERACTIVE_TAGS.has(tag)) {
    if (tag === 'a') {
      return a.href !== null
    }
    return tag !== 'input' || asciiLower(a.type || '') !== 'hidden'
  }
  if (a.role && INTERACTIVE_ROLES.has(a.role)) {
    return true
  }
  return (
    (a.tabindex !== null && a.tabindex !== '-1') || a.contenteditable === 'true'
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

function tryConnectedElementId(
  engine: EngineState,
  el: Element,
  scope: EngineContext,
  id: string,
): string | null {
  const rootNode =
    typeof el.getRootNode === 'function'
      ? el.getRootNode()
      : scope.ownerDocument
  if (rootNode && rootNode.nodeType === 9) {
    return tryDocUniqueId(engine, rootNode as Document, el, id)
  }
  const hits = engine.byId(id, scope)
  return hits.length === 1 && hits[0] === el ? '#' + escapeIdent(id) : null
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
    return tryConnectedElementId(engine, el, scope, id)
  }
  if (scope.nodeType === 11 || !el.isConnected) {
    const hits = engine.byId(id, scope)
    return hits.length === 1 && hits[0] === el ? '#' + escapeIdent(id) : null
  }
  return null
}

function formatStackSegment(frame: ColdStackFrame): string {
  if (frame.onlyChild === undefined) {
    frame.onlyChild =
      frame.childIndex === 1 &&
      frame.el.previousElementSibling === null &&
      frame.el.nextElementSibling === null
  }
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
  if (cur.uniqueAnchor === undefined) {
    cur.uniqueAnchor = tryFastUniqueId(engine, el, scope)
  }
  if (cur.uniqueAnchor !== null) {
    return cur.uniqueAnchor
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
    if (f.uniqueAnchor === undefined) {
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

function resolveColdLabel(el: Element, a: ScannedColdAttrs): string | null {
  if (a.ariaLabel !== null && a.ariaLabel.trim()) {
    return a.ariaLabel.trim()
  }
  if (a.ariaLabelledBy !== null) {
    return readElementLabel(el)
  }
  if (a.alt !== null && a.alt.trim()) {
    return a.alt.trim()
  }
  if (a.title !== null && a.title.trim()) {
    return a.title.trim()
  }
  if (a.placeholder !== null && a.placeholder.trim()) {
    return a.placeholder.trim()
  }
  return null
}

const EMPTY_SCANNED_ATTRS: ScannedColdAttrs = {
  role: null,
  href: null,
  type: null,
  tabindex: null,
  contenteditable: null,
  disabled: false,
  ariaLabel: null,
  ariaLabelledBy: null,
  title: null,
  alt: null,
  placeholder: null,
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
  const hasAttrs = !el.hasAttributes || el.hasAttributes()
  const attrs = hasAttrs ? scanColdElementAttrs(el) : EMPTY_SCANNED_ATTRS
  const interactive = isInteractiveScanned(tag, attrs)
  if (
    (interactiveOnly && !interactive) ||
    (!interactive && !LANDMARK_TAGS.has(tag) && !attrs.role)
  ) {
    return null
  }
  return {
    selector: synthesizeColdSelector(engine, el, scope, stack, topIdx),
    tag,
    role: attrs.role,
    label: hasAttrs ? resolveColdLabel(el, attrs) : null,
    text: readBoundedText(el, maxTextLength),
    interactive,
    disabled: attrs.disabled,
    href: tag === 'a' || tag === 'area' || tag === 'link' ? attrs.href : null,
    type: tag === 'input' || tag === 'button' ? attrs.type : null,
  }
}

function createColdFrame(el: Element, childIndex: number): ColdStackFrame {
  return {
    el,
    tag: asciiLower(el.localName || el.nodeName),
    childIndex,
    onlyChild: undefined,
    uniqueAnchor: undefined,
  }
}

function resetColdFrame(
  frame: ColdStackFrame,
  el: Element,
  childIndex: number,
): void {
  frame.el = el
  frame.tag = asciiLower(el.localName || el.nodeName)
  frame.childIndex = childIndex
  frame.onlyChild = undefined
  frame.uniqueAnchor = undefined
}

function advanceColdSibling(
  stack: ColdStackFrame[],
  scope: EngineContext,
  visitedRef: { value: number },
): boolean {
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!
    if (top.el === scope) {
      stack.pop()
      return false
    }
    let next = top.el.nextElementSibling
    let childIndex = top.childIndex + 1
    while (next !== null) {
      if (isHiddenElement(next)) {
        visitedRef.value++
        next = next.nextElementSibling
        childIndex++
        continue
      }
      resetColdFrame(top, next, childIndex)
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

function findFirstVisibleStart(
  startEl: Element,
  scope: EngineContext,
  visitedRef: { value: number },
): ColdStackFrame | null {
  let cur: Element | null = startEl
  let childIdx = 1
  while (cur !== null && isHiddenElement(cur)) {
    visitedRef.value++
    if (cur === scope) {
      return null
    }
    cur = cur.nextElementSibling
    childIdx++
  }
  return cur !== null ? createColdFrame(cur, childIdx) : null
}

function pushFirstVisibleChild(
  el: Element,
  stack: ColdStackFrame[],
  visitedRef: { value: number },
): boolean {
  let child = el.firstElementChild
  let childIdx = 1
  while (child !== null && isHiddenElement(child)) {
    visitedRef.value++
    child = child.nextElementSibling
    childIdx++
  }
  if (child === null) {
    return false
  }
  stack[stack.length] = createColdFrame(child, childIdx)
  return true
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

  const visitedRef = { value: 0 }
  const firstFrame = findFirstVisibleStart(startEl, scope, visitedRef)
  if (firstFrame === null) {
    return { totalElements: visitedRef.value, distilledCount: 0, elements }
  }

  const stack: ColdStackFrame[] = [firstFrame]
  let count = 0

  while (stack.length > 0) {
    const topIdx = stack.length - 1
    const frame = stack[topIdx]!
    const el = frame.el
    visitedRef.value++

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

    if (
      !pushFirstVisibleChild(el, stack, visitedRef) &&
      !advanceColdSibling(stack, scope, visitedRef)
    ) {
      break
    }
  }

  return {
    totalElements: visitedRef.value,
    distilledCount: count,
    elements,
  }
}
