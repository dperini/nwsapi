import type {
  EngineConfiguration,
  Configure,
} from '../src/core/initialize/configuration.mts'
import type { RoutePlannerHost } from '../src/core/select/has/policy.mts'
import type { BulkHasPlanner } from '../src/core/state/types.mts'
import type { LegacyHookFactory } from '../src/core/state/legacy.mts'
import type { WatchChange, WatchHandle } from '../src/core/cache/soa/watch.mts'
import type {
  SelectorSet,
  SelectorSetRecalcResult,
} from '../src/core/set/index.mts'
import type { WatchSetHandle } from '../src/core/set/watch.mts'
import type { SelectorExplanation } from '../src/core/inspect/explain.mts'
import type {
  RepairSelectorOptions,
  RepairSuggestion,
} from '../src/core/inspect/repair.mts'
import type { MinimalSelectorOptions } from '../src/core/inspect/minimal.mts'
import type {
  DistillOptions,
  DistillResult,
} from '../src/core/inspect/distill/distill.mts'
import type {
  DistillDiffOptions,
  DistillDiffResult,
} from '../src/core/inspect/distill/diff.mts'
import type { WebMcpToolDescriptor } from '../src/core/inspect/webmcp.mts'
import type { BatchQuery } from '../src/core/select/batch.mts'
import type { PreparedQuery } from '../src/core/select/prepare-handle.mts'
import type { Locator, LocatorTarget } from '../src/core/inspect/locator.mts'
export type NwsapiCollection = Element[] | NodeListOf<Element>
export type NwsapiContext = Document | DocumentFragment | Element

export interface NwsapiEngine {
  Config: EngineConfiguration
  useRoutePlanner(host: RoutePlannerHost | null): void
  registerBulkHasPlanner(planner: BulkHasPlanner | null): void
  Version: string
  Snapshot: {
    doc: Document
    root: Element
    from: Node
    anchor: Element | null
    includes(this: void, value: string, search: string): boolean
    match: NwsapiEngine['match']
    has(selectors: string | string[], anchor: Element): boolean
    matchesNative(
      node: Element,
      selector: string,
      fallback?: boolean,
    ): boolean | undefined
    mayMatch(
      this: void,
      node: Element,
      mask: number,
      state: { seen: number; kept: number; rest: number },
    ): boolean
    clearAncestorMasks(): void
  }
  byId(id: string, context: NwsapiContext): Element[]
  byTag(tag: string, context: NwsapiContext): NwsapiCollection
  byClass(name: string, context: NwsapiContext): NwsapiCollection
  closest(
    selector: string,
    context: Element,
    callback?: (element: Element) => unknown,
  ): Element | null
  registerCombinator(
    name: string,
    resolver: (match: RegExpMatchArray) => string,
  ): void
  matchResolvers: NwsapiEngine['matchLambdas']
  matchLambdas: {
    clear(): void
    get(key: string): unknown
    has?(key: string): boolean
    set(key: string, value: unknown): unknown
    size(): number
    bytes?(): number
  }
  S_BODY: string
  M_BODY: string
  S_TEST: string
  M_TEST: string
  select(
    this: void,
    selector: string,
    context?: Node,
    callback?: (element: Element) => unknown,
  ): NwsapiCollection
  first(
    this: void,
    selector: string,
    context?: Node,
    callback?: (element: Element) => unknown,
  ): Element | null
  match(
    this: void,
    selector: string,
    context: Element,
    callback?: (element: Element) => unknown,
  ): boolean
  compile(
    selector: string,
    mode: boolean | null,
    callback?: boolean | null | ((element: Element) => unknown),
  ):
    | ((
        candidates: unknown,
        callback: ((element: Element) => unknown) | null | undefined,
        context: Node | null | undefined,
        results: Element[] | boolean,
      ) => Element[] | boolean)
    | null
  configure: Configure
  install(all?: boolean): void
  uninstall(): void
  registerLegacyHooks(factory: LegacyHookFactory): boolean
  registerOperator(
    name: string,
    resolver: { p1: string; p2: string; p3: string },
  ): unknown
  registerSelector(
    name: string,
    expression: RegExp,
    callback: (
      match: RegExpMatchArray,
      source: string,
      mode: boolean | null,
      callback?: unknown,
    ) => unknown,
  ): void
  up?(element: Element, expression?: string | number): Element | null
  down?(element: Element, expression?: string | number | null): Element | null
  next?(element: Element, expression?: string | number): Element | null
  previous?(element: Element, expression?: string | number): Element | null
  watch(
    selector: string,
    callback: (change: WatchChange) => void,
    context?: NwsapiContext | null,
  ): WatchHandle
  watchSet(
    selectorsOrSet: SelectorSet | readonly string[],
    callback: (change: SelectorSetRecalcResult) => void,
    context?: NwsapiContext | null,
  ): WatchSetHandle
  compileSet(selectors: readonly string[]): SelectorSet
  explain(selector: string, context?: NwsapiContext | null): SelectorExplanation
  repairSelector(
    selector: string,
    context?: NwsapiContext | null,
    options?: RepairSelectorOptions,
  ): RepairSuggestion[]
  minimalSelector(
    element: Element,
    context?: NwsapiContext | null,
    options?: MinimalSelectorOptions,
  ): string
  distill(
    context?: NwsapiContext | null,
    options?: DistillOptions,
  ): DistillResult
  distillReadonly(
    context?: NwsapiContext | null,
    options?: DistillOptions,
  ): DistillResult
  distillDiff(
    cursor?: string | null,
    context?: NwsapiContext | null,
    options?: DistillDiffOptions,
  ): DistillDiffResult
  createWebMcpTools(context?: NwsapiContext | null): WebMcpToolDescriptor[]
  batch<T>(fn: (q: BatchQuery) => T): T
  batch<T>(
    context: NwsapiContext | null | undefined,
    fn: (q: BatchQuery) => T,
  ): T
  count(selector: string, context?: NwsapiContext | null): number
  forEach(
    selector: string,
    callback: (element: Element, index: number) => void,
    context?: NwsapiContext | null,
  ): void
  selectReadonly(
    selector: string,
    context?: NwsapiContext | null,
  ): readonly Element[]
  selectInto(
    selector: string,
    out: Element[],
    context?: NwsapiContext | null,
  ): Element[]
  prepare(selector: string, context?: NwsapiContext | null): PreparedQuery
  selectDeep(
    selector: string,
    context?: NwsapiContext | null,
    callback?: (element: Element) => unknown,
  ): Element[]
  firstDeep(
    selector: string,
    context?: NwsapiContext | null,
    callback?: (element: Element) => unknown,
  ): Element | null
  locator(target: LocatorTarget, context?: NwsapiContext | null): Locator
}
declare global {
  const NW: { Dom: NwsapiEngine }
  interface Window {
    NW: typeof NW
  }
  const define: { (factory: unknown): void; amd?: unknown }
}
