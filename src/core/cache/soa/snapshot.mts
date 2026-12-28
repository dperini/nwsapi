import type { EngineState } from '../../state/types.mts'
import { buildSoaSnapshot } from './build.mts'
import {
  getDomHookToggleEpoch,
  getDomHookVersion,
  isDomHooksActive,
} from './dom-hooks.mts'
import {
  drainHookRing,
  ensureObserverConnected,
  OBSERVER_OPTS,
  reconnectObserverAfterHookDisable,
} from './hook-ring.mts'

export { ensureObserverConnected }
import {
  lastPatchClassDiffHi,
  lastPatchClassDiffLo,
  lastPatchClassOverflowChanged,
  patchAttr,
  patchChildListRecord,
} from './incremental.mts'
import { asciiLower, lowerNodeName } from './ascii.mts'
import {
  disableNodeSlot,
  getNodeDense,
  getOwnerDocumentForRoot,
  isShadowRoot,
  isSoaRoot,
  resolveElementRoot,
  resolveObserverCtor,
} from './root.mts'
import type {
  SoaMutationSummary,
  SoaRoot,
  SoaSnapshot,
  SoaStateCell,
} from './types.mts'

export {
  computeAncestorSpans,
  getClassBucket,
  getIdBucket,
  getOverflowMembership,
  getTagBucket,
  hasOverflowClass,
  resolveOverflowTables,
} from './buckets.mts'
export {
  asciiLower,
  getNodeDense,
  getOwnerDocumentForRoot,
  isShadowRoot,
  isSoaRoot,
  lowerNodeName,
  resolveElementRoot,
}
export type {
  SoaMutationSummary,
  SoaRoot,
  SoaSnapshot,
  SoaState,
  SoaStateCell,
  SoaWatcherEntry,
} from './types.mts'

let documentStates: WeakMap<SoaRoot, SoaStateCell> | null = null

function createObserver(
  root: SoaRoot,
  ObserverCtor: typeof MutationObserver,
): MutationObserver {
  const observer = new ObserverCtor(records => {
    const cell = documentStates?.get(root)
    if (cell) {
      applyMutations(cell, records)
    }
  })
  observer.observe(root, OBSERVER_OPTS)
  return observer
}

function notifyWatchers(
  cell: SoaStateCell,
  records: MutationRecord[],
  summary: SoaMutationSummary | null,
): void {
  const watchers = cell.watchers
  if (!watchers || watchers.length === 0 || records.length === 0) {
    return
  }
  const len = watchers.length
  if (len === 1) {
    watchers[0]!.onMutations(records, summary)
    return
  }
  const copy = watchers.slice()
  for (let i = 0; i < len; i++) {
    copy[i]!.onMutations(records, summary)
  }
}

function syncCellDomHooksActive(root: SoaRoot, cell: SoaStateCell): boolean {
  const epoch = getDomHookToggleEpoch()
  if (cell.domHooksEpoch !== epoch) {
    cell.domHooksEpoch = epoch
    cell.domHooksActive = isDomHooksActive(root)
  }
  return cell.domHooksActive
}

function disableStaleNodeSlot(cell: SoaStateCell): void {
  if (
    cell.current.kind === 'ready' &&
    cell.current.snapshot.useNodeSlot &&
    !syncCellDomHooksActive(cell.current.snapshot.root, cell)
  ) {
    disableNodeSlot(cell)
  }
}

export function applyMutations(
  cell: SoaStateCell,
  records: MutationRecord[],
): void {
  disableStaleNodeSlot(cell)
  const hasWatchers = Boolean(cell.watchers && cell.watchers.length > 0)
  let summary: SoaMutationSummary | null = hasWatchers
    ? {
        classDiffLo: 0,
        classDiffHi: 0,
        classOverflowChanged: false,
        hasNonClassAttr: false,
        hasChildList: false,
      }
    : null
  for (let i = 0, len = records.length; i < len; i++) {
    const state = cell.current
    const rec = records[i]!
    let invalidate = false
    if (state.kind === 'ready') {
      if (rec.type === 'childList') {
        if (summary !== null) {
          summary.hasChildList = true
        }
        invalidate = !patchChildListRecord(state.snapshot, rec)
      } else if (rec.type === 'attributes') {
        invalidate = !patchAttr(state.snapshot, rec.target, rec.attributeName)
        if (summary !== null) {
          if (
            rec.attributeName !== null &&
            asciiLower(rec.attributeName) === 'class'
          ) {
            summary.classDiffLo |= lastPatchClassDiffLo
            summary.classDiffHi |= lastPatchClassDiffHi
            if (lastPatchClassOverflowChanged) {
              summary.classOverflowChanged = true
            }
          } else {
            summary.hasNonClassAttr = true
          }
        }
      }
    } else if (rec.type === 'childList') {
      invalidate = true
    }
    if (invalidate) {
      summary = null
      if (state.kind === 'warming') {
        state.queries = 0
      } else {
        cell.current = {
          kind: 'warming',
          queries: 0,
          observer: state.observer,
        }
      }
      break
    }
  }
  notifyWatchers(cell, records, summary)
}

function shouldUseHookRingSync(cell: SoaStateCell): boolean {
  const watchers = cell.watchers
  if (!watchers || watchers.length === 0) {
    return true
  }
  return !cell.observerConnected && (cell.hookWatchers ?? 0) === watchers.length
}

/**
 * Drains pending `MutationObserver` records on `cell`, skipping the C++
 * `takeRecords()` crossing when inside a frozen batch or when opt-in
 * `DOM_HOOKS` prove zero mutations occurred since the last sync.
 */
export function syncSoaCell(
  engine: EngineState,
  root: SoaRoot,
  cell: SoaStateCell,
): void {
  if (cell.frozenBatchDepth > 0) {
    return
  }
  if (engine.Config['DOM_HOOKS'] && syncCellDomHooksActive(root, cell)) {
    if (shouldUseHookRingSync(cell)) {
      if (cell.observerConnected) {
        const pending = cell.current.observer.takeRecords()
        if (pending.length > 0) {
          applyMutations(cell, pending)
        }
        cell.current.observer.disconnect()
        cell.observerConnected = false
        cell.lastHookVersion = getDomHookVersion()
        return
      }
      const ver = getDomHookVersion()
      if (cell.lastHookVersion === ver) {
        return
      }
      const prev = cell.lastHookVersion
      cell.lastHookVersion = ver
      drainHookRing(root, cell, prev, ver)
      return
    }
    if (!cell.observerConnected) {
      ensureObserverConnected(root, cell)
    }
    const ver = getDomHookVersion()
    if (cell.lastHookVersion === ver) {
      return
    }
    cell.lastHookVersion = ver
  } else {
    disableNodeSlot(cell)
    if (!cell.observerConnected) {
      reconnectObserverAfterHookDisable(root, cell)
      return
    }
  }
  const records = cell.current.observer.takeRecords()
  if (records.length > 0) {
    applyMutations(cell, records)
  }
}

/**
 * Ensures `root` has an observed `SoaStateCell` attached for incremental
 * updates and live selector watchers. Checks the inline `soaLastDoc` cache
 * FIRST before touching DOM `defaultView?.MutationObserver`.
 */
export function ensureSoaCell(
  engine: EngineState,
  root: SoaRoot,
): SoaStateCell | undefined {
  if (engine.soaLastDoc === root && engine.soaLastState !== undefined) {
    return engine.soaLastState as SoaStateCell
  }
  const { MapCtor, WeakMapCtor } = engine.primordials
  if (
    !MapCtor ||
    !WeakMapCtor ||
    typeof Int32Array !== 'function' ||
    typeof Uint8Array !== 'function'
  ) {
    return undefined
  }
  const states =
    documentStates ||
    (documentStates = engine.createWeakMap<SoaRoot, SoaStateCell>() || null)
  if (!states) {
    return undefined
  }
  let cell = states.get(root)
  if (!cell) {
    const ObserverCtor = resolveObserverCtor(root)
    if (!ObserverCtor) {
      return undefined
    }
    const created: SoaStateCell = {
      current: {
        kind: 'warming',
        queries: 0,
        observer: createObserver(root, ObserverCtor),
      },
      frozenBatchDepth: 0,
      lastHookVersion: getDomHookVersion(),
      domHooksEpoch: 0,
      domHooksActive: false,
      observerConnected: true,
    }
    created.onExternalFlush = records => {
      applyMutations(created, records)
    }
    states.set(root, created)
    cell = created
  }
  return cell
}

function buildReadySnapshot(
  engine: EngineState,
  root: SoaRoot,
  cell: SoaStateCell,
): SoaSnapshot | undefined {
  const { MapCtor, WeakMapCtor } = engine.primordials
  const allowSlot =
    Boolean(engine.Config['DOM_HOOKS']) && syncCellDomHooksActive(root, cell)
  const snapshot = buildSoaSnapshot(root, MapCtor!, WeakMapCtor!, allowSlot)
  if (snapshot) {
    cell.current = { kind: 'ready', snapshot, observer: cell.current.observer }
    cell.lastHookVersion = getDomHookVersion()
    engine.soaLastDoc = root
    engine.soaLastState = cell
  }
  return snapshot
}

/**
 * Immediately returns (or builds) a ready `SoaSnapshot` for `root`, bypassing
 * the 2-query warming gate for inspection, `SelectorSet`, `batch`, and
 * `minimalSelector`.
 */
export function getOrBuildSoaSnapshot(
  engine: EngineState,
  root: SoaRoot,
): SoaSnapshot | undefined {
  const cell = ensureSoaCell(engine, root)
  if (!cell) {
    return undefined
  }
  syncSoaCell(engine, root, cell)
  if (cell.current.kind === 'ready') {
    engine.soaLastDoc = root
    engine.soaLastState = cell
    return cell.current.snapshot
  }
  return buildReadySnapshot(engine, root, cell)
}

function getWarmingSoaSnapshot(
  engine: EngineState,
  root: SoaRoot,
): SoaSnapshot | undefined {
  const cell = ensureSoaCell(engine, root)
  if (!cell) {
    return undefined
  }
  syncSoaCell(engine, root, cell)
  engine.soaLastDoc = root
  engine.soaLastState = cell
  const state = cell.current
  if (state.kind === 'ready') {
    return state.snapshot
  }
  if (++state.queries < 2) {
    return undefined
  }
  return buildReadySnapshot(engine, root, cell)
}

/**
 * Disconnects the SoA `MutationObserver` for `root` and clears cached SoA
 * state.
 */
export function resetSoaState(engine: EngineState, root: SoaRoot): void {
  const cell = documentStates?.get(root)
  if (cell) {
    cell.current.observer.disconnect()
    cell.current = {
      kind: 'warming',
      queries: 0,
      observer: cell.current.observer,
    }
    cell.frozenBatchDepth = 0
    documentStates?.delete(root)
  }
  engine.soaLastDoc = null
  engine.soaLastState = undefined
  engine.soaFastVer = -1
  engine.soaFastSel1 = null
  engine.soaFastCtx1 = null
  engine.soaFastNodes1 = null
  engine.soaFastPlan1 = null
  engine.soaFastSel2 = null
  engine.soaFastCtx2 = null
  engine.soaFastNodes2 = null
  engine.soaFastPlan2 = null
  engine.soaFastCountVer = -1
  engine.soaFastCountSel1 = null
  engine.soaFastCountCtx1 = null
  engine.soaFastCountVal1 = -1
  engine.soaFastCountSel2 = null
  engine.soaFastCountCtx2 = null
  engine.soaFastCountVal2 = -1
}

/**
 * Returns an already-ready `SoaSnapshot` for `root` after syncing pending
 * mutations, without warming or building a new snapshot.
 */
export function getReadySoaSnapshotIfReady(
  engine: EngineState,
  root: SoaRoot,
): SoaSnapshot | undefined {
  if (documentStates === null) {
    return undefined
  }
  const cell =
    root === engine.soaLastDoc
      ? (engine.soaLastState as SoaStateCell | undefined)
      : documentStates.get(root)
  if (cell === undefined || cell.current.kind !== 'ready') {
    return undefined
  }
  syncSoaCell(engine, root, cell)
  if (cell.current.kind !== 'ready') {
    return undefined
  }
  engine.soaLastDoc = root
  engine.soaLastState = cell
  return cell.current.snapshot
}

/**
 * Returns a ready SoA DOM snapshot for `root` after the 2nd-query gate, or
 * `undefined` when SoA cannot be used.
 */
export function getSoaSnapshot(
  engine: EngineState,
  root: SoaRoot,
): SoaSnapshot | undefined {
  const { MapCtor, WeakMapCtor } = engine.primordials
  if (documentStates !== null && MapCtor && WeakMapCtor) {
    const cell =
      root === engine.soaLastDoc
        ? (engine.soaLastState as SoaStateCell | undefined)
        : documentStates.get(root)
    if (cell !== undefined && cell.current.kind === 'ready') {
      syncSoaCell(engine, root, cell)
      if (cell.current.kind === 'ready') {
        engine.soaLastDoc = root
        engine.soaLastState = cell
        return cell.current.snapshot
      }
    }
  }
  return getWarmingSoaSnapshot(engine, root)
}
