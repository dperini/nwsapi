import type { WasmQueryModule } from '../../adapter/wasm-query.mts'
import type { InstalledQuery } from '../dom/install.mts'
import type {
  EngineConfiguration,
  Configure,
} from '../initialize/configuration.mts'
import type { RoutePlannerHost } from '../select/has/policy.mts'
import type { WatchChange, WatchHandle } from '../cache/soa/watch.mts'
import type { SelectorSet, SelectorSetRecalcResult } from '../set/index.mts'
import type { WatchSetHandle } from '../set/watch.mts'
import type { SelectorExplanation } from '../inspect/explain.mts'
import type {
  RepairSelectorOptions,
  RepairSuggestion,
} from '../inspect/repair.mts'
import type { MinimalSelectorOptions } from '../inspect/minimal.mts'
import type {
  DistillOptions,
  DistillResult,
} from '../inspect/distill/distill.mts'
import type {
  DistillDiffOptions,
  DistillDiffResult,
} from '../inspect/distill/diff.mts'
import type { WebMcpToolDescriptor } from '../inspect/webmcp.mts'
import type { BatchQuery } from '../select/batch.mts'
import type { PreparedQuery } from '../select/prepare-handle.mts'
import type { Locator, LocatorTarget } from '../inspect/locator.mts'
import type {
  BulkHasPlanner,
  LegacyHookFactory,
  LegacyReaders,
  EngineContext,
  EngineElement,
  ElementCallback,
  CompiledResolver,
  QueryPlan,
  FilteredNthState,
  FirstPositionState,
  SelectorExtension,
  PlanCache,
  AttributeOperator,
} from './types.mts'
export interface PublicState {
  Snapshot: {
    matchesTag: (element: Element, name: string) => boolean
    hasClass: (value: string, name: string) => boolean
    createWeakMap: <Key extends WeakKey, Value>() =>
      | WeakMap<Key, Value>
      | undefined
    mayMatch: (
      node: EngineElement,
      mask: number,
      state: { rest: number; kept: number; seen: number },
    ) => boolean
    ancestorMask: (node: EngineElement) => number
    clearAncestorMasks: () => boolean
    classOf: (e: Element) => string
    includes: LegacyReaders['includes']
    attrOf: LegacyReaders['attrOf']
    hasAttrOf: LegacyReaders['hasAttrOf']
    tagOf: LegacyReaders['tagOf']
    idOf: LegacyReaders['idOf']
    legacyClassOf: LegacyReaders['legacyClassOf']
    upOf: LegacyReaders['upOf']
    nextOf: LegacyReaders['nextOf']
    prevOf: (element: Element) => Element | null
    firstOf: LegacyReaders['firstOf']
    connectedOf: LegacyReaders['connectedOf']
    anchor: Element | null
    isDefined: (element: EngineElement) => boolean
    HOVER?: EventTarget | null | undefined
    doc: Document
    from: Node
    root: Element
    byTag: (
      tag: string,
      context: EngineContext,
    ) => Element[] | NodeListOf<Element>
    has: (argument: string | string[], anchor: Element) => boolean
    hasChild: (element: Element, tag: string) => boolean
    first: (
      selectors: string,
      context?: EngineContext | null,
      callback?: ElementCallback,
    ) => Element | null
    match: (
      selectors: string,
      element: Element,
      callback?: (element: Element) => unknown,
    ) => boolean
    matchForgiving: (list: string[], element: Element) => boolean
    matchForgivingKey: (key: string, element: Element) => boolean
    select: (
      selectors: string,
      context: EngineContext | null | undefined,
      callback?: ElementCallback,
    ) => Element[] | NodeListOf<Element>
    ancestor: (
      selectors: string,
      element: Element | null,
      callback: ((element: Element) => unknown) | undefined,
    ) => Element | null
    nthOfType: (
      element: Element | null,
      dir: number,
      stable?: boolean,
    ) => number
    nthElement: (element: Element | null, dir: number) => number
    firstPosition: (element: Element, state: FirstPositionState) => number
    nthFiltered: (
      element: Element,
      selector: string,
      reverse: boolean,
      state: FilteredNthState | null,
    ) => number
    isMediaState: (media: HTMLMediaElement, state: string) => boolean
    isDirection: (element: Element, direction: string) => boolean
    isLanguage: (element: Element, range: string) => boolean
    isHost: (
      element: Element,
      argument: string | null,
      contextual: boolean,
      scope: Node,
    ) => boolean
    hasSlotted: (element: Element, argument: string | null) => boolean
    shadowParent: (element: Element, scope: Node) => Element | null
    matchesNative: (
      node: EngineElement,
      selector: string,
      unavailable?: boolean | undefined,
    ) => boolean | undefined
    isRequired: (node: EngineElement) => boolean
    isDisabled: (element: EngineElement) => boolean
    isRadioGroupChecked: (element: EngineElement) => boolean
    isOpen: (node: EngineElement) => boolean | undefined
    isClosed: (node: EngineElement) => boolean | undefined
    isModal: (node: EngineElement) => boolean | undefined
    isFullscreen: (node: EngineElement) => boolean
    isPictureInPicture: (node: EngineElement) => boolean | undefined
    isPopoverOpen: (node: EngineElement) => boolean | undefined
    isFocusable: (node: EngineElement) => false | EngineElement
    isContentEditable: (node: EngineElement) => boolean
    isLink: (node: EngineElement) => boolean
    hasAttributeNS: (
      e: Element,
      name: string,
      pattern?: RegExp,
      expected?: boolean,
    ) => boolean
    attributeValueNS: (e: Element, name: string) => string | null
  }
  Dom: {
    readonly routePlannerHost: RoutePlannerHost | undefined
    readonly customBulkHasPlanner: boolean
    readonly hasPluginPlans: boolean
    readonly customSyntax: boolean
    readonly customResolvers: boolean
    matchLambdas: PlanCache<CompiledResolver | null>
    selectLambdas: PlanCache<CompiledResolver | null>
    matchResolvers: PlanCache<CompiledResolver[]>
    selectResolvers: PlanCache<QueryPlan>
    CFG: { operators: string; combinators: string }
    S_BODY: string
    M_BODY: string
    N_BODY: string
    S_TEST: string
    M_TEST: string
    N_TEST: string
    byId: (id: string, context: EngineContext) => Element[]
    byTag: (
      tag: string,
      context: EngineContext,
    ) => Element[] | NodeListOf<Element>
    byClass: (
      cls: string,
      context: EngineContext,
    ) => Element[] | NodeListOf<Element>
    first: (
      selectors: string,
      context?: EngineContext | null,
      callback?: ElementCallback,
    ) => Element | null
    match: (
      selectors: string,
      element: Element,
      callback?: (element: Element) => unknown,
    ) => boolean
    select: (
      selectors: string,
      context: EngineContext | null | undefined,
      callback?: ElementCallback,
    ) => Element[] | NodeListOf<Element>
    closest: (
      selectors: string,
      element: Element | null,
      callback: ((element: Element) => unknown) | undefined,
    ) => Element | null
    compile: (
      selector: string,
      mode: boolean | null,
      callback: boolean | ElementCallback,
      relative?: boolean,
      existenceOnly?: boolean,
    ) => CompiledResolver | null
    configure: Configure
    emit: (message: string, proto?: TypeErrorConstructor | undefined) => void
    Config: EngineConfiguration
    Snapshot: {
      matchesTag: (element: Element, name: string) => boolean
      hasClass: (value: string, name: string) => boolean
      createWeakMap: <Key extends WeakKey, Value>() =>
        | WeakMap<Key, Value>
        | undefined
      mayMatch: (
        node: EngineElement,
        mask: number,
        state: { rest: number; kept: number; seen: number },
      ) => boolean
      ancestorMask: (node: EngineElement) => number
      clearAncestorMasks: () => boolean
      classOf: (e: Element) => string
      includes: LegacyReaders['includes']
      attrOf: LegacyReaders['attrOf']
      hasAttrOf: LegacyReaders['hasAttrOf']
      tagOf: LegacyReaders['tagOf']
      idOf: LegacyReaders['idOf']
      legacyClassOf: LegacyReaders['legacyClassOf']
      upOf: LegacyReaders['upOf']
      nextOf: LegacyReaders['nextOf']
      prevOf: (element: Element) => Element | null
      firstOf: LegacyReaders['firstOf']
      connectedOf: LegacyReaders['connectedOf']
      anchor: Element | null
      isDefined: (element: EngineElement) => boolean
      HOVER?: EventTarget | null | undefined
      doc: Document
      from: Node
      root: Element
      byTag: (
        tag: string,
        context: EngineContext,
      ) => Element[] | NodeListOf<Element>
      has: (argument: string | string[], anchor: Element) => boolean
      hasChild: (element: Element, tag: string) => boolean
      first: (
        selectors: string,
        context?: EngineContext | null,
        callback?: ElementCallback,
      ) => Element | null
      match: (
        selectors: string,
        element: Element,
        callback?: (element: Element) => unknown,
      ) => boolean
      matchForgiving: (list: string[], element: Element) => boolean
      matchForgivingKey: (key: string, element: Element) => boolean
      select: (
        selectors: string,
        context: EngineContext | null | undefined,
        callback?: ElementCallback,
      ) => Element[] | NodeListOf<Element>
      ancestor: (
        selectors: string,
        element: Element | null,
        callback: ((element: Element) => unknown) | undefined,
      ) => Element | null
      nthOfType: (
        element: Element | null,
        dir: number,
        stable?: boolean,
      ) => number
      nthElement: (element: Element | null, dir: number) => number
      firstPosition: (element: Element, state: FirstPositionState) => number
      nthFiltered: (
        element: Element,
        selector: string,
        reverse: boolean,
        state: FilteredNthState | null,
      ) => number
      isMediaState: (media: HTMLMediaElement, state: string) => boolean
      isDirection: (element: Element, direction: string) => boolean
      isLanguage: (element: Element, range: string) => boolean
      isHost: (
        element: Element,
        argument: string | null,
        contextual: boolean,
        scope: Node,
      ) => boolean
      hasSlotted: (element: Element, argument: string | null) => boolean
      shadowParent: (element: Element, scope: Node) => Element | null
      matchesNative: (
        node: EngineElement,
        selector: string,
        unavailable?: boolean | undefined,
      ) => boolean | undefined
      isRequired: (node: EngineElement) => boolean
      isDisabled: (element: EngineElement) => boolean
      isRadioGroupChecked: (element: EngineElement) => boolean
      isOpen: (node: EngineElement) => boolean | undefined
      isClosed: (node: EngineElement) => boolean | undefined
      isModal: (node: EngineElement) => boolean | undefined
      isFullscreen: (node: EngineElement) => boolean
      isPictureInPicture: (node: EngineElement) => boolean | undefined
      isPopoverOpen: (node: EngineElement) => boolean | undefined
      isFocusable: (node: EngineElement) => false | EngineElement
      isContentEditable: (node: EngineElement) => boolean
      isLink: (node: EngineElement) => boolean
      hasAttributeNS: (
        e: Element,
        name: string,
        pattern?: RegExp,
        expected?: boolean,
      ) => boolean
      attributeValueNS: (e: Element, name: string) => string | null
    }
    Version: string
    createWasmInstalledQuery(wasm: WasmQueryModule): InstalledQuery
    nativeTraversal?: (
      direction: 'up' | 'down' | 'next' | 'previous',
      expression: string | number | null | undefined,
      node: Node,
    ) => Element | null | undefined
    directionality(element: Element): 'ltr' | 'rtl'
    install: (all?: boolean, backend?: InstalledQuery) => void
    uninstall: () => void
    Operators: Record<string, AttributeOperator>
    Combinators: Record<string, (match: RegExpMatchArray) => string>
    Selectors: Record<string, SelectorExtension>
    useRoutePlanner: (host: RoutePlannerHost | null) => void
    registerBulkHasPlanner: (planner: BulkHasPlanner | null) => void
    registerLegacyHooks: (factory: LegacyHookFactory) => boolean
    registerCombinator: (
      combinator: string,
      resolver: (match: RegExpMatchArray) => string,
    ) => void
    registerOperator: (operator: string, resolver: AttributeOperator) => void
    registerSelector: (
      name: string | number,
      rexp: RegExp,
      func: SelectorExtension['Callback'],
    ) => void
    watch: (
      selector: string,
      callback: (change: WatchChange) => void,
      context?: EngineContext | null,
    ) => WatchHandle
    watchSet: (
      selectorsOrSet: SelectorSet | readonly string[],
      callback: (change: SelectorSetRecalcResult) => void,
      context?: EngineContext | null,
    ) => WatchSetHandle
    compileSet: (selectors: readonly string[]) => SelectorSet
    explain: (
      selector: string,
      context?: EngineContext | null,
    ) => SelectorExplanation
    repairSelector: (
      selector: string,
      context?: EngineContext | null,
      options?: RepairSelectorOptions,
    ) => RepairSuggestion[]
    minimalSelector: (
      element: Element,
      context?: EngineContext | null,
      options?: MinimalSelectorOptions,
    ) => string
    distill: (
      context?: EngineContext | null,
      options?: DistillOptions,
    ) => DistillResult
    distillReadonly: (
      context?: EngineContext | null,
      options?: DistillOptions,
    ) => DistillResult
    distillDiff: (
      cursor?: string | null,
      context?: EngineContext | null,
      options?: DistillDiffOptions,
    ) => DistillDiffResult
    createWebMcpTools: (
      context?: EngineContext | null,
    ) => WebMcpToolDescriptor[]
    batch: <T>(
      contextOrFn: EngineContext | ((q: BatchQuery) => T) | null | undefined,
      fn?: (q: BatchQuery) => T,
    ) => T
    count: (selector: string, context?: EngineContext | null) => number
    forEach: (
      selector: string,
      callback: (element: Element, index: number) => void,
      context?: EngineContext | null,
    ) => void
    selectReadonly: (
      selector: string,
      context?: EngineContext | null,
    ) => readonly Element[]
    selectInto: (
      selector: string,
      out: Element[],
      context?: EngineContext | null,
    ) => Element[]
    prepare: (selector: string, context?: EngineContext | null) => PreparedQuery
    selectDeep: (
      selector: string,
      context?: EngineContext | null,
      callback?: (element: Element) => unknown,
    ) => Element[]
    firstDeep: (
      selector: string,
      context?: EngineContext | null,
      callback?: (element: Element) => unknown,
    ) => Element | null
    locator: (target: LocatorTarget, context?: EngineContext | null) => Locator
  }
}
