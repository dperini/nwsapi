import type { RuntimeState } from './runtime.mts'
import type { QueryState } from './query.mts'
import type { PublicState } from './public.mts'
export interface EngineState extends RuntimeState, QueryState, PublicState {}

import type {
  LegacyHooks,
  LegacyHookFactory,
  LegacyReaders,
} from './legacy.mts'
export type { LegacyHooks }

export type { LegacyHookFactory }

export type { LegacyReaders }

export type EngineContext = (Document | Element | DocumentFragment) &
  Partial<
    Pick<
      Document,
      | 'getElementsByTagName'
      | 'getElementsByTagNameNS'
      | 'getElementsByClassName'
      | 'getElementById'
      | 'defaultView'
    >
  >

export type EngineElement = Element &
  Partial<
    Pick<HTMLInputElement, 'disabled' | 'required' | 'type' | 'tabIndex'>
  > & {
    webkitPresentationMode?: string
    contentDocument?: Document | null
    href?: string
    style?: CSSStyleDeclaration
    open?: boolean
  }

import type { HostReaders } from '../../adapter/jsdom.mts'
export type { HostReaders }

export type EngineGlobal = typeof globalThis & {
  NW?: { Dom?: unknown }
  hostReaders?: HostReaders
}

export type ElementCallback = ((element: Element) => unknown) | null | undefined

export interface NativeMatcherRecord {
  fallback: Element['matches'] | null | undefined
  matcher: Element['matches'] | null | false | undefined
  delegates: boolean
}

export interface ForeignTypeState {
  observer: MutationObserver | null
  foreign: boolean
  dirty: boolean
}

export interface CollectionState<Value> {
  copies: WeakMap<object, Value>
  observer: MutationObserver | null
}

export interface CollectionSnapshotState extends CollectionState<Element[]> {
  document: WeakRef<Document>
}

export interface CollectionSnapshotRoots {
  tags?: CollectionSnapshotState | undefined
  classes?: CollectionSnapshotState | undefined
}

export interface PrefixSnapshot {
  nodes: Element[]
  classes: PlanCache<Element[]>
}

export interface CompiledResolver {
  cacheSize?: number
  filtered?: boolean
  position?: boolean
  (
    candidate: Element,
    callback: ElementCallback,
    context: EngineContext | null,
    result: false,
    filtered?: Record<string, FilteredNthState>,
    position?: FirstPositionState,
  ): boolean
  (
    candidates: ArrayLike<Element>,
    callback: ElementCallback,
    context: EngineContext | null,
    result?: Element[],
  ): Element[]
}

export interface QueryPlan {
  factory: Array<CompiledResolver | null>
  nodeset: string[]
  optimized?: string[] | undefined
  parsed?: string[] | undefined
  callbackFactory?: CompiledResolver | null | undefined
  matchFactories?: CompiledResolver[] | undefined
  bulkHas?: BulkHasPlan | undefined
  bulkHasSelector?: string | undefined
  bulkHasAttempted?: boolean | undefined
}

export type BulkHasPlanner = (
  anchors: number,
  witnesses: number,
  attributes: number,
  dense: number,
  ratio: number,
) => boolean

export interface BulkHasPlan {
  plannerMask?: number | undefined
  anchor: QueryPlan
  witness: QueryPlan
  denseInverse: boolean
  directChild?: boolean | undefined
}

export interface RelativePlan extends QueryPlan {
  sibling: boolean
  subtree: number
}

export interface FilteredSiblings {
  nodes: Element[]
  positions: WeakMap<Element, number> | undefined
}

export interface FilteredNthState {
  parents?: WeakMap<Node, FilteredSiblings> | undefined
  parent?: Node
  siblings?: FilteredSiblings
  typeSelector?: string
  typeNames?: string[] | null
}

export interface FirstPositionState {
  element: Element | null
  index: number
}

export interface SelectorExtension {
  Expression: RegExp
  Callback(
    match: RegExpMatchArray,
    source: string,
    mode: boolean | null,
    callback: boolean | ElementCallback,
  ): {
    source: string
    status: boolean
    match: RegExpMatchArray
    modvar?: string
  }
}

export interface PlanCache<Value> {
  hasExternalEntries?(): boolean
  has?(key: string): boolean
  bytes?(): number
  clear(): void
  get(key: string): Value | undefined
  set(key: string, value: Value, external?: boolean): Value
  size(): number
}

export interface CompilerAncestry {
  position?: boolean
  classes?: string[]
  reuse?: string
  required: string[]
  pending: string[]
  walk: boolean
}

export interface CompilerContext {
  nextIdentifier: number
  classes: string[]
  sharedAttributes?: Record<string, string>
  prelude?: string[]
  variables?: string[]
}

export interface IdentifierSyntax {
  optimizer: RegExp
  validator: RegExp
  simpleId: RegExp
  id: RegExp
  tagName: RegExp
  className: RegExp
  attribute: RegExp
}

export interface DirectionHelpers {
  directionality(element: Element): 'ltr' | 'rtl'
}

export interface AttributeOperator {
  p1: string
  p2: string
  p3: string
}

export interface Primordials {
  MapCtor: MapConstructor | undefined
  WeakMapCtor: WeakMapConstructor | undefined
  WeakRefCtor: WeakRefConstructor | undefined
  FinalizationRegistryCtor: FinalizationRegistryConstructor | undefined
  SymbolIterator: typeof Symbol.iterator | undefined
  StringPrototypeIncludes: LegacyReaders['includes'] | undefined
  StringFromCharCode: typeof String.fromCharCode
  StringFromCodePoint: typeof String.fromCodePoint | undefined
  ObjectCreate: typeof Object.create
  ObjectDefineProperty: typeof Object.defineProperty
  ObjectDefineProperties: typeof Object.defineProperties
  ObjectPrototypeHasOwnProperty(value: object, name: PropertyKey): boolean
  ArrayPrototypeSlice(nodes: ArrayLike<Element>): Element[]
}
