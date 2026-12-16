import { asciiLower } from '../../cache/soa/snapshot.mts'
import type { SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import type { DistilledElement, DistillResult } from './distill.mts'
import { minimalSelectorOnSnap } from '../minimal.mts'
import { buildTagKindTables, readBoundedText } from '../text.mts'
import {
  isScannedInteractive,
  resolveScannedLabel,
  scanAttr,
  scanElementAttrsFast,
} from './attrs.mts'
import { isHiddenElement } from './hidden.mts'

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

function nextEulerPreorder(
  snap: SoaSnapshot,
  cur: number,
  stopSlot: number,
  descend: boolean,
): number {
  if (descend) {
    const fc = snap.firstChildIdx[cur]!
    if (fc >= 0) {
      return fc
    }
  }
  if (cur === stopSlot) {
    return -1
  }
  let node = cur
  let next = snap.nextSiblingIdx[node]!
  while (next < 0) {
    const p = snap.parentIdx[node]!
    if (p < 0 || p === stopSlot) {
      return -1
    }
    node = p
    next = snap.nextSiblingIdx[node]!
  }
  return next
}

function resolveEulerScopeStart(snap: SoaSnapshot, scopeDense: number): number {
  return scopeDense >= 0 ? scopeDense : snap.firstRootChild
}

function resolveEulerStopSlot(
  snap: SoaSnapshot,
  scopeDense: number,
  startSlot: number,
): number {
  return scopeDense < 0 && snap.isShadowRoot ? -1 : startSlot
}

function countEulerSubtree(
  snap: SoaSnapshot,
  scopeDense: number,
  startSlot: number,
  stopSlot: number,
): number {
  if (scopeDense < 0) {
    return snap.liveCount
  }
  let count = 0
  let cur = startSlot
  while (cur >= 0) {
    count++
    cur = nextEulerPreorder(snap, cur, stopSlot, true)
  }
  return count
}

function copyHandleNodes(
  handles: SkeletonHandle[],
  nodes: Element[],
  outNodes: Element[] | undefined,
): void {
  if (outNodes === undefined) {
    return
  }
  for (let i = 0, len = handles.length; i < len; i++) {
    outNodes[i] = nodes[handles[i]!.denseIdx]!
  }
}

function runSnapDistillLoop(
  passCtx: DistillPassCtx,
  start: number,
  end: number,
  stopSlot: number,
  maxElements: number,
): { eulerExactTotal: number } {
  const { snap, handles } = passCtx
  const { nodes, subtreeEnd } = snap
  if (snap.isDenseOrdered) {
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
    return { eulerExactTotal: -1 }
  }
  let cur = start
  let visited = 0
  let skippedHidden = false
  while (cur >= 0 && handles.length < maxElements) {
    visited++
    if (scanElementAttrsFast(nodes[cur]!)) {
      skippedHidden = true
      cur = nextEulerPreorder(snap, cur, stopSlot, false)
      continue
    }
    tryAppendDistilledNode(passCtx, cur)
    cur = nextEulerPreorder(snap, cur, stopSlot, true)
  }
  return { eulerExactTotal: cur < 0 && !skippedHidden ? visited : -1 }
}

function resolveSnapBounds(snap: SoaSnapshot, scopeDense: number) {
  const isDense = snap.isDenseOrdered
  const start = isDense
    ? Math.max(0, scopeDense)
    : resolveEulerScopeStart(snap, scopeDense)
  const stopSlot = isDense ? -1 : resolveEulerStopSlot(snap, scopeDense, start)
  const end =
    isDense && scopeDense >= 0
      ? snap.subtreeEnd[scopeDense]!
      : snap.nodes.length
  const totalElements = isDense
    ? end - start
    : scopeDense < 0
      ? snap.liveCount
      : -1
  return { start, stopSlot, end, totalElements }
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
  outNodes?: Element[],
): DistillResult {
  const { nodes, parentIdx } = snap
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
    copyHandleNodes(cached.handles, nodes, outNodes)
    return materializeCachedDistill(
      cached,
      nodes,
      maxTextLength,
      domHooksActive,
      readonlyView,
    )
  }

  const bounds = resolveSnapBounds(snap, scopeDense)
  const { start, stopSlot, end } = bounds
  let totalElements = bounds.totalElements
  const handles: SkeletonHandle[] = []
  const elements: DistilledElement[] = []

  if (
    maxElements > 0 &&
    (scopeDense < 0 || !hasHiddenAncestorAbove(nodes, parentIdx, scopeDense))
  ) {
    const { tagKind, tagNames } = buildTagKindTables(snap)
    const loopRes = runSnapDistillLoop(
      {
        engine,
        snap,
        scope,
        selectorScopeStart: scopeDense >= 0 ? scopeDense + 1 : 0,
        end,
        tagKind,
        tagNames,
        interactiveOnly,
        maxTextLength,
        handles,
        elements,
      },
      start,
      end,
      stopSlot,
      maxElements,
    )
    if (totalElements < 0) {
      totalElements =
        loopRes.eulerExactTotal >= 0
          ? loopRes.eulerExactTotal
          : countEulerSubtree(snap, scopeDense, start, stopSlot)
    }
  } else if (totalElements < 0) {
    totalElements = countEulerSubtree(snap, scopeDense, start, stopSlot)
  }

  copyHandleNodes(handles, nodes, outNodes)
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
