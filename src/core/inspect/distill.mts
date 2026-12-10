import {
  asciiLower,
  getNodeDense,
  getOrBuildSoaSnapshot,
} from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { minimalSelectorOnSnap } from './minimal.mts'

export interface DistilledElement {
  selector: string
  tag: string
  role: string | null
  label: string | null
  text: string
  interactive: boolean
  disabled: boolean
  href: string | null
  type: string | null
}

export interface DistillOptions {
  /**
   * Only include interactive controls (buttons, links, inputs, ARIA widgets).
   */
  interactiveOnly?: boolean
  /**
   * Maximum elements to return (default: 200).
   */
  maxElements?: number
  /**
   * Maximum characters of text snippet per element (default: 80).
   */
  maxTextLength?: number
}

export interface DistillResult {
  totalElements: number
  distilledCount: number
  elements: DistilledElement[]
}

const INTERACTIVE_TAGS = new Set([
  'a',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  'details',
])

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'textbox',
  'combobox',
  'listbox',
  'menuitem',
  'option',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
])

const LANDMARK_TAGS = new Set([
  'main',
  'nav',
  'header',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'dialog',
])

function isHiddenElement(el: Element): boolean {
  if (el.hasAttribute('hidden')) {
    return true
  }
  if (el.getAttribute('aria-hidden') === 'true') {
    return true
  }
  const style = el.getAttribute('style')
  if (style && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) {
    return true
  }
  return false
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
    if (
      tag === 'input' &&
      asciiLower(el.getAttribute('type') || '') === 'hidden'
    ) {
      return false
    }
    return true
  }
  if (role && INTERACTIVE_ROLES.has(role)) {
    return true
  }
  const tabIndex = el.getAttribute('tabindex')
  if (tabIndex !== null && tabIndex !== '-1') {
    return true
  }
  return el.getAttribute('contenteditable') === 'true'
}

function pushChildrenReversed(stack: Node[], node: Node): void {
  const base = stack.length
  let c = node.firstChild
  while (c) {
    stack[stack.length] = c
    c = c.nextSibling
  }
  for (let l = base, r = stack.length - 1; l < r; l++, r--) {
    const tmp = stack[l]!
    stack[l] = stack[r]!
    stack[r] = tmp
  }
}

function appendCollapsedText(
  state: { out: string; pendingSpace: boolean },
  raw: string,
  targetLen: number,
): void {
  for (let i = 0, len = raw.length; i < len; i++) {
    if (state.out.length >= targetLen) {
      return
    }
    const c = raw.charCodeAt(i)
    if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) {
      if (state.out.length > 0) {
        state.pendingSpace = true
      }
      continue
    }
    if (state.pendingSpace) {
      state.out += ' '
      state.pendingSpace = false
      if (state.out.length >= targetLen) {
        return
      }
    }
    state.out += raw.charAt(i)
  }
}

/**
 * Collects collapsed visible text up to `maxLen` characters via an early-abort
 * depth-first walk so large landmark containers (`<main>`, `<nav>`, `<form>`)
 * never serialize megabytes of `el.textContent`.
 */
function readBoundedText(el: Element, maxLen: number): string {
  if (maxLen <= 0) {
    return ''
  }
  const targetLen = maxLen + 1
  const state = { out: '', pendingSpace: false }
  const stack: Node[] = []
  pushChildrenReversed(stack, el)

  while (stack.length > 0 && state.out.length < targetLen) {
    const node = stack.pop()!
    if (node.nodeType === 3) {
      appendCollapsedText(state, node.nodeValue || '', targetLen)
    } else if (node.nodeType === 1) {
      pushChildrenReversed(stack, node)
    }
  }
  if (state.out.length <= maxLen) {
    return state.out
  }
  return state.out.slice(0, Math.max(0, maxLen - 1)) + '…'
}

const LABEL_ATTRS = ['aria-label', 'placeholder', 'title', 'alt'] as const

function readElementLabel(el: Element): string | null {
  for (let i = 0, len = LABEL_ATTRS.length; i < len; i++) {
    const val = el.getAttribute(LABEL_ATTRS[i]!)
    if (val) {
      return val
    }
  }
  return null
}

function distillSingleElement(
  engine: EngineState,
  el: Element,
  scope: EngineContext,
  snap: SoaSnapshot | undefined,
  scopeStart: number,
  scopeEnd: number,
  denseIdx: number,
  interactiveOnly: boolean,
  maxTextLength: number,
): DistilledElement | null {
  const tag = asciiLower(el.localName)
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
    selector: minimalSelectorOnSnap(
      engine,
      el,
      scope,
      snap,
      scopeStart,
      scopeEnd,
      denseIdx,
      true,
    ),
    tag,
    role,
    label: readElementLabel(el),
    text: readBoundedText(el, maxTextLength),
    interactive,
    disabled:
      el.hasAttribute('disabled') ||
      el.getAttribute('aria-disabled') === 'true',
    href: el.getAttribute('href'),
    type: el.getAttribute('type'),
  }
}

function distillFromSnap(
  engine: EngineState,
  snap: SoaSnapshot,
  scope: EngineContext,
  scopeDense: number,
  interactiveOnly: boolean,
  maxElements: number,
  maxTextLength: number,
): DistillResult {
  const { nodes, subtreeEnd } = snap
  const elements: DistilledElement[] = []
  let start = 0
  let end = nodes.length
  let selectorScopeStart = 0
  if (scopeDense >= 0) {
    start = scopeDense
    selectorScopeStart = scopeDense + 1
    end = subtreeEnd[scopeDense]!
  }
  for (let i = start; i < end; i++) {
    if (elements.length >= maxElements) {
      break
    }
    const el = nodes[i]!
    if (isHiddenElement(el)) {
      i = subtreeEnd[i]! - 1
      continue
    }
    const item = distillSingleElement(
      engine,
      el,
      scope,
      snap,
      selectorScopeStart,
      end,
      i,
      interactiveOnly,
      maxTextLength,
    )
    if (item) {
      elements[elements.length] = item
    }
  }
  return {
    totalElements: end - start,
    distilledCount: elements.length,
    elements,
  }
}

function distillFromDom(
  engine: EngineState,
  scope: EngineContext,
  interactiveOnly: boolean,
  maxElements: number,
  maxTextLength: number,
): DistillResult {
  const elements: DistilledElement[] = []
  const nodes = Array.from(engine.byTag('*', scope))
  for (let i = 0, len = nodes.length; i < len; i++) {
    if (elements.length >= maxElements) {
      break
    }
    const el = nodes[i]!
    if (isHiddenElement(el)) {
      continue
    }
    const item = distillSingleElement(
      engine,
      el,
      scope,
      undefined,
      0,
      0x7fffffff,
      -1,
      interactiveOnly,
      maxTextLength,
    )
    if (item) {
      elements[elements.length] = item
    }
  }
  return {
    totalElements: nodes.length,
    distilledCount: elements.length,
    elements,
  }
}

function resolveDistillSnap(
  engine: EngineState,
  scope: EngineContext,
): { snap: SoaSnapshot; scopeDense: number } | null {
  if (scope.nodeType !== 9 && scope.nodeType !== 1) {
    return null
  }
  const doc =
    scope.nodeType === 9
      ? (scope as Document)
      : scope.ownerDocument || engine.doc
  const snap = doc ? getOrBuildSoaSnapshot(engine, doc) : undefined
  if (!snap) {
    return null
  }
  if (scope.nodeType === 9) {
    return { snap, scopeDense: -1 }
  }
  const sd = getNodeDense(snap, scope as Element)
  return sd !== undefined ? { snap, scopeDense: sd } : null
}

/**
 * Distills a DOM subtree into a compact, token-efficient list of visible
 * interactive and landmark elements with synthesized unique `minimalSelector()`
 * handles for AI agents and WebMCP tools.
 */
export function distillDom(
  engine: EngineState,
  context?: EngineContext | null,
  options?: DistillOptions,
): DistillResult {
  const scope: EngineContext = context || engine.doc
  const interactiveOnly = options?.interactiveOnly ?? false
  const maxElements = options?.maxElements ?? 200
  const maxTextLength = options?.maxTextLength ?? 80
  const resolved = resolveDistillSnap(engine, scope)
  return resolved
    ? distillFromSnap(
        engine,
        resolved.snap,
        scope,
        resolved.scopeDense,
        interactiveOnly,
        maxElements,
        maxTextLength,
      )
    : distillFromDom(engine, scope, interactiveOnly, maxElements, maxTextLength)
}
