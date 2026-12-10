import {
  registerCombinator as registerCombinatorImpl,
  registerOperator as registerOperatorImpl,
  registerSelector as registerSelectorImpl,
} from './register.mts'
import { initializeNativeBridgeProperties } from './native-bridge-properties.mts'
import { createEngineWasmInstalledQuery } from './wasm-installed-query.mts'
import type { WasmQueryModule } from '../../adapter/wasm-query.mts'
import { routePlannerPolicy } from '../select/has/policy.mts'
import type { RoutePlannerHost } from '../select/has/policy.mts'
import type { BulkHasPlanner } from '../state/types.mts'
import { watchSelector } from '../cache/soa/watch.mts'
import type { WatchChange } from '../cache/soa/watch.mts'
import { compileSelectorSet } from '../set/index.mts'
import { explainSelector } from '../inspect/explain.mts'
import { repairSelector } from '../inspect/repair.mts'
import { minimalSelector } from '../inspect/minimal.mts'
import type { MinimalSelectorOptions } from '../inspect/minimal.mts'
import { distillDom } from '../inspect/distill.mts'
import type { DistillOptions } from '../inspect/distill.mts'
import { createWebMcpTools } from '../inspect/webmcp.mts'
import { hasChild } from '../match/child.mts'
import {
  forgivingWeight,
  queryWeight,
  resolverListWeight,
  resolverWeight,
} from '../cache/weight.mts'
import { firstPosition } from '../compile/position/first.mts'
import type { ChildPlan } from '../state/query.mts'
import { match, matchForgiving, matchPublic } from '../match/selector.mts'
import { parse } from '../parser/selector.mts'
import { argsWith, install, uninstall } from '../dom/install.mts'
import { collect } from '../select/collect.mts'
import { hoverChanged, trackHover } from '../dom/hover.mts'
import {
  countPart,
  descendChain,
  fetchLevel,
  parseChain,
  parseSiblingChain,
  siblingChain,
} from '../select/chain/chain.mts'
import { optimize } from '../compile/optimize.mts'
import { select } from '../select/all.mts'
import {
  countQuery,
  forEachQuery,
  runBatchQuery,
  selectReadonlyQuery,
} from '../select/batch.mts'
import type { BatchQuery } from '../select/batch.mts'
import { first, firstCompiled, selectChildren } from '../first/select.mts'
import { firstClass } from '../first/class.mts'
import { firstMatch, has, hasCandidates } from '../match/relative.mts'
import type {
  EngineState,
  EngineContext,
  AttributeOperator,
  CompiledResolver,
  LegacyHookFactory,
  QueryPlan,
  SelectorExtension,
} from '../state/types.mts'

export function initializeApi(engine: EngineState) {
  const nativeOperatorGrammar = () =>
    engine.customSyntax &&
    engine.CFG.combinators === engine.registeredSyntax.combinators &&
    (/^(?:(?:[!#%&/@<>~]|\\[?^$*|])?=)(?:\|(?:[!#%&/@<>~]|\\[?^$*|])?=)*$/.test(
      engine.CFG.operators,
    ) ||
      /^\[(?!\^)[~*^$|!#%&/<>?@]+\]=(?:\|=)?$/.test(engine.CFG.operators))
      ? engine.CFG.operators
      : undefined
  engine.parse = parse.bind(null, engine) as EngineState['parse']
  engine.match = match.bind(null, engine) as EngineState['match']
  engine.matchPublic = matchPublic.bind(
    null,
    engine,
  ) as EngineState['matchPublic']
  engine.matchForgiving = matchForgiving.bind(
    null,
    engine,
  ) as EngineState['matchForgiving']
  engine.hasChild = hasChild.bind(null, engine) as EngineState['hasChild']
  engine.hasCandidates = hasCandidates.bind(
    null,
    engine,
  ) as EngineState['hasCandidates']
  engine.has = has.bind(null, engine) as EngineState['has']
  engine.firstMatch = firstMatch.bind(null, engine) as EngineState['firstMatch']
  engine.firstRoots = null
  engine.firstClass = firstClass.bind(null, engine) as EngineState['firstClass']
  engine.first = first.bind(null, engine) as EngineState['first']
  engine.firstCompiled = firstCompiled.bind(
    null,
    engine,
  ) as EngineState['firstCompiled']
  engine.DESCENT_PROBE = 128
  engine.childPlans = engine.createCache<ChildPlan | null>()
  engine.chainPlans = engine.createCache(256)
  engine.selectChildren = selectChildren.bind(
    null,
    engine,
  ) as EngineState['selectChildren']
  engine.partCounts = engine.createCache<number>()
  engine.reTagChain =
    /^[.A-Za-z][-\w]*(?:\.[-\w]+)?(?:\x20[.A-Za-z][-\w]*(?:\.[-\w]+)?)+$/
  engine.reSiblingChain =
    /^[.A-Za-z][-\w.]*(?:[\t\n\f\r ]*~[\t\n\f\r ]*[.A-Za-z][-\w.]*)+$/
  engine.reChildRoute =
    /^([a-z][a-z0-9-]*)?\.([_a-zA-Z][\-\w]*)(?:[\t\n\f\r ]*>[\t\n\f\r ]*(?:[a-z][a-z0-9-]*(?:\.[_a-zA-Z][\-\w]*)?|\.[_a-zA-Z][\-\w]*|:(?:is|where)\([a-z][a-z0-9-]*(?:[\t\n\f\r ]*,[\t\n\f\r ]*[a-z][a-z0-9-]*)+\)))+$/
  engine.reChainPart = /^([A-Za-z][-\w]*)?(?:\.([-\w]+))?$/
  engine.fetchLevel = fetchLevel.bind(null, engine) as EngineState['fetchLevel']
  engine.countPart = countPart.bind(null, engine) as EngineState['countPart']
  engine.descendChain = descendChain.bind(
    null,
    engine,
  ) as EngineState['descendChain']
  engine.parseChain = parseChain.bind(null, engine) as EngineState['parseChain']
  engine.siblingChain = siblingChain.bind(
    null,
    engine,
  ) as EngineState['siblingChain']
  engine.parseSiblingChain = parseSiblingChain.bind(
    null,
    engine,
  ) as EngineState['parseSiblingChain']
  engine.descentDeclined = engine.createCache()
  engine.siblingDeclined = engine.createCache()
  engine.select = select.bind(null, engine) as EngineState['select']
  engine.optimize = optimize.bind(null, engine) as EngineState['optimize']
  engine.collect = collect.bind(null, engine) as EngineState['collect']
  engine.hoverWanted = false
  engine.hoverTracked = null
  engine.hoverChanged = hoverChanged.bind(
    null,
    engine,
  ) as EngineState['hoverChanged']
  engine.trackHover = trackHover.bind(null, engine) as EngineState['trackHover']
  engine.argsWith = argsWith.bind(null, engine) as EngineState['argsWith']
  engine.install = install.bind(null, engine) as EngineState['install']
  engine.uninstall = uninstall.bind(null, engine) as EngineState['uninstall']
  engine.none = Array<never>()
  engine.pluginPlanReads = 0
  engine.matchLambdas = engine.createCache<CompiledResolver | null>(undefined, {
    publicWrites: true,
    weight: resolverWeight,
  })
  engine.selectLambdas = engine.createCache<CompiledResolver | null>(
    undefined,
    {
      publicWrites: true,
      weight: resolverWeight,
    },
  )
  engine.matchResolvers = engine.createCache<CompiledResolver[]>(undefined, {
    publicWrites: true,
    weight: resolverListWeight,
  })
  engine.forgivingResolvers = engine.createCache<
    Array<CompiledResolver[] | null>
  >(undefined, {
    weight: forgivingWeight,
  })
  engine.selectorGeneration = 0
  engine.selectResolvers = engine.createCache<QueryPlan>(undefined, {
    publicWrites: true,
    weight: queryWeight,
  })
  engine.firstResolvers = engine.createCache<QueryPlan>(undefined, {
    weight: queryWeight,
  })
  engine.Snapshot = {
    doc: engine.doc,
    from: engine.doc,
    root: engine.root,
    anchor: null,

    byTag: engine.byTag,
    includes: engine.includes,
    attrOf: engine.attrOf,
    hasAttrOf: engine.hasAttrOf,
    tagOf: engine.tagOf,
    idOf: engine.idOf,
    legacyClassOf: engine.modernReaders.legacyClassOf,
    upOf: engine.upOf,
    nextOf: engine.nextOf,
    prevOf: engine._prevOf,
    firstOf: engine.firstOf,
    connectedOf: engine.connectedOf,

    has: engine.has,
    hasChild: engine.hasChild,
    first: engine.first,
    match: engine.match,
    matchForgiving: engine.matchForgiving,
    select: engine.select,

    ancestor: engine.ancestor,

    matchesTag: engine.matchesTag,
    hasClass: engine.hasClass,
    createWeakMap: engine.createWeakMap,
    mayMatch: engine.mayMatch,
    ancestorMask: engine.ancestorMask,
    clearAncestorMasks: engine.clearAncestorMasks,

    nthOfType: engine.nthOfType,
    nthElement: engine.nthElement,
    firstPosition: firstPosition,
    nthFiltered: engine.nthFiltered,

    isDirection: engine.isDirection,
    isLanguage: engine.isLanguage,
    isHost: engine.isHost,
    hasSlotted: engine.hasSlotted,
    shadowParent: engine.shadowParent,
    matchesNative: engine.matchesNative,
    isDefined: engine.isDefined,
    isRequired: engine.isRequired,
    isOpen: engine.isOpen,
    isClosed: engine.isClosed,
    isDisabled: engine.isDisabled,
    isRadioGroupChecked: engine.isRadioGroupChecked,
    isModal: engine.isModal,
    isFullscreen: engine.isFullscreen,
    classOf: engine.classOf,
    isPictureInPicture: engine.isPictureInPicture,
    isPopoverOpen: engine.isPopoverOpen,
    isFocusable: engine.isFocusable,
    isContentEditable: engine.isContentEditable,
    isLink: engine.isLink,
    hasAttributeNS: engine.hasAttributeNS,
    attributeValueNS: engine.attributeValueNS,
    isMediaState: engine.isMediaState,
    matchForgivingKey: engine.matchForgivingKey,
  }
  const resolverCaches = [
    engine.firstResolvers,
    engine.forgivingResolvers,
    engine.matchResolvers,
    engine.selectResolvers,
    engine.matchLambdas,
    engine.selectLambdas,
  ]
  const hasPluginPlans = () =>
    resolverCaches.some(cache => cache.hasExternalEntries?.())
  engine.Dom = {
    get routePlannerHost() {
      return engine.routePlannerHost
    },
    get customBulkHasPlanner() {
      return engine.customBulkHasPlanner
    },
    get customSyntax() {
      return engine.customSyntax
    },
    get hasPluginPlans() {
      return hasPluginPlans()
    },
    get customResolvers() {
      return engine.customResolvers
    },

    // exported cache objects

    matchLambdas: engine.matchLambdas,
    selectLambdas: engine.selectLambdas,

    matchResolvers: engine.matchResolvers,
    selectResolvers: engine.selectResolvers,

    // exported compiler macros

    CFG: engine.CFG,

    S_BODY: engine.S_BODY,
    M_BODY: engine.M_BODY,
    N_BODY: engine.N_BODY,

    S_TEST: engine.S_TEST,
    M_TEST: engine.M_TEST,
    N_TEST: engine.N_TEST,

    // exported engine methods

    byId: engine.byId,
    byTag: engine.byTag,
    byClass: engine.byClass,

    first: engine.first,
    match: engine.matchPublic,
    select: engine.select,

    closest: engine.ancestor,

    compile: engine.compile,
    configure: engine.configure,

    emit: engine.emit,
    Config: engine.Config,
    Snapshot: engine.Snapshot,

    Version: engine.version,

    createWasmInstalledQuery(wasm: WasmQueryModule) {
      return createEngineWasmInstalledQuery(
        engine,
        wasm,
        hasPluginPlans,
        nativeOperatorGrammar,
      )
    },
    directionality: engine.directionality,
    install: engine.install,
    uninstall: engine.uninstall,

    Operators: engine.Operators,
    Combinators: engine.Combinators,
    Selectors: engine.Selectors,

    useRoutePlanner: function (host: RoutePlannerHost | null) {
      engine.routePlannerHost = host || undefined
      engine.bulkHasPlanner =
        host === null ? undefined : routePlannerPolicy(host)
      engine.customBulkHasPlanner = false
      engine.configure({ ROUTE_PLANNER: host !== null }, true)
    },

    registerBulkHasPlanner: function (planner: BulkHasPlanner | null) {
      if (planner !== null && typeof planner !== 'function') {
        throw new TypeError('Expected a bulk :has() planner function or null')
      }
      engine.bulkHasPlanner = planner || undefined
      engine.routePlannerHost = undefined
      engine.customBulkHasPlanner = planner !== null
      engine.configure({}, true)
    },

    // Register the optional module once. Each engine owns its hook state.
    registerLegacyHooks: function (factory: LegacyHookFactory): boolean {
      if (engine.legacyHooks) {
        return false
      }
      engine.legacyHooks = factory({
        MapCtor: engine.primordials.MapCtor,
        WeakMapCtor: engine.primordials.WeakMapCtor,
        StringPrototypeIncludes: engine.primordials.StringPrototypeIncludes,
        isHTML: () => engine.HTML_DOCUMENT,
        isQuirks: () => engine.QUIRKS_MODE,
        byTag: (tag, context) => engine.byTag(tag, context),
      })
      engine.createWeakMap = engine.legacyHooks.createWeakMap
      engine.initialize(engine.doc)
      engine.configure({}, true)
      return true
    },

    registerCombinator: function (
      combinator: string,
      resolver: (match: RegExpMatchArray) => string,
    ) {
      registerCombinatorImpl(engine, combinator, resolver)
    },
    registerOperator: function (operator: string, resolver: AttributeOperator) {
      registerOperatorImpl(engine, operator, resolver)
    },
    registerSelector: function (
      name: string | number,
      rexp: RegExp,
      func: SelectorExtension['Callback'],
    ) {
      registerSelectorImpl(engine, name, rexp, func)
    },
    watch: function (
      selector: string,
      callback: (change: WatchChange) => void,
      context?: EngineContext | null,
    ) {
      return watchSelector(engine, selector, callback, context)
    },
    compileSet: function (selectors: readonly string[]) {
      return compileSelectorSet(engine, selectors)
    },
    explain: function (selector: string, context?: EngineContext | null) {
      return explainSelector(engine, selector, context)
    },
    repairSelector: function (
      selector: string,
      context?: EngineContext | null,
    ) {
      return repairSelector(engine, selector, context)
    },
    minimalSelector: function (
      element: Element,
      context?: EngineContext | null,
      options?: MinimalSelectorOptions,
    ) {
      return minimalSelector(engine, element, context, options)
    },
    distill: function (
      context?: EngineContext | null,
      options?: DistillOptions,
    ) {
      return distillDom(engine, context, options)
    },
    createWebMcpTools: function (context?: EngineContext | null) {
      return createWebMcpTools(engine, context)
    },
    batch: function <T>(
      contextOrFn: EngineContext | ((q: BatchQuery) => T) | null | undefined,
      fn?: (q: BatchQuery) => T,
    ): T {
      return runBatchQuery(engine, contextOrFn, fn)
    },
    count: function (selector: string, context?: EngineContext | null) {
      return countQuery(engine, selector, context)
    },
    forEach: function (
      selector: string,
      callback: (element: Element, index: number) => void,
      context?: EngineContext | null,
    ) {
      forEachQuery(engine, selector, callback, context)
    },
    selectReadonly: function (
      selector: string,
      context?: EngineContext | null,
    ) {
      return selectReadonlyQuery(engine, selector, context)
    },
  }
  initializeNativeBridgeProperties(engine, nativeOperatorGrammar)
}
