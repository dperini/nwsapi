import { isDomHooksActive } from '../cache/soa/dom-hooks.mts'
import {
  drainHookRing,
  ensureObserverConnected,
  getDomHookVersion,
  reconnectObserverAfterHookDisable,
  registerHookWatchFlusher,
  unregisterHookWatchFlusher,
} from '../cache/soa/hook-ring.mts'
import {
  getOrBuildSoaSnapshot,
  isShadowRoot,
  resolveElementRoot,
} from '../cache/soa/snapshot.mts'
import type {
  SoaRoot,
  SoaStateCell,
  SoaWatcherEntry,
} from '../cache/soa/types.mts'
import type { EngineContext, EngineState } from '../state/types.mts'
import { compileSelectorSet } from './index.mts'
import type { SelectorSet, SelectorSetRecalcResult } from './index.mts'

export interface WatchSetHandle {
  /**
   * Stops watching and releases observer/hook registrations.
   */
  disconnect: () => void
  /**
   * Synchronously drains any pending DOM mutations and delivers changes.
   */
  flush: () => void
  /**
   * The underlying compiled `SelectorSet` instance.
   */
  readonly set: SelectorSet
}

function resolveWatchSetRoot(
  engine: EngineState,
  scope: EngineContext,
): SoaRoot | null {
  if (scope.nodeType === 9 || isShadowRoot(scope)) {
    return scope as SoaRoot
  }
  if (scope.nodeType === 1) {
    return resolveElementRoot(scope as Element) || (engine.doc as SoaRoot)
  }
  return null
}

function attachSetWatcherCell(
  engine: EngineState,
  root: SoaRoot | null,
  cell: SoaStateCell,
  entry: SoaWatcherEntry,
  flushHookDriven: () => void,
): (() => void) | null {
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
    cell.hookWatchers = (cell.hookWatchers ?? 0) + 1
    registerHookWatchFlusher(flushHookDriven)
    return flushHookDriven
  }
  if (root) {
    ensureObserverConnected(root, cell)
  }
  const stale = cell.current.observer.takeRecords()
  if (stale.length > 0) {
    cell.onExternalFlush?.(stale)
  }
  return null
}

/**
 * Watches a compiled `SelectorSet` (or list of selector strings) for live DOM
 * mutations, incrementally recalculating only invalidated rules via
 * `SelectorSet.recalc()` and invoking `callback` whenever any rule's matches
 * change.
 */
export function watchSelectorSet(
  engine: EngineState,
  selectorsOrSet: SelectorSet | readonly string[],
  callback: (change: SelectorSetRecalcResult) => void,
  context?: EngineContext | null,
): WatchSetHandle {
  const set: SelectorSet = Array.isArray(selectorsOrSet)
    ? compileSelectorSet(engine, selectorsOrSet)
    : (selectorsOrSet as SelectorSet)
  const scope: EngineContext = context || engine.doc
  const root = resolveWatchSetRoot(engine, scope)
  if (root) {
    getOrBuildSoaSnapshot(engine, root)
  }
  const cell: SoaStateCell | undefined =
    root && engine.soaLastDoc === root
      ? (engine.soaLastState as SoaStateCell | undefined)
      : undefined

  set.recalc(scope)

  let active = true
  let hookFlusher: (() => void) | null = null
  let watcherHookVer = getDomHookVersion()

  const evaluate = (): void => {
    if (!active) {
      return
    }
    const res = set.recalc(scope)
    if (res.changed) {
      callback(res)
    }
  }

  const detachHookFlusher = (): void => {
    if (hookFlusher !== null) {
      unregisterHookWatchFlusher(hookFlusher)
      hookFlusher = null
      if (cell && (cell.hookWatchers ?? 0) > 0) {
        cell.hookWatchers = cell.hookWatchers! - 1
      }
    }
  }

  const flushHookDriven = (): void => {
    if (!active || !cell || !root || cell.observerConnected) {
      return
    }
    if (!isDomHooksActive(root)) {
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
      watcherHookVer = ver
      evaluate()
    }
  }

  const entry: SoaWatcherEntry = {
    onMutations: () => {
      evaluate()
    },
  }

  if (cell) {
    hookFlusher = attachSetWatcherCell(
      engine,
      root,
      cell,
      entry,
      flushHookDriven,
    )
  }

  return {
    set,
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
      } else {
        evaluate()
      }
    },
  }
}
