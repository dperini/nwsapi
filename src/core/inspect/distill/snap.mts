import { getAttrIndex } from '../../cache/soa/attr.mts'
import type { AttrIndex } from '../../cache/soa/attr.mts'
import { getTagBucket } from '../../cache/soa/buckets.mts'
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

const HIDDEN_STYLE_RE = /display\s*:\s*none|visibility\s*:\s*hidden/i

export function isHiddenElement(el: Element): boolean {
  if (el.hasAttributes && !el.hasAttributes()) {
    return false
  }
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') {
    return true
  }
  const style = el.getAttribute('style')
  return Boolean(style && HIDDEN_STYLE_RE.test(style))
}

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

// Reusable stamp-guarded hidden memo: 0=unknown, 1=visible, 2=hidden
let hiddenStampBuf = new Uint32Array(256)
let hiddenValBuf = new Uint8Array(256)
let hiddenStampCur = 0

function nextHiddenMemo(minLen: number): number {
  if (hiddenStampBuf.length < minLen) {
    const cap = Math.max(minLen, hiddenStampBuf.length * 2)
    hiddenStampBuf = new Uint32Array(cap)
    hiddenValBuf = new Uint8Array(cap)
    hiddenStampCur = 1
    return 1
  }
  hiddenStampCur = (hiddenStampCur + 1) >>> 0
  if (hiddenStampCur === 0) {
    hiddenStampBuf.fill(0)
    hiddenStampCur = 1
  }
  return hiddenStampCur
}

function isHiddenOrAncestorHidden(
  nodes: Element[],
  parentIdx: Int32Array,
  d: number,
  start: number,
  stamp: number,
): boolean {
  let cur = d
  let hidden = false
  let stopAt = -1
  while (cur >= start) {
    if (hiddenStampBuf[cur] === stamp) {
      hidden = hiddenValBuf[cur] === 2
      stopAt = cur
      break
    }
    if (isHiddenElement(nodes[cur]!)) {
      hidden = true
      stopAt = cur
      hiddenStampBuf[cur] = stamp
      hiddenValBuf[cur] = 2
      break
    }
    cur = parentIdx[cur]!
  }
  const flag = hidden ? 2 : 1
  for (let p = d; p >= start && p !== stopAt; p = parentIdx[p]!) {
    hiddenStampBuf[p] = stamp
    hiddenValBuf[p] = flag
  }
  return hidden
}

function readAttrMaybeCached(
  snap: SoaSnapshot,
  el: Element,
  i: number,
  name: string,
): string | null {
  const idx = snap.attrIndex?.get(name)
  if (idx !== undefined) {
    if (idx.presence[i] !== 1) {
      return null
    }
    if (idx.valuesByDense !== null) {
      return idx.valuesByDense[i] ?? null
    }
  }
  return el.getAttribute(name)
}

function readLabelSparse(
  snap: SoaSnapshot,
  el: Element,
  i: number,
  kind: number,
  tag: string,
): string | null {
  const ariaLabel = readAttrMaybeCached(snap, el, i, 'aria-label')
  if (ariaLabel) {
    return ariaLabel
  }
  if (kind === 3 || tag === 'textarea') {
    const placeholder = readAttrMaybeCached(snap, el, i, 'placeholder')
    if (placeholder) {
      return placeholder
    }
  }
  const title = readAttrMaybeCached(snap, el, i, 'title')
  if (title) {
    return title
  }
  if (tag === 'img' || tag === 'area' || kind === 3) {
    const alt = readAttrMaybeCached(snap, el, i, 'alt')
    if (alt) {
      return alt
    }
  }
  return null
}

function checkInteractiveSparse(
  snap: SoaSnapshot,
  el: Element,
  kind: number,
  role: string | null,
  i: number,
  tabIdx: AttrIndex,
  ceIdx: AttrIndex,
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
  if (tabIdx.presence[i] === 1) {
    const tabIndex = readAttrMaybeCached(snap, el, i, 'tabindex')
    if (tabIndex !== null && tabIndex !== '-1') {
      return true
    }
  }
  return (
    ceIdx.presence[i] === 1 &&
    readAttrMaybeCached(snap, el, i, 'contenteditable') === 'true'
  )
}

function appendBucketRange(
  bucket: Int32Array | undefined,
  start: number,
  end: number,
  out: number[],
): void {
  if (!bucket || bucket.length === 0) {
    return
  }
  let lo = 0
  let hi = bucket.length
  if (start > 0) {
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (bucket[mid]! < start) {
        lo = mid + 1
      } else {
        hi = mid
      }
    }
  }
  for (let i = lo, len = bucket.length; i < len; i++) {
    const d = bucket[i]!
    if (d >= end) {
      break
    }
    out[out.length] = d
  }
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

function collectDistillCandidates(
  snap: SoaSnapshot,
  tagKind: Uint8Array,
  roleIdx: AttrIndex,
  tabIdx: AttrIndex,
  ceIdx: AttrIndex,
  start: number,
  end: number,
  interactiveOnly: boolean,
): number[] {
  const candidates: number[] = []
  for (let tid = 1, tLen = tagKind.length; tid < tLen; tid++) {
    const k = tagKind[tid]!
    if (k > 0 && (!interactiveOnly || k !== 4)) {
      appendBucketRange(getTagBucket(snap, tid), start, end, candidates)
    }
  }
  appendBucketRange(roleIdx.dense, start, end, candidates)
  appendBucketRange(tabIdx.dense, start, end, candidates)
  appendBucketRange(ceIdx.dense, start, end, candidates)
  if (candidates.length > 1) {
    candidates.sort((a, b) => a - b)
  }
  return candidates
}

interface DistillItemCtx {
  engine: EngineState
  snap: SoaSnapshot
  scope: EngineContext
  selectorScopeStart: number
  end: number
  tagKind: Uint8Array
  tagNames: string[]
  roleIdx: AttrIndex
  tabIdx: AttrIndex
  ceIdx: AttrIndex
  interactiveOnly: boolean
  maxTextLength: number
}

function tryBuildSkeletonHandle(
  ctx: DistillItemCtx,
  i: number,
): SkeletonHandle | null {
  const { snap, tagKind, tagNames, roleIdx, tabIdx, ceIdx } = ctx
  const el = snap.nodes[i]!
  const tid = snap.tagId[i]!
  const kind = tagKind[tid]!
  const tag = tagNames[tid]!
  const roleAttr =
    roleIdx.presence[i] === 1 ? readAttrMaybeCached(snap, el, i, 'role') : null
  const role = roleAttr ? asciiLower(roleAttr) : null
  const href =
    kind === 2 || tag === 'area' || tag === 'link'
      ? readAttrMaybeCached(snap, el, i, 'href')
      : null
  const type =
    kind === 3 || tag === 'button'
      ? readAttrMaybeCached(snap, el, i, 'type')
      : null
  const interactive = checkInteractiveSparse(
    snap,
    el,
    kind,
    role,
    i,
    tabIdx,
    ceIdx,
    href,
    type,
  )
  if (
    (ctx.interactiveOnly && !interactive) ||
    (!interactive && kind !== 4 && !role)
  ) {
    return null
  }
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
  const disabled =
    readAttrMaybeCached(snap, el, i, 'disabled') !== null ||
    readAttrMaybeCached(snap, el, i, 'aria-disabled') === 'true'
  return {
    denseIdx: i,
    selector,
    tag,
    role,
    label: readLabelSparse(snap, el, i, kind, tag),
    text: readBoundedText(el, ctx.maxTextLength),
    interactive,
    disabled,
    href,
    type,
  }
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
  const { tagKind, tagNames } = buildTagKindTables(snap)
  const roleIdx = getAttrIndex(engine, snap, 'role')
  const tabIdx = getAttrIndex(engine, snap, 'tabindex')
  const ceIdx = getAttrIndex(engine, snap, 'contenteditable')

  const candidates = collectDistillCandidates(
    snap,
    tagKind,
    roleIdx,
    tabIdx,
    ceIdx,
    start,
    end,
    interactiveOnly,
  )

  const ctx: DistillItemCtx = {
    engine,
    snap,
    scope,
    selectorScopeStart,
    end,
    tagKind,
    tagNames,
    roleIdx,
    tabIdx,
    ceIdx,
    interactiveOnly,
    maxTextLength,
  }
  const stamp = nextHiddenMemo(nodes.length)
  const handles: SkeletonHandle[] = []
  const elements: DistilledElement[] = []
  let prevD = -1
  for (let c = 0, cLen = candidates.length; c < cLen; c++) {
    if (handles.length >= maxElements) {
      break
    }
    const i = candidates[c]!
    if (i === prevD) {
      continue
    }
    prevD = i
    if (isHiddenOrAncestorHidden(nodes, parentIdx, i, start, stamp)) {
      continue
    }
    const h = tryBuildSkeletonHandle(ctx, i)
    if (h !== null) {
      handles[handles.length] = h
      elements[elements.length] = {
        selector: h.selector,
        tag: h.tag,
        role: h.role,
        label: h.label,
        text: h.text,
        interactive: h.interactive,
        disabled: h.disabled,
        href: h.href,
        type: h.type,
      }
    }
  }

  const totalElements = end - start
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
