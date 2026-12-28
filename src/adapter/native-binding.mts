import {
  hasNativeJqueryResolvers,
  hasUnmarkedSelectorResolvers,
  nativeCustomOperatorForSelector,
  hostSelectorStates,
  selectorUsesCustomResolver,
  selectorUsesNativeNotEqualOperator,
} from './native-query.mts'
import type { NativeQueryBinding } from './native-query.mts'
import { queryNativeHost } from './native-query.mts'
import {
  NATIVE_BULK_HAS_PLANNER,
  NATIVE_LEGACY_READERS,
  NATIVE_PLAN_CACHE_ID,
  NATIVE_OPERATOR_GRAMMAR,
} from './native/types.mts'
import type { NativeLegacyContext } from './native/types.mts'
import type { NwsapiEngine } from '../../.config/runtime.d.ts'
import type { NativeRoutePlannerHost } from './native/types.mts'

type NativeBindingEngine = NwsapiEngine & {
  Snapshot: {
    doc: Document
    isFocusable: NwsapiEngine['Snapshot']['isFocusable']
    matchesNative: NwsapiEngine['Snapshot']['matchesNative']
  }
  Selectors: Record<string, { Expression: RegExp }>
  Operators: Record<string, unknown>
  Combinators: Record<string, (match: RegExpMatchArray) => string>
  CFG: { operators: string; combinators: string }
  [NATIVE_LEGACY_READERS]?: NativeLegacyContext | undefined
  [NATIVE_PLAN_CACHE_ID]?: number | undefined
  customBulkHasPlanner: boolean
  [NATIVE_BULK_HAS_PLANNER]?: NativeQueryBinding['bulkHasPlanner']
  hasPluginPlans: boolean
  [NATIVE_OPERATOR_GRAMMAR]?: string
  customSyntax: boolean
  customResolvers: boolean
  routePlannerHost?: NativeRoutePlannerHost | undefined
  directionality(element: Element): 'ltr' | 'rtl'
}

export type QueryMethod = 'match' | 'closest' | 'first' | 'select'
type QueryResult = boolean | Element | Element[] | null

// Separate CommonJS copies can share the same native addon's thread-local cache.
const cacheSequence = Symbol.for('nwsapi.DOMSelector.planCacheSequence.v1')
const cacheOwner = globalThis as typeof globalThis & {
  [cacheSequence]?: number
}

function planCacheId(engine: NativeBindingEngine): number {
  const existing = engine[NATIVE_PLAN_CACHE_ID]
  if (existing !== undefined) {
    return existing
  }
  const nextPlanCacheId = cacheOwner[cacheSequence] ?? 1
  // canon: ignore-next(sentinel-literal) -- u32 max wraparound limit for monotonic planCacheId counter, distinct from DOM NO_NODE in .config/engine-constants.json
  if (nextPlanCacheId > 0xffff_ffff) {
    throw new RangeError('Native selector plan cache IDs exhausted')
  }
  const cacheId = nextPlanCacheId
  cacheOwner[cacheSequence] = cacheId + 1
  Object.defineProperty(engine, NATIVE_PLAN_CACHE_ID, { value: cacheId })
  return cacheId
}

interface CachedNativeBinding {
  binding: NativeQueryBinding
  legacy: boolean
  legacyContext: NativeLegacyContext | undefined
  grammar: string | undefined
  forgiving: boolean
  idsDupes: boolean
  routePlanner: boolean
  routePlannerHost: NativeRoutePlannerHost | undefined
  cacheLimit: NativeQueryBinding['cacheLimit']
  cacheBytes: NativeQueryBinding['cacheBytes']
  customBulkHasPlanner: boolean
  bulkHasPlanner: NativeQueryBinding['bulkHasPlanner'] | undefined
  customResolvers: boolean
  jquery: boolean
  result: NativeQueryBinding
}

const bindingCache = new WeakMap<NativeBindingEngine, CachedNativeBinding>()

function matchesCachedBinding(
  a: CachedNativeBinding,
  b: Omit<CachedNativeBinding, 'result'>,
): boolean {
  return (
    a.binding === b.binding &&
    a.legacy === b.legacy &&
    a.legacyContext === b.legacyContext &&
    a.grammar === b.grammar &&
    a.forgiving === b.forgiving &&
    a.idsDupes === b.idsDupes &&
    a.routePlanner === b.routePlanner &&
    a.routePlannerHost === b.routePlannerHost &&
    a.cacheLimit === b.cacheLimit &&
    a.cacheBytes === b.cacheBytes &&
    a.customBulkHasPlanner === b.customBulkHasPlanner &&
    a.bulkHasPlanner === b.bulkHasPlanner &&
    a.customResolvers === b.customResolvers &&
    a.jquery === b.jquery
  )
}

function wrapBulkHasPlanner(
  fn: NonNullable<NativeQueryBinding['bulkHasPlanner']>,
): NonNullable<NativeQueryBinding['bulkHasPlanner']> {
  return (anchors, witnesses, attributes, dense, ratio) => {
    try {
      return fn(anchors, witnesses, attributes, dense, ratio) === true
    } catch {
      return false
    }
  }
}

function buildNativeBindingResult(
  engine: NativeBindingEngine,
  key: Omit<CachedNativeBinding, 'result'>,
  unsupportedSyntax: boolean,
): NativeQueryBinding {
  const { binding, legacy, legacyContext, bulkHasPlanner } = key
  return {
    ...binding,
    planCacheId: planCacheId(engine),
    operatorGrammar: key.grammar,
    forgiving: key.forgiving,
    idsDupes: key.idsDupes,
    routePlanner: key.routePlanner,
    routePlannerHost: key.routePlannerHost,
    ...(key.cacheLimit !== undefined ? { cacheLimit: key.cacheLimit } : {}),
    ...(key.cacheBytes !== undefined ? { cacheBytes: key.cacheBytes } : {}),
    customBulkHasPlanner: key.customBulkHasPlanner,
    ...(bulkHasPlanner
      ? { bulkHasPlanner: wrapBulkHasPlanner(bulkHasPlanner) }
      : {}),
    customResolvers: key.customResolvers,
    usesCustomResolver: selector =>
      engine.hasPluginPlans ||
      unsupportedSyntax ||
      selectorUsesCustomResolver(engine, selector),
    customOperatorForSelector: selector =>
      nativeCustomOperatorForSelector(engine, selector),
    jquery: key.jquery,
    notEqualOperator: selector =>
      selectorUsesNativeNotEqualOperator(engine, selector),
    ...(legacy && legacyContext
      ? {
          legacyReaders: legacyContext.readers,
          legacyHtmlDocument: legacyContext.htmlDocument,
        }
      : {}),
    directionality:
      binding.directionality || (element => engine.directionality(element)),
    ...(binding.selectorStates
      ? { selectorStates: binding.selectorStates }
      : legacy
        ? {}
        : {
            selectorStates: (element: Element, selector?: string) =>
              hostSelectorStates(
                engine.Snapshot.doc,
                engine.Snapshot.isFocusable,
                engine.Snapshot.matchesNative,
                element,
                engine.Snapshot,
                selector,
              ),
          }),
  }
}

export function nativeBinding(
  engine: NativeBindingEngine,
  binding: NativeQueryBinding,
): NativeQueryBinding {
  const grammar = binding.HOST_OPERATOR_GRAMMAR
    ? engine[NATIVE_OPERATOR_GRAMMAR]
    : undefined
  const unsupportedSyntax = engine.customSyntax && grammar === undefined
  const config = engine.configure()
  const key: Omit<CachedNativeBinding, 'result'> = {
    binding,
    legacy: Boolean(engine.Config.LEGACY),
    legacyContext: engine[NATIVE_LEGACY_READERS],
    grammar,
    forgiving: config['FORGIVING'] === true,
    idsDupes: config['IDS_DUPES'] === true,
    routePlanner: config['ROUTE_PLANNER'] === true,
    routePlannerHost: engine.routePlannerHost,
    cacheLimit: config['CACHE_LIMIT'],
    cacheBytes: config['CACHE_BYTES'],
    customBulkHasPlanner: engine.customBulkHasPlanner,
    bulkHasPlanner: engine[NATIVE_BULK_HAS_PLANNER],
    customResolvers:
      engine.hasPluginPlans ||
      unsupportedSyntax ||
      engine.customResolvers ||
      hasUnmarkedSelectorResolvers(engine),
    jquery: binding.jquery === true || hasNativeJqueryResolvers(engine),
  }
  const cached = bindingCache.get(engine)
  if (cached && matchesCachedBinding(cached, key)) {
    return cached.result
  }
  const result = buildNativeBindingResult(engine, key, unsupportedSyntax)
  bindingCache.set(engine, { ...key, result })
  return result
}

export function queryNativeAdapter(
  engine: NativeBindingEngine,
  binding: NativeQueryBinding,
  document: Document,
  method: QueryMethod,
  selector: string,
  node: Document | DocumentFragment | Element,
): QueryResult | undefined {
  const result = queryNativeHost(
    nativeBinding(engine, binding),
    document,
    method,
    selector,
    node,
  )
  if (result === undefined) {
    return undefined
  }
  if (method === 'match') {
    return result.length !== 0
  }
  if (method === 'select') {
    return result
  }
  return result[0] ?? null
}
