import { asciiLower } from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import type { DistilledElement, DistillResult } from './distill.mts'
import { minimalSelectorOnSnap } from '../minimal.mts'
import {
  buildTagKindTables,
  INTERACTIVE_ROLES,
  readBoundedText,
} from '../text.mts'
import { HIDDEN_STYLE_RE, isHiddenElement } from './hidden.mts'

export { isHiddenElement }

interface SkeletonHandle {
  denseIdx: number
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

interface DistillSkeletonCache {
  gen: number
  scopeDense: number
  interactiveOnly: boolean
  maxElements: number
  maxTextLength: number
  textValid: boolean
  totalElements: number
  handles: SkeletonHandle[]
  readonlyResult: DistillResult | null
}

const scanAttr = {
  hidden: false,
  role: null as string | null,
  tabindex: null as string | null,
  contenteditable: null as string | null,
  href: null as string | null,
  type: null as string | null,
  disabled: false,
  ariaLabel: null as string | null,
  placeholder: null as string | null,
  title: null as string | null,
  alt: null as string | null,
}

function resetScanAttr(): void {
  scanAttr.hidden = false
  scanAttr.role = null
  scanAttr.tabindex = null
  scanAttr.contenteditable = null
  scanAttr.href = null
  scanAttr.type = null
  scanAttr.disabled = false
  scanAttr.ariaLabel = null
  scanAttr.placeholder = null
  scanAttr.title = null
  scanAttr.alt = null
}

function recordSemanticAttr(name: string, value: string): void {
  if (name === 'role') {
    scanAttr.role = value
  } else if (name === 'tabindex') {
    scanAttr.tabindex = value
  } else if (name === 'contenteditable') {
    scanAttr.contenteditable = value
  } else if (name === 'href') {
    scanAttr.href = value
  } else if (name === 'type') {
    scanAttr.type = value
  } else if (
    name === 'disabled' ||
    (name === 'aria-disabled' && value === 'true')
  ) {
    scanAttr.disabled = true
  } else if (name === 'aria-label') {
    scanAttr.ariaLabel = value
  } else if (name === 'placeholder') {
    scanAttr.placeholder = value
  } else if (name === 'title') {
    scanAttr.title = value
  } else if (name === 'alt') {
    scanAttr.alt = value
  }
}

function recordAttrField(name: string, value: string): boolean {
  if (name === 'hidden') {
    scanAttr.hidden = true
    return true
  }
  if (name === 'aria-hidden') {
    if (value === 'true') {
      scanAttr.hidden = true
      return true
    }
    return false
  }
  if (name === 'style') {
    if (value && HIDDEN_STYLE_RE.test(value)) {
      scanAttr.hidden = true
      return true
    }
    return false
  }
  recordSemanticAttr(name, value)
  return false
}

function scanElementAttrsFast(el: Element): boolean {
  resetScanAttr()
  const attrs = el.attributes
  if (!attrs) {
    if (isHiddenElement(el)) {
      scanAttr.hidden = true
      return true
    }
    scanAttr.role = el.getAttribute('role')
    scanAttr.tabindex = el.getAttribute('tabindex')
    scanAttr.contenteditable = el.getAttribute('contenteditable')
    scanAttr.href = el.getAttribute('href')
    scanAttr.type = el.getAttribute('type')
    scanAttr.disabled =
      el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'
    scanAttr.ariaLabel = el.getAttribute('aria-label')
    scanAttr.placeholder = el.getAttribute('placeholder')
    scanAttr.title = el.getAttribute('title')
    scanAttr.alt = el.getAttribute('alt')
    return false
  }
  for (let a = 0, len = attrs.length; a < len; a++) {
    const attr = attrs[a]!
    if (recordAttrField(attr.name, attr.value)) {
      return true
    }
  }
  return false
}

function hasHiddenAncestorAbove(
  nodes: Element[],
  parentIdx: Int32Array,
  scopeDense: number,
): boolean {
  let cur = parentIdx[scopeDense]!
  while (cur >= 0) {
    if (isHiddenElement(nodes[cur]!)) {
      return true
    }
    cur = parentIdx[cur]!
  }
  return false
}

function resolveScannedLabel(kind: number, tag: string): string | null {
  if (scanAttr.ariaLabel) {
    return scanAttr.ariaLabel
  }
  if ((kind === 3 || tag === 'textarea') && scanAttr.placeholder) {
    return scanAttr.placeholder
  }
  if (scanAttr.title) {
    return scanAttr.title
  }
  if ((tag === 'img' || tag === 'area' || kind === 3) && scanAttr.alt) {
    return scanAttr.alt
  }
  return null
}

function isScannedInteractive(kind: number, role: string | null): boolean {
  if (kind === 1) {
    return true
  }
  if (kind === 2) {
    return scanAttr.href !== null
  }
  if (kind === 3) {
    return asciiLower(scanAttr.type || '') !== 'hidden'
  }
  if (role !== null && INTERACTIVE_ROLES.has(role)) {
    return true
  }
  return (
    (scanAttr.tabindex !== null && scanAttr.tabindex !== '-1') ||
    scanAttr.contenteditable === 'true'
  )
}

function materializeCachedDistill(
  cached: DistillSkeletonCache,
  nodes: Element[],
  maxTextLength: number,
  domHooksActive: boolean,
  readonlyView: boolean,
): DistillResult {
  const handles = cached.handles
  const hLen = handles.length
  const reuseText =
    cached.textValid && domHooksActive && cached.maxTextLength === maxTextLength
  if (readonlyView && reuseText && cached.readonlyResult !== null) {
    return cached.readonlyResult
  }
  const elements: DistilledElement[] = []
  for (let i = 0; i < hLen; i++) {
    const h = handles[i]!
    elements[i] = {
      selector: h.selector,
      tag: h.tag,
      role: h.role,
      label: h.label,
      text: reuseText
        ? h.text
        : readBoundedText(nodes[h.denseIdx]!, maxTextLength),
      interactive: h.interactive,
      disabled: h.disabled,
      href: h.href,
      type: h.type,
    }
  }
  const res: DistillResult = {
    totalElements: cached.totalElements,
    distilledCount: hLen,
    elements,
  }
  if (readonlyView && reuseText) {
    cached.readonlyResult = res
  }
  return res
}

function isCachedDistillValid(
  cached: DistillSkeletonCache | null,
  gen: number,
  scopeDense: number,
  interactiveOnly: boolean,
  maxElements: number,
): cached is DistillSkeletonCache {
  return (
    cached !== null &&
    cached.gen === gen &&
    cached.scopeDense === scopeDense &&
    cached.interactiveOnly === interactiveOnly &&
    cached.maxElements === maxElements
  )
}

interface DistillPassCtx {
  engine: EngineState
  snap: SoaSnapshot
  scope: EngineContext
  selectorScopeStart: number
  end: number
  tagKind: Uint8Array
  tagNames: string[]
  interactiveOnly: boolean
  maxTextLength: number
  handles: SkeletonHandle[]
  elements: DistilledElement[]
}

function tryAppendDistilledNode(ctx: DistillPassCtx, i: number): void {
  const { snap, tagKind, tagNames } = ctx
  const tid = snap.tagId[i]!
  const kind = tagKind[tid]!
  const role = scanAttr.role ? asciiLower(scanAttr.role) : null
  const interactive = isScannedInteractive(kind, role)
  if (
    (ctx.interactiveOnly && !interactive) ||
    (!interactive && kind !== 4 && !role)
  ) {
    return
  }
  const el = snap.nodes[i]!
  const tag = tagNames[tid]!
  const href =
    kind === 2 || tag === 'area' || tag === 'link' ? scanAttr.href : null
  const type = kind === 3 || tag === 'button' ? scanAttr.type : null
  const label = resolveScannedLabel(kind, tag)
  const disabled = scanAttr.disabled
  const selector = minimalSelectorOnSnap(
    ctx.engine,
    el,
    ctx.scope,
    snap,
    ctx.selectorScopeStart,
    ctx.end,
    i,
    true,
    tagNames,
  )
  const text = readBoundedText(el, ctx.maxTextLength)
  ctx.handles[ctx.handles.length] = {
    denseIdx: i,
    selector,
    tag,
    role,
    label,
    text,
    interactive,
    disabled,
    href,
    type,
  }
  ctx.elements[ctx.elements.length] = {
    selector,
    tag,
    role,
    label,
    text,
    interactive,
    disabled,
    href,
    type,
  }
}

export function distillFromSnap(
  engine: EngineState,
  snap: SoaSnapshot,
  scope: EngineContext,
  scopeDense: number,
  interactiveOnly: boolean,
  maxElements: number,
  maxTextLength: number,
  domHooksActive: boolean,
  readonlyView = false,
): DistillResult {
  const { nodes, subtreeEnd, parentIdx } = snap
  const cached = snap._distillCache as DistillSkeletonCache | null
  if (
    isCachedDistillValid(
      cached,
      snap.generation,
      scopeDense,
      interactiveOnly,
      maxElements,
    )
  ) {
    return materializeCachedDistill(
      cached,
      nodes,
      maxTextLength,
      domHooksActive,
      readonlyView,
    )
  }

  const start = scopeDense >= 0 ? scopeDense : 0
  const selectorScopeStart = scopeDense >= 0 ? scopeDense + 1 : 0
  const end = scopeDense >= 0 ? subtreeEnd[scopeDense]! : nodes.length
  const totalElements = end - start
  const handles: SkeletonHandle[] = []
  const elements: DistilledElement[] = []

  if (
    maxElements > 0 &&
    (scopeDense < 0 || !hasHiddenAncestorAbove(nodes, parentIdx, scopeDense))
  ) {
    const { tagKind, tagNames } = buildTagKindTables(snap)
    const passCtx: DistillPassCtx = {
      engine,
      snap,
      scope,
      selectorScopeStart,
      end,
      tagKind,
      tagNames,
      interactiveOnly,
      maxTextLength,
      handles,
      elements,
    }
    for (let i = start; i < end;) {
      if (handles.length >= maxElements) {
        break
      }
      if (scanElementAttrsFast(nodes[i]!)) {
        i = subtreeEnd[i]!
        continue
      }
      tryAppendDistilledNode(passCtx, i)
      i++
    }
  }

  const result: DistillResult = {
    totalElements,
    distilledCount: elements.length,
    elements,
  }
  snap._distillCache = {
    gen: snap.generation,
    scopeDense,
    interactiveOnly,
    maxElements,
    maxTextLength,
    textValid: domHooksActive,
    totalElements,
    handles,
    readonlyResult: readonlyView && domHooksActive ? result : null,
  } satisfies DistillSkeletonCache
  return result
}
