import { asciiLower, getOrBuildSoaSnapshot } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { minimalSelector } from './minimal.mts'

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

function compactText(raw: string | null, maxLen: number): string {
  if (!raw) {
    return ''
  }
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxLen) {
    return collapsed
  }
  return collapsed.slice(0, Math.max(0, maxLen - 1)) + '…'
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
  interactiveOnly: boolean,
  maxTextLength: number,
): DistilledElement | null {
  if (scope.nodeType === 1 && el !== scope && !scope.contains(el)) {
    return null
  }
  if (isHiddenElement(el)) {
    return null
  }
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
    selector: minimalSelector(engine, el, scope, { stable: true }),
    tag,
    role,
    label: readElementLabel(el),
    text: compactText(el.textContent, maxTextLength),
    interactive,
    disabled:
      el.hasAttribute('disabled') ||
      el.getAttribute('aria-disabled') === 'true',
    href: el.getAttribute('href'),
    type: el.getAttribute('type'),
  }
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
  const doc =
    scope.nodeType === 9
      ? (scope as Document)
      : scope.ownerDocument || engine.doc
  const snap = doc ? getOrBuildSoaSnapshot(engine, doc) : undefined
  const nodes = snap ? snap.nodes : Array.from(engine.byTag('*', scope))
  const elements: DistilledElement[] = []

  for (let i = 0, len = nodes.length; i < len; i++) {
    if (elements.length >= maxElements) {
      break
    }
    const item = distillSingleElement(
      engine,
      nodes[i]!,
      scope,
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
