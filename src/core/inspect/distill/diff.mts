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
import {
  isFormTag,
  MAX_DIRTY_RECORDS,
  pollActiveFormChanges,
  saveEpoch,
  tryDirtySlotUpdate,
} from './dirty.mts'
import type {
  DistillDiffSession,
  DistillEpochState,
  StoredRefEntry,
} from './dirty.mts'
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

function recordObserverBatch(
  session: DistillDiffSession,
  records: MutationRecord[],
): void {
  if (records.length === 0) {
    return
  }
  session.obsVer++
  if (session.obsDirtyOverflow) {
    return
  }
  if (session.obsDirty.length + records.length > MAX_DIRTY_RECORDS) {
    session.obsDirtyOverflow = true
    session.obsDirty.length = 0
    return
  }
  for (let i = 0, len = records.length; i < len; i++) {
    const rec = records[i]!
    if (rec.type === 'characterData') {
      session.obsDirty[session.obsDirty.length] = {
        kind: 1,
        target: rec.target,
        attrName: null,
      }
    } else if (rec.type === 'attributes') {
      session.obsDirty[session.obsDirty.length] = {
        kind: 2,
        target: rec.target,
        attrName: rec.attributeName,
      }
    } else {
      session.obsDirtyOverflow = true
      session.obsDirty.length = 0
      return
    }
  }
}

function syncDiffObserver(
  engine: EngineState,
  scope: EngineContext,
  session: DistillDiffSession,
  hooksActive: boolean,
): void {
  if (hooksActive) {
    if (session.observer !== null) {
      session.observer.disconnect()
      session.observer = null
      session.obsDirty.length = 0
      session.obsDirtyOverflow = false
    }
    return
  }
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
      recordObserverBatch(session, records)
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
  hooksActive: boolean,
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
      obsDirtyOverflow: false,
      obsDirty: [],
      elemToRef: new WeakMap<Element, string>(),
      epochs: new Map<string, DistillEpochState>(),
    }
    sessionsByScope.set(scope, session)
  }
  syncDiffObserver(engine, scope, session, hooksActive)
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

function isDomUnchanged(
  session: DistillDiffSession,
  prev: DistillEpochState,
  hooksActive: boolean,
  hookVer: number,
): boolean {
  if (hooksActive) {
    return hookVer === prev.hookVer
  }
  if (session.observer !== null) {
    const recs = session.observer.takeRecords()
    if (recs.length > 0) {
      recordObserverBatch(session, recs)
    }
    return session.obsVer === prev.obsVer
  }
  return false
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
  alreadyDrainedObs: boolean,
) {
  if (!alreadyDrainedObs && session.observer !== null) {
    const recs = session.observer.takeRecords()
    if (recs.length > 0) {
      recordObserverBatch(session, recs)
    }
  }
  session.obsDirty.length = 0
  session.obsDirtyOverflow = false
  const outNodes: Element[] = []
  const distilled = distillDomWithNodes(engine, scope, opts, false, outNodes)
  const entries = new Map<string, StoredRefEntry>()
  const formEntries: StoredRefEntry[] = []
  const currentItems: DistilledElementRef[] = []
  for (let i = 0, len = distilled.elements.length; i < len; i++) {
    const el = outNodes[i]!
    const refItem = buildRefItem(session, el, distilled.elements[i]!)
    currentItems[i] = refItem
    const entry: StoredRefEntry = { el, item: refItem }
    entries.set(refItem.ref, entry)
    if (isFormTag(refItem.tag)) {
      formEntries[formEntries.length] = entry
    }
  }
  return {
    totalElements: distilled.totalElements,
    entries,
    formEntries,
    currentItems,
  }
}

/**
 * Incrementally diffs visible interactive and landmark elements against a
 * previous epoch `cursor`, preserving stable `e1`/`e2` element refs, polling
 * live form `.value`/`.checked` state, performing O(K) dirty-slot updates on
 * localized text/attribute edits, and falling back to a `fullReset` when churn
 * exceeds `fullResetThreshold` (default 60%).
 */
export function distillDiffDom(
  engine: EngineState,
  cursor?: string | null,
  context?: EngineContext | null,
  options?: DistillDiffOptions,
): DistillDiffResult {
  const scope: EngineContext = context || engine.doc
  const opts = normalizeDiffOptions(options)
  const root = resolveScopeRoot(engine, scope)
  const hooksActive = Boolean(
    engine.Config['DOM_HOOKS'] && isDomHooksActive(root),
  )
  const session = getOrCreateSession(engine, scope, hooksActive)
  const hookVer = hooksActive ? getDomHookVersion() : -1
  const prev = cursor ? session.epochs.get(cursor) : undefined
  const sameOptions = matchesEpochOptions(prev, opts)

  let drainedObs = false
  if (sameOptions) {
    if (isDomUnchanged(session, prev, hooksActive, hookVer)) {
      return pollActiveFormChanges(session, prev, hookVer)
    }
    drainedObs = !hooksActive && session.observer !== null
    const dirtyResult = tryDirtySlotUpdate(
      session,
      prev,
      scope,
      hooksActive,
      hookVer,
      opts.resetThreshold,
    )
    if (dirtyResult !== null) {
      return dirtyResult
    }
  }

  const { totalElements, entries, formEntries, currentItems } =
    captureCurrentEntries(engine, scope, session, opts, drainedObs)
  const epoch = ++session.lastEpoch
  const nextCursor = `d${epoch}`
  saveEpoch(session, {
    cursor: nextCursor,
    epoch,
    interactiveOnly: opts.interactiveOnly,
    maxElements: opts.maxElements,
    maxTextLength: opts.maxTextLength,
    hookVer: hooksActive ? getDomHookVersion() : -1,
    obsVer: session.obsVer,
    totalElements,
    entries,
    formEntries,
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
