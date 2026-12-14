import { isDomHooksActive } from '../../cache/soa/dom-hooks.mts'
import { getDomHookVersion } from '../../cache/soa/hook-ring.mts'
import { compactEulerToDense } from '../../cache/soa/euler/euler.mts'
import {
  asciiLower,
  getNodeDense,
  getOrBuildSoaSnapshot,
  isShadowRoot,
} from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import { distillFromSnap, isHiddenElement } from './snap.mts'
import { minimalSelectorOnSnap } from '../minimal.mts'
import {
  INTERACTIVE_ROLES,
  INTERACTIVE_TAGS,
  LANDMARK_TAGS,
  readBoundedText,
  readElementLabel,
} from '../text.mts'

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
  /**
   * When true, returns a cached readonly view without allocating fresh element
   * descriptor objects when the DOM is unchanged under `DOM_HOOKS`.
   */
  readonly?: boolean
}

export interface DistillResult {
  totalElements: number
  distilledCount: number
  elements: DistilledElement[]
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

function distillSingleElement(
  engine: EngineState,
  el: Element,
  scope: EngineContext,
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
      undefined,
      0,
      0x7fffffff,
      -1,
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

function distillFromDom(
  engine: EngineState,
  scope: EngineContext,
  interactiveOnly: boolean,
  maxElements: number,
  maxTextLength: number,
): DistillResult {
  const elements: DistilledElement[] = []
  const nodes = Array.from(engine.byTag('*', scope))
  let count = 0
  for (let i = 0, len = nodes.length; i < len; i++) {
    if (count >= maxElements) {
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
      interactiveOnly,
      maxTextLength,
    )
    if (item) {
      elements[count++] = item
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
): { snap: SoaSnapshot; scopeDense: number; domHooksActive: boolean } | null {
  const isShadow = isShadowRoot(scope)
  if (scope.nodeType !== 9 && scope.nodeType !== 1 && !isShadow) {
    return null
  }
  const root =
    scope.nodeType === 9 || isShadow
      ? (scope as Document | ShadowRoot)
      : scope.ownerDocument || engine.doc
  const snap = root ? getOrBuildSoaSnapshot(engine, root) : undefined
  if (!snap) {
    return null
  }
  if (!snap.isDenseOrdered) {
    compactEulerToDense(snap)
  }
  const domHooksActive = Boolean(
    engine.Config['DOM_HOOKS'] && isDomHooksActive(root),
  )
  if (scope.nodeType === 9 || isShadow) {
    return { snap, scopeDense: -1, domHooksActive }
  }
  const sd = getNodeDense(snap, scope as Element)
  return sd !== undefined ? { snap, scopeDense: sd, domHooksActive } : null
}

let cachedDistillVer = -1
let cachedDistillScope: EngineContext | null = null
let cachedDistillInteractive = false
let cachedDistillMax = 0
let cachedDistillMaxText = 0
let cachedDistillResult: DistillResult | null = null

/**
 * Distills a DOM subtree into a compact, token-efficient list of visible
 * interactive and landmark elements with synthesized unique `minimalSelector()`
 * handles for AI agents and WebMCP tools.
 */
function tryGetCachedDistill(
  engine: EngineState,
  scope: EngineContext,
  interactiveOnly: boolean,
  maxElements: number,
  maxTextLength: number,
  readonlyView: boolean,
): DistillResult | null {
  if (!readonlyView || !engine.Config['DOM_HOOKS']) {
    return null
  }
  const ver = getDomHookVersion()
  if (
    ver !== -1 &&
    ver === cachedDistillVer &&
    scope === cachedDistillScope &&
    interactiveOnly === cachedDistillInteractive &&
    maxElements === cachedDistillMax &&
    maxTextLength === cachedDistillMaxText
  ) {
    return cachedDistillResult
  }
  return null
}

function saveCachedDistill(
  scope: EngineContext,
  interactiveOnly: boolean,
  maxElements: number,
  maxTextLength: number,
  result: DistillResult,
): void {
  const ver = getDomHookVersion()
  if (ver !== -1) {
    cachedDistillVer = ver
    cachedDistillScope = scope
    cachedDistillInteractive = interactiveOnly
    cachedDistillMax = maxElements
    cachedDistillMaxText = maxTextLength
    cachedDistillResult = result
  }
}

export function distillDom(
  engine: EngineState,
  context?: EngineContext | null,
  options?: DistillOptions,
  forceReadonly?: boolean,
): DistillResult {
  const scope: EngineContext = context || engine.doc
  const interactiveOnly =
    options !== undefined && options.interactiveOnly === true
  const maxElements =
    options !== undefined && options.maxElements !== undefined
      ? options.maxElements
      : 200
  const maxTextLength =
    options !== undefined && options.maxTextLength !== undefined
      ? options.maxTextLength
      : 80
  const readonlyView =
    forceReadonly === true ||
    (options !== undefined && options.readonly === true)
  const cached = tryGetCachedDistill(
    engine,
    scope,
    interactiveOnly,
    maxElements,
    maxTextLength,
    readonlyView,
  )
  if (cached !== null) {
    return cached
  }
  const resolved = resolveDistillSnap(engine, scope)
  const result = resolved
    ? distillFromSnap(
        engine,
        resolved.snap,
        scope,
        resolved.scopeDense,
        interactiveOnly,
        maxElements,
        maxTextLength,
        resolved.domHooksActive,
        readonlyView,
      )
    : distillFromDom(engine, scope, interactiveOnly, maxElements, maxTextLength)
  if (readonlyView && resolved?.domHooksActive) {
    saveCachedDistill(
      scope,
      interactiveOnly,
      maxElements,
      maxTextLength,
      result,
    )
  }
  return result
}
