import { getAttrIndex } from '../cache/soa/attr.mts'
import type { AttrIndex } from '../cache/soa/attr.mts'
import {
  asciiLower,
  getNodeDense,
  getOrBuildSoaSnapshot,
} from '../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import {
  buildTagKindTables,
  INTERACTIVE_ROLES,
  INTERACTIVE_TAGS,
  LANDMARK_TAGS,
  readBoundedText,
  readElementLabel,
  readElementLabelFromSnap,
} from './text.mts'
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

const HIDDEN_STYLE_RE = /display\s*:\s*none|visibility\s*:\s*hidden/i

function isHiddenElement(el: Element): boolean {
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') {
    return true
  }
  const style = el.getAttribute('style')
  return Boolean(style && HIDDEN_STYLE_RE.test(style))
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

interface SnapAttrPres {
  hidden: Uint8Array
  ariaHidden: Uint8Array
  style: Uint8Array
  role: Uint8Array
  tab: Uint8Array
  ce: Uint8Array
  disabled: Uint8Array
  ariaDisabled: Uint8Array
  href: Uint8Array
  type: Uint8Array
  ariaLabel: Uint8Array
  placeholder: Uint8Array
  title: Uint8Array
  alt: Uint8Array
  checkHidden: boolean
}

function loadSnapAttrPres(
  engine: EngineState,
  snap: SoaSnapshot,
): SnapAttrPres {
  const hiddenIdx: AttrIndex = getAttrIndex(engine, snap, 'hidden')
  const ariaHiddenIdx: AttrIndex = getAttrIndex(engine, snap, 'aria-hidden')
  const styleIdx: AttrIndex = getAttrIndex(engine, snap, 'style')
  const roleIdx: AttrIndex = getAttrIndex(engine, snap, 'role')
  const tabIdx: AttrIndex = getAttrIndex(engine, snap, 'tabindex')
  const ceIdx: AttrIndex = getAttrIndex(engine, snap, 'contenteditable')
  const disabledIdx: AttrIndex = getAttrIndex(engine, snap, 'disabled')
  const ariaDisabledIdx: AttrIndex = getAttrIndex(engine, snap, 'aria-disabled')
  const hrefIdx: AttrIndex = getAttrIndex(engine, snap, 'href')
  const typeIdx: AttrIndex = getAttrIndex(engine, snap, 'type')
  const ariaLabelIdx: AttrIndex = getAttrIndex(engine, snap, 'aria-label')
  const placeholderIdx: AttrIndex = getAttrIndex(engine, snap, 'placeholder')
  const titleIdx: AttrIndex = getAttrIndex(engine, snap, 'title')
  const altIdx: AttrIndex = getAttrIndex(engine, snap, 'alt')
  return {
    hidden: hiddenIdx.presence,
    ariaHidden: ariaHiddenIdx.presence,
    style: styleIdx.presence,
    role: roleIdx.presence,
    tab: tabIdx.presence,
    ce: ceIdx.presence,
    disabled: disabledIdx.presence,
    ariaDisabled: ariaDisabledIdx.presence,
    href: hrefIdx.presence,
    type: typeIdx.presence,
    ariaLabel: ariaLabelIdx.presence,
    placeholder: placeholderIdx.presence,
    title: titleIdx.presence,
    alt: altIdx.presence,
    checkHidden:
      hiddenIdx.dense.length > 0 ||
      ariaHiddenIdx.dense.length > 0 ||
      styleIdx.dense.length > 0,
  }
}

function isHiddenAt(el: Element, i: number, pres: SnapAttrPres): boolean {
  if (pres.hidden[i] === 1) {
    return true
  }
  if (pres.ariaHidden[i] === 1 && el.getAttribute('aria-hidden') === 'true') {
    return true
  }
  if (pres.style[i] === 1) {
    const style = el.getAttribute('style')
    return Boolean(style && HIDDEN_STYLE_RE.test(style))
  }
  return false
}

function checkInteractiveFlag(
  el: Element,
  kind: number,
  role: string | null,
  i: number,
  pres: SnapAttrPres,
  href: string | null,
  type: string | null,
): boolean {
  if (kind === 1) {
    return true
  }
  if (kind === 2) {
    return href !== null
  }
  if (kind === 3) {
    return asciiLower(type || '') !== 'hidden'
  }
  if (role !== null && INTERACTIVE_ROLES.has(role)) {
    return true
  }
  if (pres.tab[i] === 1) {
    const tabIndex = el.getAttribute('tabindex')
    if (tabIndex !== null && tabIndex !== '-1') {
      return true
    }
  }
  return pres.ce[i] === 1 && el.getAttribute('contenteditable') === 'true'
}

function distillCandidateFromSnap(
  engine: EngineState,
  el: Element,
  tag: string,
  kind: number,
  i: number,
  scope: EngineContext,
  snap: SoaSnapshot,
  scopeStart: number,
  scopeEnd: number,
  interactiveOnly: boolean,
  maxTextLength: number,
  pres: SnapAttrPres,
  tagNames: string[],
): DistilledElement | null {
  const roleAttr = pres.role[i] === 1 ? el.getAttribute('role') : null
  const role = roleAttr ? asciiLower(roleAttr) : null
  const href = pres.href[i] === 1 ? el.getAttribute('href') : null
  const type = pres.type[i] === 1 ? el.getAttribute('type') : null
  const interactive = checkInteractiveFlag(el, kind, role, i, pres, href, type)
  if (
    (interactiveOnly && !interactive) ||
    (!interactive && kind !== 4 && !role)
  ) {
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
      i,
      true,
      tagNames,
    ),
    tag,
    role,
    label: readElementLabelFromSnap(
      el,
      i,
      pres.ariaLabel,
      pres.placeholder,
      pres.title,
      pres.alt,
    ),
    text: readBoundedText(el, maxTextLength),
    interactive,
    disabled:
      pres.disabled[i] === 1 ||
      (pres.ariaDisabled[i] === 1 &&
        el.getAttribute('aria-disabled') === 'true'),
    href,
    type,
  }
}

function shouldSkipSnapNode(
  kind: number,
  i: number,
  interactiveOnly: boolean,
  pres: SnapAttrPres,
): boolean {
  return (
    (kind === 0 || (interactiveOnly && kind === 4)) &&
    pres.role[i] === 0 &&
    pres.tab[i] === 0 &&
    pres.ce[i] === 0
  )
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
  const { nodes, subtreeEnd, tagId } = snap
  const elements: DistilledElement[] = []
  const start = scopeDense >= 0 ? scopeDense : 0
  const selectorScopeStart = scopeDense >= 0 ? scopeDense + 1 : 0
  const end = scopeDense >= 0 ? subtreeEnd[scopeDense]! : nodes.length
  const { tagKind, tagNames } = buildTagKindTables(snap)
  const pres = loadSnapAttrPres(engine, snap)

  let count = 0
  for (let i = start; i < end; i++) {
    if (count >= maxElements) {
      break
    }
    if (pres.checkHidden && isHiddenAt(nodes[i]!, i, pres)) {
      i = subtreeEnd[i]! - 1
      continue
    }
    const tid = tagId[i]!
    const kind = tagKind[tid]!
    if (shouldSkipSnapNode(kind, i, interactiveOnly, pres)) {
      continue
    }
    const item = distillCandidateFromSnap(
      engine,
      nodes[i]!,
      tagNames[tid]!,
      kind,
      i,
      scope,
      snap,
      selectorScopeStart,
      end,
      interactiveOnly,
      maxTextLength,
      pres,
      tagNames,
    )
    if (item) {
      elements[count++] = item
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
