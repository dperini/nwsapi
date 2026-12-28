import {
  HOOK_OP_ATTR,
  HOOK_OP_ATTR_VAL,
  HOOK_OP_TEXT,
  inspectHookRingRange,
} from '../../cache/soa/hook-ring.mts'
import { asciiLower } from '../../cache/soa/snapshot.mts'
import type { EngineContext } from '../../state/types.mts'
import { AI_TEST_ATTR_NAMES } from '../ai-constants.generated.mts'
import { readBoundedText, readElementLabel } from '../text.mts'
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

export interface StoredRefEntry {
  el: Element
  item: DistilledElementRef
}

export interface DistillEpochState {
  cursor: string
  epoch: number
  interactiveOnly: boolean
  maxElements: number
  maxTextLength: number
  hookVer: number
  obsVer: number
  totalElements: number
  entries: Map<string, StoredRefEntry>
  formEntries: StoredRefEntry[]
}

export interface PendingObsDirty {
  kind: 1 | 2
  target: Node | null
  attrName: string | null
}

export interface DistillDiffSession {
  nextRefId: number
  lastEpoch: number
  obsVer: number
  observer: MutationObserver | null
  obsDirtyOverflow: boolean
  obsDirty: PendingObsDirty[]
  elemToRef: WeakMap<Element, string>
  epochs: Map<string, DistillEpochState>
}

export const MAX_SAVED_EPOCHS = 8
export const MAX_DIRTY_RECORDS = 32

const STRUCTURAL_OR_SELECTOR_ATTRS = new Set<string>(
  [
    'hidden',
    'style',
    'aria-hidden',
    'role',
    'tabindex',
    'contenteditable',
    'href',
    'type',
    'id',
    'class',
    'name',
  ].concat(AI_TEST_ATTR_NAMES),
)

const ringOpsScratch: number[] = []
const ringTargetsScratch: Array<Node | null> = []
const ringArgsScratch: Array<Node | string | null> = []

export function isFormTag(tag: string): boolean {
  return tag === 'input' || tag === 'textarea' || tag === 'select'
}

export function cloneRefItem(item: DistilledElementRef): DistilledElementRef {
  const copy: DistilledElementRef = {
    ref: item.ref,
    selector: item.selector,
    tag: item.tag,
    role: item.role,
    label: item.label,
    text: item.text,
    interactive: item.interactive,
    disabled: item.disabled,
    href: item.href,
    type: item.type,
  }
  if (item.value !== undefined) {
    copy.value = item.value
  }
  if (item.checked !== undefined) {
    copy.checked = item.checked
  }
  return copy
}

export function saveEpoch(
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

function buildFormEntriesFromMap(
  entries: Map<string, StoredRefEntry>,
): StoredRefEntry[] {
  const out: StoredRefEntry[] = []
  entries.forEach(entry => {
    if (isFormTag(entry.item.tag)) {
      out[out.length] = entry
    }
  })
  return out
}

function unchangedDiffResult(prev: DistillEpochState): DistillDiffResult {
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

export function pollActiveFormChanges(
  session: DistillDiffSession,
  prev: DistillEpochState,
  hookVer: number,
): DistillDiffResult {
  const formList = prev.formEntries
  const fLen = formList.length
  if (fLen === 0) {
    return unchangedDiffResult(prev)
  }
  const updated: DistillDiffUpdate[] = []
  let nextEntries: Map<string, StoredRefEntry> | null = null
  let nextForms: StoredRefEntry[] | null = null
  for (let i = 0; i < fLen; i++) {
    const entry = formList[i]!
    const { el, item } = entry
    const val = readFormValue(el, item.tag)
    const checked = readFormChecked(el, item.tag, item.type)
    const valChanged = val !== undefined && val !== item.value
    const chkChanged = checked !== undefined && checked !== item.checked
    if (!valChanged && !chkChanged) {
      continue
    }
    if (nextEntries === null) {
      nextEntries = new Map(prev.entries)
      nextForms = formList.slice()
    }
    const nextItem = cloneRefItem(item)
    const patch: DistillDiffUpdate = { ref: item.ref }
    if (valChanged) {
      nextItem.value = val
      patch.value = val
    }
    if (chkChanged) {
      nextItem.checked = checked
      patch.checked = checked
    }
    const nextEntry: StoredRefEntry = { el, item: nextItem }
    nextEntries.set(item.ref, nextEntry)
    nextForms![i] = nextEntry
    updated[updated.length] = patch
  }
  if (updated.length === 0 || nextEntries === null || nextForms === null) {
    return unchangedDiffResult(prev)
  }
  const epoch = ++session.lastEpoch
  const cursor = `d${epoch}`
  saveEpoch(session, {
    cursor,
    epoch,
    interactiveOnly: prev.interactiveOnly,
    maxElements: prev.maxElements,
    maxTextLength: prev.maxTextLength,
    hookVer,
    obsVer: session.obsVer,
    totalElements: prev.totalElements,
    entries: nextEntries,
    formEntries: nextForms,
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

function collectDirtyRefsForText(
  session: DistillDiffSession,
  prev: DistillEpochState,
  scope: EngineContext,
  target: Node | null,
  dirtyRefs: Set<string>,
): void {
  let cur: Element | null =
    target === null
      ? null
      : target.nodeType === 1
        ? (target as Element)
        : target.parentElement
  while (cur !== null) {
    const ref = session.elemToRef.get(cur)
    if (ref !== undefined && prev.entries.has(ref)) {
      dirtyRefs.add(ref)
    }
    if (cur === scope) {
      break
    }
    cur = cur.parentElement
  }
}

function isSemanticDirtyAttr(lower: string): boolean {
  return (
    lower === 'disabled' ||
    lower === 'aria-disabled' ||
    lower === 'aria-label' ||
    lower === 'placeholder' ||
    lower === 'title' ||
    lower === 'alt'
  )
}

function collectDirtyRefsForAttr(
  session: DistillDiffSession,
  prev: DistillEpochState,
  target: Node | null,
  attrName: string | null,
  dirtyRefs: Set<string>,
): boolean {
  if (!target || target.nodeType !== 1 || !attrName) {
    return false
  }
  const lower = asciiLower(attrName)
  if (STRUCTURAL_OR_SELECTOR_ATTRS.has(lower)) {
    return false
  }
  const ref = session.elemToRef.get(target as Element)
  if (ref === undefined) {
    return true
  }
  const entry = prev.entries.get(ref)
  if (entry === undefined) {
    return true
  }
  if (entry.item.selector.includes(lower)) {
    return false
  }
  if (isSemanticDirtyAttr(lower)) {
    dirtyRefs.add(ref)
    return true
  }
  return true
}

function collectDirtyRefsFromHooks(
  session: DistillDiffSession,
  prev: DistillEpochState,
  scope: EngineContext,
  hookVer: number,
  dirtyRefs: Set<string>,
): boolean {
  if (
    !inspectHookRingRange(
      prev.hookVer,
      hookVer,
      MAX_DIRTY_RECORDS,
      ringOpsScratch,
      ringTargetsScratch,
      ringArgsScratch,
    )
  ) {
    return false
  }
  for (let i = 0, len = ringOpsScratch.length; i < len; i++) {
    const op = ringOpsScratch[i]!
    const target = ringTargetsScratch[i]!
    if (op === HOOK_OP_TEXT) {
      collectDirtyRefsForText(session, prev, scope, target, dirtyRefs)
    } else if (op === HOOK_OP_ATTR || op === HOOK_OP_ATTR_VAL) {
      const arg = ringArgsScratch[i]
      const attrName = typeof arg === 'string' ? arg : null
      if (
        !collectDirtyRefsForAttr(session, prev, target, attrName, dirtyRefs)
      ) {
        return false
      }
    } else {
      return false
    }
  }
  return true
}

function tryCollectDirtyRefs(
  session: DistillDiffSession,
  prev: DistillEpochState,
  scope: EngineContext,
  hooksActive: boolean,
  hookVer: number,
): Set<string> | null {
  const dirtyRefs = new Set<string>()
  if (hooksActive) {
    return collectDirtyRefsFromHooks(session, prev, scope, hookVer, dirtyRefs)
      ? dirtyRefs
      : null
  }
  if (
    session.observer === null ||
    session.obsDirtyOverflow ||
    prev.epoch !== session.lastEpoch
  ) {
    return null
  }
  for (let i = 0, len = session.obsDirty.length; i < len; i++) {
    const rec = session.obsDirty[i]!
    if (rec.kind === 1) {
      collectDirtyRefsForText(session, prev, scope, rec.target, dirtyRefs)
    } else if (
      !collectDirtyRefsForAttr(
        session,
        prev,
        rec.target,
        rec.attrName,
        dirtyRefs,
      )
    ) {
      return null
    }
  }
  return dirtyRefs
}

function refreshDirtyItem(
  el: Element,
  item: DistilledElementRef,
  maxTextLength: number,
): DistilledElementRef {
  const hasAttrs = !el.hasAttributes || el.hasAttributes()
  const nextItem: DistilledElementRef = {
    ref: item.ref,
    selector: item.selector,
    tag: item.tag,
    role: item.role,
    label: hasAttrs ? readElementLabel(el) : null,
    text: readBoundedText(el, maxTextLength),
    interactive: item.interactive,
    disabled:
      hasAttrs &&
      (el.hasAttribute('disabled') ||
        el.getAttribute('aria-disabled') === 'true'),
    href: item.href,
    type: item.type,
  }
  const val = readFormValue(el, item.tag)
  if (val !== undefined) {
    nextItem.value = val
  }
  const checked = readFormChecked(el, item.tag, item.type)
  if (checked !== undefined) {
    nextItem.checked = checked
  }
  return nextItem
}

function finishNoopDirtyUpdate(
  session: DistillDiffSession,
  prev: DistillEpochState,
  hooksActive: boolean,
  hookVer: number,
): DistillDiffResult {
  session.obsDirty.length = 0
  if (hooksActive) {
    prev.hookVer = hookVer
  } else if (prev.epoch === session.lastEpoch) {
    prev.obsVer = session.obsVer
  }
  return unchangedDiffResult(prev)
}

export function tryDirtySlotUpdate(
  session: DistillDiffSession,
  prev: DistillEpochState,
  scope: EngineContext,
  hooksActive: boolean,
  hookVer: number,
  resetThreshold: number,
): DistillDiffResult | null {
  const dirtyRefs = tryCollectDirtyRefs(
    session,
    prev,
    scope,
    hooksActive,
    hookVer,
  )
  if (dirtyRefs === null) {
    return null
  }
  const formList = prev.formEntries
  for (let i = 0, len = formList.length; i < len; i++) {
    dirtyRefs.add(formList[i]!.item.ref)
  }
  if (dirtyRefs.size === 0) {
    return finishNoopDirtyUpdate(session, prev, hooksActive, hookVer)
  }
  const dirtyList = Array.from(dirtyRefs)
  const updated: DistillDiffUpdate[] = []
  let nextEntries: Map<string, StoredRefEntry> | null = null
  let touchedForms = false
  for (let i = 0, len = dirtyList.length; i < len; i++) {
    const ref = dirtyList[i]!
    const entry = prev.entries.get(ref)
    if (entry === undefined) {
      continue
    }
    const nextItem = refreshDirtyItem(entry.el, entry.item, prev.maxTextLength)
    const patch = computeSparseUpdate(entry.item, nextItem)
    if (patch === null) {
      continue
    }
    if (nextEntries === null) {
      nextEntries = new Map(prev.entries)
    }
    nextEntries.set(ref, { el: entry.el, item: nextItem })
    if (isFormTag(entry.item.tag)) {
      touchedForms = true
    }
    updated[updated.length] = patch
  }
  if (updated.length === 0 || nextEntries === null) {
    return finishNoopDirtyUpdate(session, prev, hooksActive, hookVer)
  }
  session.obsDirty.length = 0
  const epoch = ++session.lastEpoch
  const cursor = `d${epoch}`
  saveEpoch(session, {
    cursor,
    epoch,
    interactiveOnly: prev.interactiveOnly,
    maxElements: prev.maxElements,
    maxTextLength: prev.maxTextLength,
    hookVer,
    obsVer: session.obsVer,
    totalElements: prev.totalElements,
    entries: nextEntries,
    formEntries: touchedForms
      ? buildFormEntriesFromMap(nextEntries)
      : prev.formEntries,
  })
  const denom = Math.max(prev.entries.size, 1)
  if (prev.entries.size > 0 && updated.length / denom > resetThreshold) {
    const currentItems: DistilledElementRef[] = []
    nextEntries.forEach(e => {
      currentItems[currentItems.length] = e.item
    })
    return buildFullResetResult(cursor, epoch, prev.totalElements, currentItems)
  }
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
