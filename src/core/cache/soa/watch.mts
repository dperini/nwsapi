import type { EngineContext, EngineState } from '../../state/types.mts'
import { selectReadonlyQuery } from '../../select/batch.mts'
import { MAX_CLASS_BITS, MAX_CLASS_BITS_TOTAL } from './buckets.mts'
import { isDomHooksActive } from './dom-hooks.mts'
import {
  drainHookRing,
  getDomHookVersion,
  reconnectObserverAfterHookDisable,
  registerHookWatchFlusher,
  unregisterHookWatchFlusher,
} from './hook-ring.mts'
import { disableNodeSlot } from './root.mts'
import {
  asciiLower,
  ensureObserverConnected,
  ensureSoaCell,
  getOrBuildSoaSnapshot,
  isSoaRoot,
  resolveElementRoot,
} from './snapshot.mts'
import {
  attrNamesAffectDeps,
  consumeHookWatchSummary,
  diffWatchElements,
} from './diff.mts'
import type {
  SoaMutationSummary,
  SoaSnapshot,
  SoaStateCell,
  SoaWatcherEntry,
} from './snapshot.mts'

export interface WatchChange {
  added: Element[]
  removed: Element[]
  matches: Element[]
}

export interface WatchHandle {
  disconnect: () => void
  matches: () => Element[]
  flush: () => void
  stats: () => { evaluations: number; skipped: number }
}

export interface WatchDeps {
  tags: Set<string>
  classes: Set<string>
  ids: Set<string>
  attrs: Set<string>
  usesStructure: boolean
  usesSibling: boolean
  usesFormOrState: boolean
}

const STRUCTURE_CHAR_RE = /[ >+~*]/
const SIBLING_CHAR_RE = /[+~]/
const TOKEN_RE =
  /([#.]?)([A-Za-z_-][\w-]*)|\[\s*([A-Za-z_:-][\w:-]*)|:([A-Za-z-]+)/g

/**
 * Extracts dependency keys from `selector` so unrelated attribute or node
 * mutations can skip re-evaluating a watcher in O(1).
 */
export function extractWatchDeps(selector: string): WatchDeps {
  const tags = new Set<string>()
  const classes = new Set<string>()
  const ids = new Set<string>()
  const attrs = new Set<string>()
  let usesStructure = STRUCTURE_CHAR_RE.test(selector)
  const usesSibling = SIBLING_CHAR_RE.test(selector)
  let usesFormOrState = false

  TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = TOKEN_RE.exec(selector)) !== null) {
    const prefix = m[1]
    const ident = m[2]
    const attr = m[3]
    const pseudo = m[4]
    if (attr) {
      attrs.add(asciiLower(attr))
    } else if (pseudo) {
      const pLower = asciiLower(pseudo)
      if (
        pLower.includes('child') ||
        pLower.includes('type') ||
        pLower === 'empty' ||
        pLower === 'has'
      ) {
        usesStructure = true
      } else {
        usesFormOrState = true
      }
    } else if (ident) {
      if (prefix === '.') {
        classes.add(ident)
      } else if (prefix === '#') {
        ids.add(ident)
      } else {
        tags.add(asciiLower(ident))
      }
    }
  }
  if (selector.includes('\\') || /[^\x00-\x7f]/.test(selector)) {
    attrs.add('class')
    if (selector.includes('#')) {
      attrs.add('id')
    }
  }
  return {
    tags,
    classes,
    ids,
    attrs,
    usesStructure,
    usesSibling,
    usesFormOrState,
  }
}

const FORM_STATE_ATTRS = new Set([
  'disabled',
  'readonly',
  'required',
  'checked',
  'selected',
  'open',
  'hidden',
  'type',
  'value',
  'contenteditable',
  'lang',
  'dir',
])

function isTargetOutOfScope(
  target: Node,
  deps: WatchDeps,
  scope: EngineContext,
): boolean {
  if (scope.nodeType !== 1 || target === scope || deps.usesSibling) {
    return false
  }
  return (
    !scope.contains(target) &&
    !((deps.usesStructure || deps.usesFormOrState) && target.contains(scope))
  )
}

function recordAffectsWatcher(
  rec: MutationRecord,
  deps: WatchDeps,
  scope: EngineContext,
): boolean {
  if (rec.type === 'childList') {
    return !isTargetOutOfScope(rec.target, deps, scope)
  }
  if (rec.type !== 'attributes') {
    return false
  }
  const attrName = rec.attributeName
  if (attrName) {
    const lower = asciiLower(attrName)
    let relevantAttr: boolean
    if (lower === 'class') {
      relevantAttr = deps.classes.size > 0 || deps.attrs.has('class')
    } else if (lower === 'id') {
      relevantAttr = deps.ids.size > 0 || deps.attrs.has('id')
    } else {
      relevantAttr =
        deps.attrs.has(lower) ||
        (deps.usesFormOrState && FORM_STATE_ATTRS.has(lower))
    }
    if (!relevantAttr) {
      return false
    }
  }
  return !isTargetOutOfScope(rec.target, deps, scope)
}

interface WatchClassMask {
  snap: SoaSnapshot
  classIdsSize: number
  lo: number
  hi: number
  hasOverflow: boolean
  hasUnknown: boolean
}

function resolveWatchClassMask(
  deps: WatchDeps,
  snap: SoaSnapshot,
  cached: WatchClassMask | null,
): WatchClassMask {
  if (
    cached !== null &&
    cached.snap === snap &&
    (!cached.hasUnknown || cached.classIdsSize === snap.classIds.size)
  ) {
    return cached
  }
  let lo = 0
  let hi = 0
  let hasOverflow = false
  let hasUnknown = false
  deps.classes.forEach(cls => {
    const id = snap.classIds.get(cls)
    if (id === undefined) {
      hasUnknown = true
    } else if (id < MAX_CLASS_BITS) {
      lo |= 1 << id
    } else if (id < MAX_CLASS_BITS_TOTAL) {
      hi |= 1 << (id - MAX_CLASS_BITS)
    } else {
      hasOverflow = true
    }
  })
  return {
    snap,
    classIdsSize: snap.classIds.size,
    lo,
    hi,
    hasOverflow,
    hasUnknown,
  }
}

function classOnlySummaryMatches(
  summary: SoaMutationSummary,
  deps: WatchDeps,
  cell: SoaStateCell | undefined,
  maskRef: { current: WatchClassMask | null },
): boolean {
  if (deps.attrs.has('class')) {
    return true
  }
  if (deps.classes.size === 0) {
    return false
  }
  if (!cell || cell.current.kind !== 'ready') {
    return true
  }
  const mask = resolveWatchClassMask(
    deps,
    cell.current.snapshot,
    maskRef.current,
  )
  maskRef.current = mask
  if ((mask.lo & summary.classDiffLo) !== 0) {
    return true
  }
  if ((mask.hi & summary.classDiffHi) !== 0) {
    return true
  }
  return Boolean(mask.hasOverflow && summary.classOverflowChanged)
}

function hookSummaryAffectsWatcher(
  summary: SoaMutationSummary,
  deps: WatchDeps,
  cell: SoaStateCell | undefined,
  maskRef: { current: WatchClassMask | null },
): boolean {
  if (summary.empty) {
    return false
  }
  if (summary.hasChildList) {
    return true
  }
  if (!summary.hasNonClassAttr) {
    return classOnlySummaryMatches(summary, deps, cell, maskRef)
  }
  if (
    (summary.classDiffLo !== 0 ||
      summary.classDiffHi !== 0 ||
      summary.classOverflowChanged) &&
    classOnlySummaryMatches(summary, deps, cell, maskRef)
  ) {
    return true
  }
  return attrNamesAffectDeps(
    summary.attrNames,
    deps.ids.size,
    deps.attrs,
    deps.usesFormOrState,
    FORM_STATE_ATTRS,
  )
}

function resolveWatchRoot(engine: EngineState, scope: EngineContext) {
  if (isSoaRoot(scope)) {
    return scope
  }
  if (scope.nodeType === 1) {
    return resolveElementRoot(scope as Element) || engine.doc
  }
  return scope.ownerDocument || engine.doc
}

function batchAffectsWatcher(
  records: MutationRecord[] | null,
  summary: SoaMutationSummary | null,
  deps: WatchDeps,
  scope: EngineContext,
  cell: SoaStateCell | undefined,
  maskRef: { current: WatchClassMask | null },
): boolean {
  if (records === null) {
    return (
      summary === null ||
      hookSummaryAffectsWatcher(summary, deps, cell, maskRef)
    )
  }
  if (
    summary !== null &&
    !summary.hasChildList &&
    !summary.hasNonClassAttr &&
    !classOnlySummaryMatches(summary, deps, cell, maskRef)
  ) {
    return false
  }
  for (let i = 0, len = records.length; i < len; i++) {
    if (recordAffectsWatcher(records[i]!, deps, scope)) {
      return true
    }
  }
  return false
}

/**
 * Watches a CSS selector on `context` (defaulting to `engine.doc`) using the
 * incremental SoA MutationObserver hook, skipping unrelated mutations in O(1)
 * and invoking `callback` only when the matched element set changes.
 */
export function watchSelector(
  engine: EngineState,
  selector: string,
  callback: (change: WatchChange) => void,
  context?: EngineContext | null,
): WatchHandle {
  const scope: EngineContext = context || engine.doc
  const root = resolveWatchRoot(engine, scope)
  const deps = extractWatchDeps(selector)
  if (root) {
    getOrBuildSoaSnapshot(engine, root)
  }
  const cell = ensureSoaCell(engine, root)
  let current: Element[] = []
  let evaluations = 1
  let skipped = 0
  let active = false
  const maskRef: { current: WatchClassMask | null } = { current: null }

  const evaluate = (
    records: MutationRecord[] | null,
    summary: SoaMutationSummary | null,
  ): void => {
    if (!active) {
      return
    }
    if (!batchAffectsWatcher(records, summary, deps, scope, cell, maskRef)) {
      skipped++
      return
    }
    evaluations++
    const nextRo = selectReadonlyQuery(engine, selector, scope)
    const snap = cell?.current.kind === 'ready' ? cell.current.snapshot : null
    const { added, removed } = diffWatchElements(current, nextRo, snap)
    if (added.length > 0 || removed.length > 0) {
      const nextCopy = nextRo.slice()
      current = nextCopy
      callback({ added, removed, matches: nextCopy.slice() })
    }
  }

  let hookFlusher: (() => void) | null = null
  let watcherHookVer = -1
  const detachHookFlusher = (): void => {
    if (hookFlusher !== null) {
      unregisterHookWatchFlusher(hookFlusher)
      hookFlusher = null
      if (cell) {
        const remaining = Math.max(0, (cell.hookWatchers ?? 1) - 1)
        cell.hookWatchers = remaining
        if (
          cell.lastHookSummary &&
          (remaining === 0 || cell.lastHookSummary.consumed >= remaining)
        ) {
          cell.lastHookSummary = null
        }
      }
    }
  }
  const flushHookDriven = (): void => {
    if (!active || !cell || !root || cell.observerConnected) {
      return
    }
    if (!isDomHooksActive(root)) {
      disableNodeSlot(cell)
      reconnectObserverAfterHookDisable(root, cell)
      detachHookFlusher()
      return
    }
    const ver = getDomHookVersion()
    if (cell.lastHookVersion !== ver) {
      const prev = cell.lastHookVersion
      cell.lastHookVersion = ver
      drainHookRing(root, cell, prev, ver)
    }
    if (watcherHookVer !== ver) {
      const summary = consumeHookWatchSummary(cell, watcherHookVer, ver)
      watcherHookVer = ver
      evaluate(null, summary)
    }
  }

  const entry: SoaWatcherEntry = {
    onMutations: (records, summary) => {
      evaluate(records, summary)
    },
  }
  if (cell) {
    cell.watchers = cell.watchers ? cell.watchers.concat(entry) : [entry]
    if (
      engine.Config['DOM_HOOKS'] &&
      isDomHooksActive(root) &&
      !cell.observerConnected &&
      root
    ) {
      const ver = getDomHookVersion()
      if (cell.lastHookVersion !== ver) {
        const prev = cell.lastHookVersion
        cell.lastHookVersion = ver
        drainHookRing(root, cell, prev, ver)
      }
      const prevHookWatchers = cell.hookWatchers ?? 0
      if (prevHookWatchers === 0) {
        cell.lastHookSummary = null
      }
      cell.hookWatchers = prevHookWatchers + 1
      hookFlusher = flushHookDriven
      registerHookWatchFlusher(hookFlusher)
    } else {
      if (root) {
        ensureObserverConnected(root, cell)
      }
      const stale = cell.current.observer.takeRecords()
      if (stale.length > 0) {
        cell.onExternalFlush?.(stale)
      }
    }
  }
  current = selectReadonlyQuery(engine, selector, scope).slice()
  watcherHookVer = getDomHookVersion()
  active = true

  return {
    disconnect() {
      if (!active) {
        return
      }
      active = false
      detachHookFlusher()
      const list = cell?.watchers
      if (list) {
        const idx = list.indexOf(entry)
        if (idx >= 0) {
          list.splice(idx, 1)
        }
      }
    },
    matches() {
      return current.slice()
    },
    flush() {
      if (!active || !cell) {
        return
      }
      if (!cell.observerConnected && root) {
        flushHookDriven()
        return
      }
      const pending = cell.current.observer.takeRecords()
      if (pending.length > 0) {
        cell.onExternalFlush?.(pending)
      }
    },
    stats() {
      return { evaluations, skipped }
    },
  }
}
