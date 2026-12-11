import type { EngineContext, EngineState } from '../../state/types.mts'
import { MAX_CLASS_BITS, MAX_CLASS_BITS_TOTAL } from './buckets.mts'
import {
  asciiLower,
  ensureObserverConnected,
  ensureSoaCell,
  getNodeDense,
  getOrBuildSoaSnapshot,
} from './snapshot.mts'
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

function diffElementsWithSet(
  prev: Element[],
  next: Element[],
): { added: Element[]; removed: Element[] } {
  const prevSet = new Set<Element>(prev)
  const nextSet = new Set<Element>(next)
  const added: Element[] = []
  const removed: Element[] = []
  for (let i = 0, len = next.length; i < len; i++) {
    const el = next[i]!
    if (!prevSet.has(el)) {
      added[added.length] = el
    }
  }
  for (let i = 0, len = prev.length; i < len; i++) {
    const el = prev[i]!
    if (!nextSet.has(el)) {
      removed[removed.length] = el
    }
  }
  return { added, removed }
}

function denseAt(
  snap: SoaSnapshot,
  list: Element[],
  idx: number,
): number | undefined {
  return idx < list.length ? getNodeDense(snap, list[idx]!) : undefined
}

function drainOrderedTail(
  snap: SoaSnapshot,
  list: Element[],
  startIdx: number,
  initialDense: number | undefined,
  initialLast: number,
  out: Element[],
): boolean {
  let i = startIdx
  let d = initialDense
  let last = initialLast
  for (const len = list.length; i < len;) {
    if (d === undefined || d <= last) {
      return false
    }
    out[out.length] = list[i]!
    last = d
    d = denseAt(snap, list, ++i)
  }
  return true
}

function diffElementsOrdered(
  prev: Element[],
  next: Element[],
  snap: SoaSnapshot,
): { added: Element[]; removed: Element[] } | null {
  const pLen = prev.length
  const nLen = next.length
  const added: Element[] = []
  const removed: Element[] = []
  let pi = 0
  let ni = 0
  let lastPd = -1
  let lastNd = -1
  let pd = denseAt(snap, prev, 0)
  let nd = denseAt(snap, next, 0)
  while (pi < pLen && ni < nLen) {
    if (pd === undefined || nd === undefined || pd <= lastPd || nd <= lastNd) {
      return null
    }
    const pe = prev[pi]!
    const ne = next[ni]!
    if (pe === ne) {
      lastPd = pd
      lastNd = nd
      pd = denseAt(snap, prev, ++pi)
      nd = denseAt(snap, next, ++ni)
      continue
    }
    if (pd === nd) {
      return null
    }
    if (pd < nd) {
      removed[removed.length] = pe
      lastPd = pd
      pd = denseAt(snap, prev, ++pi)
    } else {
      added[added.length] = ne
      lastNd = nd
      nd = denseAt(snap, next, ++ni)
    }
  }
  if (
    !drainOrderedTail(snap, prev, pi, pd, lastPd, removed) ||
    !drainOrderedTail(snap, next, ni, nd, lastNd, added)
  ) {
    return null
  }
  return { added, removed }
}

function diffElements(
  prev: Element[],
  next: Element[],
  snap: SoaSnapshot | null,
): { added: Element[]; removed: Element[] } {
  if (prev.length === 0) {
    return { added: next.slice(), removed: [] }
  }
  if (next.length === 0) {
    return { added: [], removed: prev.slice() }
  }
  if (snap !== null) {
    const ordered = diffElementsOrdered(prev, next, snap)
    if (ordered !== null) {
      return ordered
    }
  }
  return diffElementsWithSet(prev, next)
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
  const doc =
    scope.nodeType === 9
      ? (scope as Document)
      : scope.ownerDocument || engine.doc
  const deps = extractWatchDeps(selector)
  if (doc) {
    getOrBuildSoaSnapshot(engine, doc)
  }
  const cell = ensureSoaCell(engine, doc)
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
    if (records !== null) {
      if (
        summary !== null &&
        !summary.hasChildList &&
        !summary.hasNonClassAttr
      ) {
        if (!classOnlySummaryMatches(summary, deps, cell, maskRef)) {
          skipped++
          return
        }
      }
      let relevant = false
      for (let i = 0, len = records.length; i < len; i++) {
        if (recordAffectsWatcher(records[i]!, deps, scope)) {
          relevant = true
          break
        }
      }
      if (!relevant) {
        skipped++
        return
      }
    }
    evaluations++
    const next = Array.from(engine.select(selector, scope))
    const snap = cell?.current.kind === 'ready' ? cell.current.snapshot : null
    const { added, removed } = diffElements(current, next, snap)
    current = next
    if (added.length > 0 || removed.length > 0) {
      callback({ added, removed, matches: next.slice() })
    }
  }

  const entry: SoaWatcherEntry = {
    onMutations: (records, summary) => {
      evaluate(records, summary)
    },
  }
  if (cell) {
    if (!cell.watchers) {
      cell.watchers = [entry]
    } else {
      cell.watchers[cell.watchers.length] = entry
    }
    if (doc) {
      ensureObserverConnected(doc, cell)
    }
    const stale = cell.current.observer.takeRecords()
    if (stale.length > 0) {
      cell.onExternalFlush?.(stale)
    }
  }
  current = Array.from(engine.select(selector, scope))
  active = true

  return {
    disconnect() {
      if (!active) {
        return
      }
      active = false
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
