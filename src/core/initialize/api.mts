import { routePlannerPolicy } from '../select/has/policy.mts'
import type { RoutePlannerHost } from '../select/has/policy.mts'
import type { BulkHasPlanner, EngineContext } from '../state/types.mts'
import { watchSelector } from '../cache/soa/watch.mts'
import type { WatchChange } from '../cache/soa/watch.mts'
import { copyNodes } from '../select/soa/exec.mts'
import { compileSelectorSet } from '../set/index.mts'
import type { SelectorSet, SelectorSetRecalcResult } from '../set/index.mts'
import { watchSelectorSet } from '../set/watch.mts'
import type {
  BatchQuery,
  DistillDiffOptions,
  DistillOptions,
  MinimalSelectorOptions,
  RepairSelectorOptions,
} from './inspect-api.mts'
import * as api from './inspect-api.mts'
import { createFastMatchState, runFastMatch as fm } from './inspect-api.mts'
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
import { fastHookHitNodes } from '../select/batch.mts'
import { first, firstCompiled, selectChildren } from '../first/select.mts'
import { firstClass } from '../first/class.mts'
import { firstMatch, has, hasCandidates } from '../match/relative.mts'
import type {
  EngineState,
  AttributeOperator,
  CompiledResolver,
  LegacyHookFactory,
  QueryPlan,
  SelectorExtension,
} from '../state/types.mts'

export function initializeApi(engine: EngineState) {
  engine.parse = parse.bind(null, engine) as EngineState['parse']
  const m0 = createFastMatchState()
  const m1 = createFastMatchState()
  // Direct fast-match dispatch without double closure forwarding.
  const runMatch = fm
  engine.match = function (selectors, element, callback) {
    if (arguments.length === 0) {
      engine.emit(engine.qsNotArgs, TypeError)
      return false
    }
    return runMatch(engine, m0, match, selectors, element, callback)
  } as EngineState['match']
  engine.matchPublic = function (selectors, element, callback) {
    if (arguments.length === 0) {
      engine.emit(engine.qsNotArgs, TypeError)
      return false
    }
    return runMatch(engine, m1, matchPublic, selectors, element, callback)
  } as EngineState['matchPublic']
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
  engine.first = function (selectors, context, callback) {
    if (callback === undefined) {
      const hit = fastHookHitNodes(engine, selectors, context || engine.doc)
      if (hit !== null) {
        return hit.length > 0 ? hit[0]! : null
      }
    }
    if (selectors === undefined && arguments.length === 0) {
      engine.emit(engine.qsNotArgs, TypeError)
    }
    return first(engine, selectors, context, callback)
  } as EngineState['first']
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
  engine.select = function (selectors, context, callback) {
    if (callback === undefined && !engine.Config.NODE_LIST) {
      const hit = fastHookHitNodes(engine, selectors, context || engine.doc)
      if (hit !== null) {
        return copyNodes(hit)
      }
    }
    if (selectors === undefined && arguments.length === 0) {
      engine.emit(engine.qsNotArgs, TypeError)
    }
    return select(engine, selectors, context, callback)
  } as EngineState['select']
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
  engine.matchLambdas = engine.createCache<CompiledResolver | null>(undefined, {
    weight: resolverWeight,
  })
  engine.selectLambdas = engine.createCache<CompiledResolver | null>(
    undefined,
    { weight: resolverWeight },
  )
  engine.matchResolvers = engine.createCache<CompiledResolver[]>(undefined, {
    weight: resolverListWeight,
  })
  engine.forgivingResolvers = engine.createCache<
    Array<CompiledResolver[] | null>
  >(undefined, { weight: forgivingWeight })
  engine.selectorGeneration = 0
  engine.selectResolvers = engine.createCache<QueryPlan>(undefined, {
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
  engine.Dom = {
    // exported cache objects

    matchLambdas: engine.matchLambdas,
    selectLambdas: engine.selectLambdas,

    matchResolvers: engine.matchResolvers,
    selectResolvers: engine.selectResolvers,

    // exported compiler macros

    CFG: engine.CFG,

    S_BODY: engine.S_BODY,
    M_BODY: engine.M_BODY,
    N_BODY: engine.M_BODY,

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

    install: engine.install,
    uninstall: engine.uninstall,

    Operators: engine.Operators,
    Selectors: engine.Selectors,

    useRoutePlanner: function (host: RoutePlannerHost | null) {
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
      engine.customBulkHasPlanner = Boolean(planner)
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

    // register a new selector combinator symbol and its related function resolver
    registerCombinator: function (
      combinator: string,
      resolver: (match: RegExpMatchArray) => string,
    ) {
      var i = 0,
        l = combinator.length,
        symbol
      for (; l > i; ++i) {
        if (combinator[i] != '=') {
          symbol = combinator[i]
          break
        }
      }
      if (engine.CFG.combinators.indexOf(symbol!) < 0) {
        engine.CFG.combinators = engine.CFG.combinators.replace(
          '](',
          symbol + '](',
        )
        engine.CFG.combinators = engine.CFG.combinators.replace(
          '])',
          symbol + '])',
        )
        engine.Combinators[combinator] = resolver
        engine.hasExtensions = true
        engine.setIdentifierSyntax()
        engine.selectorGeneration++
        engine.configure({}, true)
      } else {
        console.warn(
          "Warning: the '" + combinator + "' combinator is already registered.",
        )
      }
    },

    // register a new attribute operator symbol and its related function resolver
    registerOperator: function (operator: string, resolver: AttributeOperator) {
      var i = 0,
        l = operator.length,
        symbol
      for (; l > i; ++i) {
        if (operator[i] != '=') {
          symbol = operator[i]
          break
        }
      }
      if (
        engine.CFG.operators.indexOf(symbol!) < 0 &&
        !engine.Operators[operator]
      ) {
        engine.CFG.operators = engine.CFG.operators.replace(']=', symbol + ']=')
        engine.Operators[operator] = resolver
        engine.setIdentifierSyntax()
        engine.selectorGeneration++
        engine.configure({}, true)
      } else {
        console.warn(
          "Warning: the '" + operator + "' operator is already registered.",
        )
      }
    },

    // register a new selector symbol and its related function resolver
    registerSelector: function (
      name: string | number,
      rexp: RegExp,
      func: SelectorExtension['Callback'],
    ) {
      if (!engine.Selectors[name]) {
        engine.Selectors[name] = {
          Expression: rexp,
          Callback: func,
        }
        engine.hasExtensions = true
        engine.selectorGeneration++
        engine.configure({}, true)
      }
    },

    watch: function (
      selector: string,
      callback: (change: WatchChange) => void,
      context?: EngineContext | null,
    ) {
      return watchSelector(engine, selector, callback, context)
    },
    watchSet: function (
      selectorsOrSet: SelectorSet | readonly string[],
      callback: (change: SelectorSetRecalcResult) => void,
      context?: EngineContext | null,
    ) {
      return watchSelectorSet(engine, selectorsOrSet, callback, context)
    },
    compileSet: function (selectors: readonly string[]) {
      return compileSelectorSet(engine, selectors)
    },
    explain: function (selector: string, context?: EngineContext | null) {
      return api.explainSelector(engine, selector, context)
    },
    repairSelector: function (
      selector: string,
      context?: EngineContext | null,
      options?: RepairSelectorOptions,
    ) {
      return api.repairSelector(engine, selector, context, options)
    },
    minimalSelector: function (
      element: Element,
      context?: EngineContext | null,
      options?: MinimalSelectorOptions,
    ) {
      return api.minimalSelector(engine, element, context, options)
    },
    distill: function (
      context?: EngineContext | null,
      options?: DistillOptions,
    ) {
      return api.distillDom(engine, context, options)
    },
    distillReadonly: function (
      context?: EngineContext | null,
      options?: DistillOptions,
    ) {
      return api.distillDom(engine, context, options, true)
    },
    distillDiff: function (
      cursor?: string | null,
      context?: EngineContext | null,
      options?: DistillDiffOptions,
    ) {
      return api.distillDiffDom(engine, cursor, context, options)
    },
    createWebMcpTools: function (context?: EngineContext | null) {
      return api.createWebMcpTools(engine, context)
    },
    batch: function <T>(
      contextOrFn: EngineContext | ((q: BatchQuery) => T) | null | undefined,
      fn?: (q: BatchQuery) => T,
    ): T {
      return api.runBatchQuery(engine, contextOrFn, fn)
    },
    count: function (selector: string, context?: EngineContext | null) {
      return api.fastCountQuery(engine, selector, context)
    },
    forEach: function (
      selector: string,
      callback: (element: Element, index: number) => void,
      context?: EngineContext | null,
    ) {
      api.forEachQuery(engine, selector, callback, context)
    },
    selectReadonly: function (
      selector: string,
      context?: EngineContext | null,
    ) {
      return api.fastSelectReadonlyQuery(engine, selector, context)
    },
    selectInto: function (
      selector: string,
      out: Element[],
      context?: EngineContext | null,
    ) {
      return api.fastSelectIntoQuery(engine, selector, out, context)
    },
    prepare: function (selector: string, context?: EngineContext | null) {
      return api.createPreparedQuery(engine, selector, context)
    },
  }
}
