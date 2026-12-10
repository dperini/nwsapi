import type { EngineContext, EngineState } from '../../state/types.mts'
import { asciiLower, ensureSoaCell } from './snapshot.mts'
import type { SoaWatcherEntry } from './snapshot.mts'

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
  if (isTargetOutOfScope(rec.target, deps, scope)) {
    return false
  }
  if (rec.type === 'childList') {
    return true
  }
  if (rec.type !== 'attributes') {
    return false
  }
  const attrName = rec.attributeName
  if (!attrName) {
    return true
  }
  const lower = asciiLower(attrName)
  if (lower === 'class') {
    return deps.classes.size > 0 || deps.attrs.has('class')
  }
  if (lower === 'id') {
    return deps.ids.size > 0 || deps.attrs.has('id')
  }
  return (
    deps.attrs.has(lower) ||
    (deps.usesFormOrState && FORM_STATE_ATTRS.has(lower))
  )
}

function diffElements(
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
  const cell = ensureSoaCell(engine, doc)
  if (cell) {
    const stale = cell.current.observer.takeRecords()
    if (stale.length > 0) {
      cell.onExternalFlush?.(stale)
    }
  }
  let current = Array.from(engine.select(selector, scope))
  let evaluations = 1
  let skipped = 0
  let active = true

  const evaluate = (records: MutationRecord[] | null): void => {
    if (!active) {
      return
    }
    if (records !== null) {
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
    const { added, removed } = diffElements(current, next)
    current = next
    if (added.length > 0 || removed.length > 0) {
      callback({ added, removed, matches: next.slice() })
    }
  }

  const entry: SoaWatcherEntry = {
    onMutations: records => {
      evaluate(records)
    },
  }
  if (cell) {
    if (!cell.watchers) {
      cell.watchers = new Set<SoaWatcherEntry>()
    }
    cell.watchers.add(entry)
  }

  return {
    disconnect() {
      if (!active) {
        return
      }
      active = false
      cell?.watchers?.delete(entry)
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
        // Dispatch through cell so SoA snapshot updates before watcher reads
        cell.onExternalFlush?.(pending)
      }
    },
    stats() {
      return { evaluations, skipped }
    },
  }
}
