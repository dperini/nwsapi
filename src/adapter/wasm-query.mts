import { queryNativeHost } from './native-query.mts'
import {
  packHostAttrsAndFlagsFlat,
  packHostNodesFlat,
} from './native-query-host/flat-pack.mts'
import type { InstalledQuery } from '../core/dom/install.mts'
import type { SoaSnapshot } from '../core/cache/soa/snapshot.mts'
import type {
  HostNode,
  NativeLegacyContext,
  NativeQueryBinding,
  NativeRoutePlannerHost,
} from './native/types.mts'
import { WasmSharedSoa, type WasmSharedSoaExports } from './wasm-shared-soa.mts'
import type { HostPlan, WasmQueryModule, WasmSnapshot } from './wasm/types.mts'

export type { WasmQueryModule }

// Avoid spreading an unbounded selector into String.fromCharCode: engines
// impose an argument-count limit lower than the max CSS selector length.
function selectorText(selector: Uint16Array): string {
  const chunkSize = 0x4000
  let result = ''
  for (
    let offset = 0, len = selector.length;
    offset < len;
    offset += chunkSize
  ) {
    const chunk = selector.subarray(offset, Math.min(offset + chunkSize, len))
    result += String.fromCharCode.apply(null, chunk as unknown as number[])
  }
  return result
}

const EMPTY_U32 = new Uint32Array(0)
const sharedSoaByWasm = new WeakMap<WasmQueryModule, WasmSharedSoa>()

/**
 * Attaches a JS `SoaSnapshot` directly to the WASM module's linear-memory
 * `WasmSharedSoa` buffer when `memory` and `SharedSoaBuffer` are exported.
 */
export function attachWasmSharedSoa(
  wasm: WasmQueryModule,
  snap: SoaSnapshot,
): WasmSharedSoa | undefined {
  if (!wasm.memory || typeof wasm.SharedSoaBuffer !== 'function') {
    return undefined
  }
  let shared = sharedSoaByWasm.get(wasm)
  if (!shared) {
    shared = new WasmSharedSoa(
      wasm as WasmSharedSoaExports,
      Math.max(1024, snap.capacity || snap.nodes.length),
    )
    sharedSoaByWasm.set(wasm, shared)
  }
  shared.attachSnapshot(snap)
  return shared
}

function pushRowsIntoWasmSnapshot(
  snapshot: WasmSnapshot,
  nodes: HostNode[],
): boolean {
  const length = nodes.length
  if (typeof snapshot.push_nodes_flat === 'function') {
    const packed = packHostNodesFlat(nodes)
    return snapshot.push_nodes_flat(packed.meta, packed.stringsUtf8) === length
  }
  for (let index = 0; index < length; index++) {
    const row = nodes[index]!
    if (
      !snapshot.push_node(
        row.parent,
        row.tag,
        row.namespace,
        row.hasTextChild === true,
        row.document === true,
        row.shadowRoot === true,
      )
    ) {
      return false
    }
  }
  return true
}

// eslint-disable-next-line complexity -- Populates host attributes and state flags onto a WasmSnapshot.
function populateWasmSnapshotState(
  snapshot: WasmSnapshot,
  nodes: HostNode[],
): boolean {
  if (typeof snapshot.push_attrs_and_flags_flat === 'function') {
    const { attrMeta, attrUnits, nodeFlags, hasHostStates } =
      packHostAttrsAndFlagsFlat(nodes)
    if (!snapshot.push_attrs_and_flags_flat(attrMeta, attrUnits, nodeFlags)) {
      return false
    }
    if (hasHostStates) {
      for (let i = 0, len = nodes.length; i < len; i++) {
        const states = nodes[i]!.states
        if (states !== undefined && !snapshot.set_host_states(i, states)) {
          return false
        }
      }
    }
    return true
  }
  for (let index = 0, length = nodes.length; index < length; index++) {
    const row = nodes[index]!
    const attrs = row.attrs
    if (attrs) {
      for (let at = 0, count = attrs.length; at < count; at++) {
        const attr = attrs[at]!
        if (
          !snapshot.set_attribute(index, attr.namespace, attr.name, attr.value)
        ) {
          return false
        }
      }
    }
    if (
      (row.checked !== undefined &&
        !snapshot.set_form_property(index, true, row.checked)) ||
      (row.selected !== undefined &&
        !snapshot.set_form_property(index, false, row.selected)) ||
      (row.target !== undefined && !snapshot.set_target(index, row.target)) ||
      (row.defined !== undefined &&
        !snapshot.set_custom_element_defined(index, row.defined)) ||
      (row.directionRtl !== undefined &&
        !snapshot.set_directionality(
          index,
          row.directionRtl ? 'rtl' : 'ltr',
        )) ||
      (row.hasChild !== undefined &&
        !snapshot.set_has_child(index, row.hasChild)) ||
      (row.hasOffsetDimensions !== undefined &&
        !snapshot.set_has_offset_dimensions(index, row.hasOffsetDimensions)) ||
      (row.states !== undefined && !snapshot.set_host_states(index, row.states))
    ) {
      return false
    }
  }
  return true
}

function buildWasmSnapshot(
  wasm: WasmQueryModule,
  nodes: HostNode[],
  idsDupes?: boolean,
  routePlanner?: boolean,
  routePlannerHost?: NativeRoutePlannerHost,
): WasmSnapshot | undefined {
  const snapshot = new wasm.BrowserSnapshot(
    nodes[0]?.xmlDocument === true,
    nodes[0]?.quirksDocument === true,
  )
  snapshot.set_ids_dupes(idsDupes !== false)
  snapshot.set_route_planner(routePlanner !== false)
  snapshot.set_route_planner_host(routePlannerHost)
  if (
    !pushRowsIntoWasmSnapshot(snapshot, nodes) ||
    !populateWasmSnapshotState(snapshot, nodes)
  ) {
    snapshot.free()
    return undefined
  }
  return snapshot
}

export function createWasmInstalledQuery(
  wasm: WasmQueryModule,
  document: Document,
  directionality: (element: Element) => 'ltr' | 'rtl',
  selectorStates:
    | ((element: Element, selector?: string) => string[] | undefined)
    | undefined,
  jquerySetting: boolean | (() => boolean),
  notEqualOperator: (selector: string) => boolean,
  forgiving: () => boolean,
  idsDupes: () => boolean,
  routePlanner: () => boolean,
  routePlannerHost: () => NativeRoutePlannerHost | undefined,
  cacheLimit: () => number,
  cacheBytes: () => number,
  customBulkHasPlanner: () => boolean,
  customResolvers: () => boolean,
  usesCustomResolver: (selector: string) => boolean,
  customOperatorForSelector: (selector: string) => string | undefined,
  legacyContext: () => NativeLegacyContext | undefined,
  bulkHasPlanner?: () => NativeQueryBinding['bulkHasPlanner'],
  operatorGrammar?: () => string | undefined,
): InstalledQuery {
  const plans = new Map<string, { plan: HostPlan; bytes: number }>()
  const snapshots = new Map<number, WasmSnapshot>()
  let nextSnapshotId = 1
  let retainedBytes = 0
  let activeGrammar = operatorGrammar?.()
  let activeLimit = cacheLimit()
  let activeByteLimit = cacheBytes()
  const releaseWasmSnapshot = (snapshotId?: number) => {
    if (snapshotId !== undefined) {
      const snap = snapshots.get(snapshotId)
      if (snap) {
        snap.free()
        snapshots.delete(snapshotId)
      }
      return
    }
    const ids = Array.from(snapshots.keys())
    for (let i = 0, len = ids.length; i < len; i++) {
      snapshots.get(ids[i]!)!.free()
    }
    snapshots.clear()
  }
  const clearPlans = () => {
    const keys = Array.from(plans.keys())
    for (let index = 0, length = keys.length; index < length; index++) {
      const key = keys[index]!
      plans.get(key)!.plan.free()
    }
    plans.clear()
    retainedBytes = 0
    releaseWasmSnapshot()
  }

  // eslint-disable-next-line complexity -- this centralizes plan cache policy for the WASM ABI.
  const compilePlan = (
    selector: Uint16Array,
    source: string,
    jquery: boolean,
    forgivingLists: boolean,
    customNotEqual: boolean,
    customOperator: string | undefined,
  ): { plan: HostPlan | undefined; retained: boolean } => {
    const nextLimit = cacheLimit()
    const nextByteLimit = cacheBytes()
    const grammar = operatorGrammar?.()
    if (
      grammar !== activeGrammar ||
      nextLimit !== activeLimit ||
      nextByteLimit !== activeByteLimit
    ) {
      clearPlans()
      activeGrammar = grammar
      activeLimit = nextLimit
      activeByteLimit = nextByteLimit
    }
    const key = `${jquery ? 1 : 0}:${forgivingLists ? 1 : 0}:${customNotEqual ? 1 : 0}:${customOperator ?? ''}:${source}`
    const cached = plans.get(key)
    if (cached) {
      return { plan: cached.plan, retained: true }
    }
    const plan =
      grammar !== undefined
        ? wasm.compile_host_selector_with_operator_grammar?.(
            selector,
            jquery,
            forgivingLists,
            customNotEqual,
            customOperator,
            grammar,
          )
        : wasm.compile_host_selector(
            selector,
            jquery,
            forgivingLists,
            customNotEqual,
            customOperator,
          )
    const bytes = selector.length * 2 + (customOperator?.length ?? 0) * 2 + 256
    if (
      !plan ||
      selector.length > 4096 ||
      activeLimit === 0 ||
      bytes > activeByteLimit
    ) {
      return { plan, retained: false }
    }
    if (plans.size >= activeLimit || bytes > activeByteLimit - retainedBytes) {
      clearPlans()
    }
    plans.set(key, { plan, bytes })
    retainedBytes += bytes
    return { plan, retained: true }
  }

  let activePlan: HostPlan | undefined
  const createWasmHostSnapshot: NonNullable<
    NativeQueryBinding['createHostSnapshot']
  > = (nodes, idsDupes, routePlanner, routePlannerHost) => {
    const snapshot = buildWasmSnapshot(
      wasm,
      nodes,
      idsDupes,
      routePlanner,
      routePlannerHost,
    )
    if (!snapshot) {
      return 0
    }
    if (snapshots.size >= 16) {
      const oldest = snapshots.keys().next().value
      if (oldest !== undefined) {
        releaseWasmSnapshot(oldest)
      }
    }
    const id = nextSnapshotId++
    snapshots.set(id, snapshot)
    return id
  }
  const queryWasmHostSnapshot: NonNullable<
    NativeQueryBinding['queryHostSnapshot']
  > = (snapshotId, method, _source, context) => {
    if (!activePlan || snapshotId === 0) {
      return undefined
    }
    const snapshot = snapshots.get(snapshotId)
    if (!snapshot) {
      return undefined
    }
    if (wasm.memory && typeof snapshot.result_ptr === 'function') {
      let count = -1
      if (
        typeof snapshot.query_into_slab_fast === 'function' &&
        (method === 'select' || method === 'first' || method === 'match')
      ) {
        const methodId = method === 'select' ? 0 : method === 'first' ? 1 : 2
        count = snapshot.query_into_slab_fast(methodId, activePlan, context)
      } else if (typeof snapshot.query_into_slab === 'function') {
        count = snapshot.query_into_slab(method, activePlan, context)
      } else {
        return snapshot.query(method, activePlan, context)
      }
      if (count < 0) {
        return undefined
      }
      if (count === 0) {
        return EMPTY_U32
      }
      return new Uint32Array(wasm.memory.buffer, snapshot.result_ptr(), count)
    }
    return snapshot.query(method, activePlan, context)
  }

  let activeRetainedPlan = false
  let activeSelectorText: string | undefined
  let activeJqueryEnabled = false
  let activeForgiving = false

  const supportsWasmHostSelector: NativeQueryBinding['supportsHostSelector'] =
    source => {
      const sourceText =
        activeSelectorText !== undefined &&
        activeSelectorText.length === source.length
          ? activeSelectorText
          : selectorText(source)
      const compiled = compilePlan(
        source,
        sourceText,
        activeJqueryEnabled,
        activeForgiving,
        notEqualOperator(sourceText),
        customOperatorForSelector(sourceText),
      )
      activePlan = compiled.plan
      activeRetainedPlan = compiled.retained
      return activePlan !== undefined
    }

  const patchWasmHostSnapshotAttribute: NonNullable<
    NativeQueryBinding['patchHostSnapshotAttribute']
  > = (snapshotId, index, name, value) => {
    const snapshot = snapshots.get(snapshotId)
    return typeof snapshot?.patch_attribute === 'function'
      ? snapshot.patch_attribute(index, name, value ?? undefined)
      : false
  }

  const queryWasmHost: NativeQueryBinding['queryHost'] = (
    method,
    _source,
    nodes,
    context,
    _jqueryEnabled,
    _forgiving,
    idsDupesVal,
    routePlannerVal,
    _cacheLimit,
    _cacheBytes,
    routePlannerHostVal,
    _notEqualOperator,
    _customOperator,
    _cacheId,
    bulkHasPlannerVal,
  ) => {
    if (!activePlan) {
      return undefined
    }
    const snapshot = buildWasmSnapshot(
      wasm,
      nodes,
      idsDupesVal,
      routePlannerVal,
      routePlannerHostVal,
    )
    if (!snapshot) {
      return undefined
    }
    try {
      return snapshot.query(method, activePlan, context, bulkHasPlannerVal)
    } finally {
      snapshot.free()
    }
  }

  const binding: NativeQueryBinding = {
    directionality,
    jquery: false,
    notEqualOperator,
    forgiving: true,
    idsDupes: true,
    routePlanner: true,
    routePlannerHost: undefined,
    customBulkHasPlanner: false,
    customResolvers: false,
    usesCustomResolver,
    customOperatorForSelector,
    supportsHostSelector: supportsWasmHostSelector,
    createHostSnapshot: createWasmHostSnapshot,
    patchHostSnapshotAttribute: patchWasmHostSnapshotAttribute,
    queryHostSnapshot: queryWasmHostSnapshot,
    releaseHostSnapshot: releaseWasmSnapshot,
    queryHost: queryWasmHost,
  }
  if (selectorStates) {
    binding.selectorStates = selectorStates
  }

  let hasLegacy = false
  let hasPlanner = false

  const query: InstalledQuery = (method, selector, context) => {
    const prevPlan = activePlan
    const prevRetained = activeRetainedPlan
    const prevSelectorText = activeSelectorText
    const prevJquery = activeJqueryEnabled
    const prevForgiving = activeForgiving
    activePlan = undefined
    activeRetainedPlan = false
    activeSelectorText = selector
    try {
      const jqueryEnabled =
        typeof jquerySetting === 'function' ? jquerySetting() : jquerySetting
      const forgivingEnabled = forgiving()
      const legacy = legacyContext()
      const planner = bulkHasPlanner?.()
      activeJqueryEnabled = jqueryEnabled
      activeForgiving = forgivingEnabled
      binding.jquery = jqueryEnabled
      binding.forgiving = forgivingEnabled
      binding.idsDupes = idsDupes()
      binding.routePlanner = routePlanner()
      binding.routePlannerHost = routePlannerHost()
      binding.customBulkHasPlanner = customBulkHasPlanner()
      binding.customResolvers = customResolvers()
      if (legacy) {
        binding.legacyReaders = legacy.readers
        binding.legacyHtmlDocument = legacy.htmlDocument
        hasLegacy = true
      } else if (hasLegacy) {
        delete binding.legacyReaders
        delete binding.legacyHtmlDocument
        hasLegacy = false
      }
      if (planner) {
        binding.bulkHasPlanner = planner
        hasPlanner = true
      } else if (hasPlanner) {
        delete binding.bulkHasPlanner
        hasPlanner = false
      }
      return queryNativeHost(binding, document, method, selector, context)
    } finally {
      const planToFree = activePlan as HostPlan | undefined
      if (planToFree && !activeRetainedPlan) {
        planToFree.free()
      }
      activePlan = prevPlan
      activeRetainedPlan = prevRetained
      activeSelectorText = prevSelectorText
      activeJqueryEnabled = prevJquery
      activeForgiving = prevForgiving
    }
  }
  query.clearCache = clearPlans
  return query
}
