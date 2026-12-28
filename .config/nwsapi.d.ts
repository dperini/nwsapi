export type NwsapiNumericSetting = 'CACHE_LIMIT' | 'CACHE_BYTES'

export type NwsapiBooleanSetting =
  | 'IDS_DUPES'
  | 'LIVECACHE'
  | 'LOGERRORS'
  | 'MIXEDCASE'
  | 'NODE_LIST'
  | 'VERBOSITY'

export interface NwsapiConfig {
  IDS_DUPES: boolean
  LIVECACHE: boolean
  LOGERRORS: boolean
  MIXEDCASE: boolean
  NODE_LIST: boolean
  VERBOSITY: boolean
  CACHE_LIMIT: number
  CACHE_BYTES: number
  combinators: string
  operators: string
}

export type NwsapiCallback = (element: Element) => void

export interface NwsapiResolverResult {
  source: string
  status: boolean
  modvar?: string
}

export interface NwsapiEngine {
  Version: string
  Snapshot: Record<string, unknown>
  closest(
    selector: string,
    element: Element | null,
    callback?: NwsapiCallback,
  ): Element | null
  first(
    selector: string,
    context?: Document | Element | DocumentFragment,
    callback?: NwsapiCallback,
  ): Element | null
  match(
    selector: string,
    element: Element | null,
    callback?: NwsapiCallback,
  ): boolean
  select(
    selector: string,
    context?: Document | Element | DocumentFragment,
    callback?: NwsapiCallback,
  ): Element[]
  byId(
    id: string,
    from?: Document | Element | DocumentFragment,
  ): Element[]
  byTag(
    tag: string,
    from?: Document | Element | DocumentFragment,
  ): Element[]
  byClass(
    className: string,
    from?: Document | Element | DocumentFragment,
  ): Element[]
  configure(options?: Partial<NwsapiConfig>): NwsapiEngine
  configure(name: NwsapiNumericSetting): number
  configure(name: NwsapiBooleanSetting): boolean
  compile(selector: string, mode?: boolean): unknown
  install(): void
  uninstall(): void
  registerCombinator(
    symbol: string,
    resolver: (...args: unknown[]) => unknown,
  ): boolean
  registerOperator(
    symbol: string,
    resolver: (...args: unknown[]) => unknown,
  ): boolean
  registerSelector(
    name: string,
    rexp: RegExp,
    func: (
      match: RegExpExecArray,
      source: string,
      mode: boolean,
      callback?: NwsapiCallback,
    ) => NwsapiResolverResult,
  ): boolean
}

export type NwsapiFactory = (
  global: Window | { document: Document; DOMException?: typeof DOMException },
) => NwsapiEngine
