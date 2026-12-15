import { isDomHooksActive } from '../../cache/soa/dom-hooks.mts'
import { getDomHookVersion } from '../../cache/soa/hook-ring.mts'
import { resolveObserverCtor } from '../../cache/soa/root.mts'
import { isShadowRoot } from '../../cache/soa/snapshot.mts'
import type { SoaRoot } from '../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import {
  buildFullResetResult,
  computeSparseUpdate,
  readFormChecked,
  readFormValue,
} from './delta.mts'
import type {
  DistillDiffResult,
  DistillDiffUpdate,
  DistilledElementRef,
} from './delta.mts'
import { distillDomWithNodes } from './distill.mts'
import type { DistilledElement, DistillOptions } from './distill.mts'

export type { DistillDiffResult, DistillDiffUpdate, DistilledElementRef }

export interface DistillDiffOptions extends DistillOptions {
  /**
   * Fraction of changed elements (`0..1`) above which a full reset snapshot is
   * returned instead of an incremental diff (default: `0.6`).
   */
  fullResetThreshold?: number
}

interface StoredRefEntry {
  el: Element
  item: DistilledElementRef
}

interface DistillEpochState {
  cursor: string
  epoch: number
  interactiveOnly: boolean
  maxElements: number
  maxTextLength: number
  hookVer: number
  obsVer: number
  totalElements: number
  entries: Map<string, StoredRefEntry>
}

interface DistillDiffSession {
  nextRefId: number
  lastEpoch: number
  obsVer: number
  observer: MutationObserver | null
  elemToRef: WeakMap<Element, string>
  epochs: Map<string, DistillEpochState>
}

const MAX_SAVED_EPOCHS = 8
const DEFAULT_RESET_THRESHOLD = 0.6

let sessionsByScope: WeakMap<EngineContext, DistillDiffSession> | null = null

function resolveScopeRoot(
  engine: EngineState,
  scope: EngineContext,
): SoaRoot | null {
  if (scope.nodeType === 9 || isShadowRoot(scope)) {
    return scope as SoaRoot
  }
  if (scope.nodeType === 1) {
    return (scope.ownerDocument || engine.doc) as SoaRoot
  }
  return null
}

function attachDiffObserver(
  engine: EngineState,
  scope: EngineContext,
  session: DistillDiffSession,
): void {
  if (session.observer !== null) {
    return
  }
  const root = resolveScopeRoot(engine, scope)
  const ObserverCtor = root ? resolveObserverCtor(root) : null
  if (!ObserverCtor) {
    return
  }
  try {
    const observer = new ObserverCtor(records => {
      if (records.length > 0) {
        session.obsVer++
      }
    })
    observer.observe(scope, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    })
    session.observer = observer
  } catch {
    session.observer = null
  }
}

function getOrCreateSession(
  engine: EngineState,
  scope: EngineContext,
): DistillDiffSession {
  if (sessionsByScope === null) {
    sessionsByScope = new WeakMap<EngineContext, DistillDiffSession>()
  }
  let session = sessionsByScope.get(scope)
  if (!session) {
    session = {
      nextRefId: 1,
      lastEpoch: 0,
      obsVer: 1,
      observer: null,
      elemToRef: new WeakMap<Element, string>(),
      epochs: new Map<string, DistillEpochState>(),
    }
    sessionsByScope.set(scope, session)
  }
  attachDiffObserver(engine, scope, session)
  return session
}

function assignStableRef(session: DistillDiffSession, el: Element): string {
  const existing = session.elemToRef.get(el)
  if (existing !== undefined) {
    return existing
  }
  const ref = `e${session.nextRefId++}`
  session.elemToRef.set(el, ref)
  return ref
}

function buildRefItem(
  session: DistillDiffSession,
  el: Element,
  base: DistilledElement,
): DistilledElementRef {
  const item: DistilledElementRef = {
    ref: assignStableRef(session, el),
    selector: base.selector,
    tag: base.tag,
    role: base.role,
    label: base.label,
    text: base.text,
    interactive: base.interactive,
    disabled: base.disabled,
    href: base.href,
    type: base.type,
  }
  const val = readFormValue(el, base.tag)
  if (val !== undefined) {
    item.value = val
  }
  const checked = readFormChecked(el, base.tag, base.type)
  if (checked !== undefined) {
    item.checked = checked
  }
  return item
}

function saveEpoch(
  session: DistillDiffSession,
  state: DistillEpochState,
): void {
  session.epochs.set(state.cursor, state)
  if (session.epochs.size > MAX_SAVED_EPOCHS) {
    const oldest = session.epochs.keys().next().value
    if (oldest !== undefined) {
      session.epochs.delete(oldest)
    }
  }
}

function pollActiveFormChanges(
  session: DistillDiffSession,
  prev: DistillEpochState,
  hookVer: number,
): DistillDiffResult {
  const updated: DistillDiffUpdate[] = []
  let nextEntries: Map<string, StoredRefEntry> | null = null
  prev.entries.forEach((entry, ref) => {
    const { el, item } = entry
    const val = readFormValue(el, item.tag)
    const checked = readFormChecked(el, item.tag, item.type)
    const valChanged = val !== undefined && val !== item.value
    const chkChanged = checked !== undefined && checked !== item.checked
    if (!valChanged && !chkChanged) {
      return
    }
    if (nextEntries === null) {
      nextEntries = new Map(prev.entries)
    }
    const nextItem: DistilledElementRef = { ...item }
    const patch: DistillDiffUpdate = { ref }
    if (valChanged) {
      nextItem.value = val
      patch.value = val
    }
    if (chkChanged) {
      nextItem.checked = checked
      patch.checked = checked
    }
    nextEntries.set(ref, { el, item: nextItem })
    updated[updated.length] = patch
  })
  if (updated.length === 0 || nextEntries === null) {
    return {
      cursor: prev.cursor,
      epoch: prev.epoch,
      fullReset: false,
      totalElements: prev.totalElements,
      distilledCount: prev.entries.size,
      added: [],
      removed: [],
      updated: [],
    }
  }
  const epoch = ++session.lastEpoch
  const cursor = `d${epoch}`
  saveEpoch(session, {
    ...prev,
    cursor,
    epoch,
    hookVer,
    obsVer: session.obsVer,
    entries: nextEntries,
  })
  return {
    cursor,
    epoch,
    fullReset: false,
    totalElements: prev.totalElements,
    distilledCount: prev.entries.size,
    added: [],
    removed: [],
    updated,
  }
}

function isDomUnchanged(
  engine: EngineState,
  scope: EngineContext,
  session: DistillDiffSession,
  prev: DistillEpochState,
  hookVer: number,
): boolean {
  if (session.observer !== null) {
    if (session.observer.takeRecords().length > 0) {
      session.obsVer++
    }
    if (session.obsVer === prev.obsVer) {
      const root = resolveScopeRoot(engine, scope)
      return !engine.Config['DOM_HOOKS'] || !isDomHooksActive(root)
        ? true
        : hookVer === prev.hookVer
    }
    return false
  }
  const root = resolveScopeRoot(engine, scope)
  return Boolean(
    engine.Config['DOM_HOOKS'] &&
    isDomHooksActive(root) &&
    hookVer === prev.hookVer,
  )
}

function buildIncrementalDiffResult(
  prev: DistillEpochState,
  entries: Map<string, StoredRefEntry>,
  currentItems: DistilledElementRef[],
  nextCursor: string,
  epoch: number,
  totalElements: number,
  resetThreshold: number,
): DistillDiffResult {
  const added: DistilledElementRef[] = []
  const removed: string[] = []
  const updated: DistillDiffUpdate[] = []
  for (let i = 0, len = currentItems.length; i < len; i++) {
    const item = currentItems[i]!
    const oldEntry = prev.entries.get(item.ref)
    if (oldEntry === undefined) {
      added[added.length] = item
    } else {
      const patch = computeSparseUpdate(oldEntry.item, item)
      if (patch !== null) {
        updated[updated.length] = patch
      }
    }
  }
  prev.entries.forEach((_, ref) => {
    if (!entries.has(ref)) {
      removed[removed.length] = ref
    }
  })
  const denom = Math.max(prev.entries.size, currentItems.length, 1)
  if (
    prev.entries.size > 0 &&
    (added.length + removed.length + updated.length) / denom > resetThreshold
  ) {
    return buildFullResetResult(nextCursor, epoch, totalElements, currentItems)
  }
  return {
    cursor: nextCursor,
    epoch,
    fullReset: false,
    totalElements,
    distilledCount: currentItems.length,
    added,
    removed,
    updated,
  }
}

function normalizeDiffOptions(options?: DistillDiffOptions) {
  return {
    interactiveOnly: options?.interactiveOnly === true,
    maxElements: options?.maxElements ?? 200,
    maxTextLength: options?.maxTextLength ?? 80,
    resetThreshold: options?.fullResetThreshold ?? DEFAULT_RESET_THRESHOLD,
  }
}

function matchesEpochOptions(
  prev: DistillEpochState | undefined,
  opts: ReturnType<typeof normalizeDiffOptions>,
): prev is DistillEpochState {
  return (
    prev !== undefined &&
    prev.interactiveOnly === opts.interactiveOnly &&
    prev.maxElements === opts.maxElements &&
    prev.maxTextLength === opts.maxTextLength
  )
}

function captureCurrentEntries(
  engine: EngineState,
  scope: EngineContext,
  session: DistillDiffSession,
  opts: ReturnType<typeof normalizeDiffOptions>,
) {
  if (session.observer !== null && session.observer.takeRecords().length > 0) {
    session.obsVer++
  }
  const outNodes: Element[] = []
  const distilled = distillDomWithNodes(engine, scope, opts, false, outNodes)
  const entries = new Map<string, StoredRefEntry>()
  const currentItems: DistilledElementRef[] = []
  for (let i = 0, len = distilled.elements.length; i < len; i++) {
    const el = outNodes[i]!
    const refItem = buildRefItem(session, el, distilled.elements[i]!)
    currentItems[i] = refItem
    entries.set(refItem.ref, { el, item: refItem })
  }
  return { totalElements: distilled.totalElements, entries, currentItems }
}

/**
 * Incrementally diffs visible interactive and landmark elements against a
 * previous epoch `cursor`, preserving stable `e1`/`e2` element refs, polling
 * live form `.value`/`.checked` state, and falling back to a `fullReset` when
 * churn exceeds `fullResetThreshold` (default 60%).
 */
export function distillDiffDom(
  engine: EngineState,
  cursor?: string | null,
  context?: EngineContext | null,
  options?: DistillDiffOptions,
): DistillDiffResult {
  const scope: EngineContext = context || engine.doc
  const opts = normalizeDiffOptions(options)
  const session = getOrCreateSession(engine, scope)
  const hookVer = getDomHookVersion()
  const prev = cursor ? session.epochs.get(cursor) : undefined
  const sameOptions = matchesEpochOptions(prev, opts)

  if (sameOptions && isDomUnchanged(engine, scope, session, prev, hookVer)) {
    return pollActiveFormChanges(session, prev, hookVer)
  }

  const { totalElements, entries, currentItems } = captureCurrentEntries(
    engine,
    scope,
    session,
    opts,
  )
  const epoch = ++session.lastEpoch
  const nextCursor = `d${epoch}`
  saveEpoch(session, {
    cursor: nextCursor,
    epoch,
    interactiveOnly: opts.interactiveOnly,
    maxElements: opts.maxElements,
    maxTextLength: opts.maxTextLength,
    hookVer: getDomHookVersion(),
    obsVer: session.obsVer,
    totalElements,
    entries,
  })
  if (!sameOptions) {
    return buildFullResetResult(nextCursor, epoch, totalElements, currentItems)
  }
  return buildIncrementalDiffResult(
    prev,
    entries,
    currentItems,
    nextCursor,
    epoch,
    totalElements,
    opts.resetThreshold,
  )
}
