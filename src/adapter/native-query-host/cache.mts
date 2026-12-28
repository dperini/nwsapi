import type {
  NativeQueryBinding,
  NativeQueryMethod,
  NativeRoutePlannerHost,
} from '../native/types.mts'
import { packHostAttrsAndFlagsFlat, packHostNodesFlat } from './flat-pack.mts'
import { tryQuerySnapshotInto } from './plan-cache.mts'
import { collectHostSnapshot, mapHostResults } from './snapshot.mts'
import type { QueryContext, SnapshotOptions } from './types.mts'

export type CollectedHostSnapshot = NonNullable<
  ReturnType<typeof collectHostSnapshot>
>

const NON_PATCHABLE_ATTRS = new Set([
  'disabled',
  'readonly',
  'required',
  'checked',
  'selected',
  'dir',
  'is',
  'style',
])

interface CachedHostEntry {
  id: number
  bindingCreateFlat: NativeQueryBinding['createHostSnapshotFlat']
  bindingCreate: NativeQueryBinding['createHostSnapshot']
  patchAttrFn: NativeQueryBinding['patchHostSnapshotAttribute']
  releaseFn: NativeQueryBinding['releaseHostSnapshot']
  nodes: QueryContext[]
  nodeToIndex: Map<QueryContext, number>
  observer: MutationObserver
  pendingRecords: MutationRecord[]
  dirty: boolean
  xmlDocument: boolean
  compatMode: string
  idsDupes: boolean
  routePlanner: boolean
  routePlannerHost: NativeRoutePlannerHost | undefined
}

let nativeFnCache: WeakMap<(...args: never[]) => unknown, boolean> | null = null

function getNativeFnCache(): WeakMap<
  (...args: never[]) => unknown,
  boolean
> | null {
  if (nativeFnCache === null && typeof WeakMap === 'function') {
    try {
      nativeFnCache = new WeakMap<(...args: never[]) => unknown, boolean>()
    } catch {
      return null
    }
  }
  return nativeFnCache
}

function isNativeFunction(fn: unknown): boolean {
  if (typeof fn !== 'function') {
    return false
  }
  const typed = fn as (...args: never[]) => unknown
  const cache = getNativeFnCache()
  if (cache !== null) {
    const cached = cache.get(typed)
    if (cached !== undefined) {
      return cached
    }
  }
  let ok = false
  try {
    ok = Function.prototype.toString.call(fn).includes('[native code]')
  } catch {
    ok = false
  }
  if (cache !== null) {
    cache.set(typed, ok)
  }
  return ok
}

function hasOverriddenQueryHost(binding: NativeQueryBinding): boolean {
  const createFn = binding.createHostSnapshotFlat ?? binding.createHostSnapshot
  return (
    isNativeFunction(createFn) &&
    isNativeFunction(binding.queryHostSnapshot) &&
    !isNativeFunction(binding.queryHost)
  )
}

let cachedByRoot: WeakMap<QueryContext, CachedHostEntry> | null = null

function getCacheMap(): WeakMap<QueryContext, CachedHostEntry> | null {
  if (typeof WeakMap !== 'function') {
    return null
  }
  if (!cachedByRoot) {
    cachedByRoot = new WeakMap<QueryContext, CachedHostEntry>()
  }
  return cachedByRoot
}

function getMutationObserverCtor(
  document: Document,
): typeof MutationObserver | undefined {
  const win = document.defaultView as
    | (Window & { MutationObserver?: typeof MutationObserver })
    | null
    | undefined
  return (
    win?.MutationObserver ??
    (typeof MutationObserver === 'function' ? MutationObserver : undefined)
  )
}

function hasShadowRow(rows: ReadonlyArray<{ shadowRoot?: boolean }>): boolean {
  for (let i = 0, len = rows.length; i < len; i++) {
    if (rows[i]!.shadowRoot === true) {
      return true
    }
  }
  return false
}

function configMatches(
  entry: CachedHostEntry,
  options: SnapshotOptions,
): boolean {
  const binding = options.binding
  return (
    entry.bindingCreateFlat === binding.createHostSnapshotFlat &&
    entry.bindingCreate === binding.createHostSnapshot &&
    entry.xmlDocument === options.xmlDocument &&
    entry.compatMode === options.document.compatMode &&
    entry.idsDupes === (binding.idsDupes !== false) &&
    entry.routePlanner === (binding.routePlanner !== false) &&
    entry.routePlannerHost === binding.routePlannerHost
  )
}

function releaseEntry(entry: CachedHostEntry): void {
  entry.observer.disconnect()
  entry.releaseFn?.(entry.id)
}

function createPersistentSnapshotId(
  binding: NativeQueryBinding,
  snapshot: CollectedHostSnapshot,
): number | undefined {
  const createFlat = binding.createHostSnapshotFlat
  if (createFlat) {
    const packedAttrs = packHostAttrsAndFlagsFlat(snapshot.rows)
    if (!packedAttrs.hasHostStates) {
      const packedNodes = packHostNodesFlat(snapshot.rows)
      const id = createFlat(
        packedNodes.meta,
        packedNodes.stringsUtf8,
        packedAttrs.attrMeta,
        packedAttrs.attrUnits,
        packedAttrs.nodeFlags,
        snapshot.rows[0]?.xmlDocument === true,
        snapshot.rows[0]?.quirksDocument === true,
        binding.idsDupes,
        binding.routePlanner,
        binding.routePlannerHost,
      )
      if (id) {
        return id
      }
    }
  }
  const create = binding.createHostSnapshot
  if (!create) {
    return undefined
  }
  const id = create(
    snapshot.rows,
    binding.idsDupes,
    binding.routePlanner,
    binding.routePlannerHost,
  )
  return id || undefined
}

function buildEntry(
  options: SnapshotOptions,
  ObserverCtor: typeof MutationObserver,
  fallbackSnapshot?: { current?: CollectedHostSnapshot },
): CachedHostEntry | undefined {
  const binding = options.binding
  if (!binding.createHostSnapshot && !binding.createHostSnapshotFlat) {
    return undefined
  }
  const snapshot = collectHostSnapshot(options)
  if (!snapshot) {
    return undefined
  }
  if (hasShadowRow(snapshot.rows)) {
    if (fallbackSnapshot) {
      fallbackSnapshot.current = snapshot
    }
    return undefined
  }
  const id = createPersistentSnapshotId(binding, snapshot)
  if (!id) {
    return undefined
  }
  const nodeToIndex = new Map<QueryContext, number>()
  for (let i = 0, len = snapshot.nodes.length; i < len; i++) {
    nodeToIndex.set(snapshot.nodes[i]!, i)
  }
  const entry: CachedHostEntry = {
    id,
    bindingCreateFlat: binding.createHostSnapshotFlat,
    bindingCreate: binding.createHostSnapshot,
    patchAttrFn: binding.patchHostSnapshotAttribute,
    releaseFn: binding.releaseHostSnapshot,
    nodes: snapshot.nodes,
    nodeToIndex,
    observer: null as unknown as MutationObserver,
    pendingRecords: [],
    dirty: false,
    xmlDocument: options.xmlDocument,
    compatMode: options.document.compatMode,
    idsDupes: binding.idsDupes !== false,
    routePlanner: binding.routePlanner !== false,
    routePlannerHost: binding.routePlannerHost,
  }
  const observer = new ObserverCtor(records => {
    if (entry.dirty) {
      return
    }
    if (!entry.patchAttrFn) {
      entry.dirty = true
      return
    }
    for (let i = 0, len = records.length; i < len; i++) {
      const rec = records[i]!
      if (rec.type !== 'attributes' || !rec.attributeName) {
        entry.dirty = true
        entry.pendingRecords.length = 0
        return
      }
      entry.pendingRecords[entry.pendingRecords.length] = rec
    }
  })
  observer.observe(options.root, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  })
  entry.observer = observer
  return entry
}

function runSnapshotQuery(
  querySnapshot: NonNullable<NativeQueryBinding['queryHostSnapshot']>,
  entry: CachedHostEntry,
  options: SnapshotOptions,
  method: NativeQueryMethod,
  source: Uint16Array,
  jqueryEnabled: boolean,
  forgiving: boolean,
  notEqualOperator: boolean,
  customOperator: string | undefined,
): Uint32Array | number[] | null | undefined {
  const contextIndex = entry.nodeToIndex.get(options.context)
  if (contextIndex === undefined) {
    return undefined
  }
  const binding = options.binding
  if (
    isNativeFunction(binding.queryHostSnapshot) &&
    isNativeFunction(binding.compileHostPlan) &&
    isNativeFunction(binding.queryHostSnapshotInto)
  ) {
    const intoResult = tryQuerySnapshotInto(
      binding,
      entry.id,
      entry.nodes.length,
      method,
      options.selector,
      source,
      contextIndex,
      jqueryEnabled,
      forgiving,
      notEqualOperator,
      customOperator,
    )
    if (intoResult !== undefined) {
      return intoResult
    }
  }
  const queryFast = binding.queryHostSnapshotFast
  if (isNativeFunction(queryFast)) {
    const methodId = method === 'select' ? 0 : method === 'first' ? 1 : 2
    return queryFast!(
      entry.id,
      methodId,
      source,
      contextIndex,
      jqueryEnabled,
      forgiving,
      binding.cacheLimit,
      binding.cacheBytes,
      notEqualOperator,
      customOperator,
      binding.planCacheId,
      binding.operatorGrammar,
    )
  }
  return querySnapshot(
    entry.id,
    method,
    source,
    contextIndex,
    jqueryEnabled,
    forgiving,
    binding.cacheLimit,
    binding.cacheBytes,
    notEqualOperator,
    customOperator,
    binding.planCacheId,
    binding.operatorGrammar,
  )
}

function tryPatchRecords(
  entry: CachedHostEntry,
  records: MutationRecord[],
): boolean {
  const patchAttr = entry.patchAttrFn
  if (!patchAttr || entry.xmlDocument) {
    return false
  }
  for (let i = 0, len = records.length; i < len; i++) {
    const rec = records[i]!
    if (
      rec.type !== 'attributes' ||
      rec.attributeNamespace !== null ||
      !rec.attributeName ||
      rec.target.nodeType !== 1
    ) {
      return false
    }
    const attrName = rec.attributeName
    if (
      attrName.includes(':') ||
      NON_PATCHABLE_ATTRS.has(attrName.toLowerCase())
    ) {
      return false
    }
    const idx = entry.nodeToIndex.get(rec.target as Element)
    if (idx === undefined) {
      return false
    }
    const val = (rec.target as Element).getAttribute(attrName)
    if (!patchAttr(entry.id, idx, attrName, val)) {
      return false
    }
  }
  return true
}

function isEntryValid(
  entry: CachedHostEntry,
  options: SnapshotOptions,
): boolean {
  if (entry.dirty || !configMatches(entry, options)) {
    return false
  }
  const drained = entry.observer.takeRecords()
  if (entry.pendingRecords.length === 0 && drained.length === 0) {
    return true
  }
  const pending = entry.pendingRecords.splice(0)
  if (pending.length > 0 && !tryPatchRecords(entry, pending)) {
    return false
  }
  if (drained.length > 0 && !tryPatchRecords(entry, drained)) {
    return false
  }
  return true
}

function getOrBuildEntry(
  cache: WeakMap<QueryContext, CachedHostEntry>,
  options: SnapshotOptions,
  ObserverCtor: typeof MutationObserver,
  fallbackSnapshot?: { current?: CollectedHostSnapshot },
): { entry: CachedHostEntry; reused: boolean } | undefined {
  const existing = cache.get(options.root)
  if (existing) {
    if (isEntryValid(existing, options)) {
      return { entry: existing, reused: true }
    }
    releaseEntry(existing)
    cache.delete(options.root)
  }
  const built = buildEntry(options, ObserverCtor, fallbackSnapshot)
  if (!built) {
    return undefined
  }
  cache.set(options.root, built)
  return { entry: built, reused: false }
}

export function queryPersistentHostSnapshot(
  options: SnapshotOptions,
  method: NativeQueryMethod,
  source: Uint16Array,
  jqueryEnabled: boolean,
  forgiving: boolean,
  notEqualOperator: boolean,
  customOperator: string | undefined,
  fallbackSnapshot?: { current?: CollectedHostSnapshot },
): Element[] | undefined {
  const binding = options.binding
  const querySnapshot = binding.queryHostSnapshot
  if (
    !querySnapshot ||
    (!binding.createHostSnapshot && !binding.createHostSnapshotFlat) ||
    hasOverriddenQueryHost(binding)
  ) {
    return undefined
  }
  const cache = getCacheMap()
  const ObserverCtor = getMutationObserverCtor(options.document)
  if (!cache || !ObserverCtor || options.root.nodeType === 11) {
    return undefined
  }
  const resolved = getOrBuildEntry(
    cache,
    options,
    ObserverCtor,
    fallbackSnapshot,
  )
  if (!resolved) {
    return undefined
  }
  let { entry } = resolved
  let indexes = runSnapshotQuery(
    querySnapshot,
    entry,
    options,
    method,
    source,
    jqueryEnabled,
    forgiving,
    notEqualOperator,
    customOperator,
  )
  if (!indexes && resolved.reused) {
    // Handle backend-side eviction (e.g. clearCache() or LRU cap) cleanly by
    // dropping the stale entry and rebuilding once.
    releaseEntry(entry)
    cache.delete(options.root)
    const rebuilt = buildEntry(options, ObserverCtor, fallbackSnapshot)
    if (!rebuilt) {
      return undefined
    }
    entry = rebuilt
    cache.set(options.root, entry)
    indexes = runSnapshotQuery(
      querySnapshot,
      entry,
      options,
      method,
      source,
      jqueryEnabled,
      forgiving,
      notEqualOperator,
      customOperator,
    )
  }
  return indexes ? mapHostResults(entry.nodes, indexes) : undefined
}
