import { isDomHooksActive } from '../../cache/soa/dom-hooks.mts'
import { getDomHookVersion } from '../../cache/soa/hook-ring.mts'
import {
  getNodeDense,
  getReadySoaSnapshotIfReady,
  isShadowRoot,
} from '../../cache/soa/snapshot.mts'
import type { SoaRoot, SoaSnapshot } from '../../cache/soa/snapshot.mts'
import type { EngineContext, EngineState } from '../../state/types.mts'
import { distillFromDom } from './cold.mts'
import { distillComposed } from './composed-distill.mts'
import { distillFromSnap } from './snap.mts'

export interface DistilledElement {
  selector: string
  tag: string
  role: string | null
  label: string | null
  text: string
  interactive: boolean
  disabled: boolean
  href: string | null
  type: string | null
}

export interface DistillOptions {
  /**
   * Only include interactive controls (buttons, links, inputs, ARIA widgets).
   */
  interactiveOnly?: boolean
  /**
   * Maximum elements to return (default: 200).
   */
  maxElements?: number
  /**
   * Maximum characters of text snippet per element (default: 80).
   */
  maxTextLength?: number
  /**
   * When true, returns a cached readonly view without allocating fresh element
   * descriptor objects when the DOM is unchanged under `DOM_HOOKS`.
   */
  readonly?: boolean
  /**
   * When true, walks the unified `ComposedSoaSnapshot` across open ShadowRoots
   * and emits `>>>` shadow-piercing selectors.
   */
  pierceShadow?: boolean
}

export interface DistillResult {
  totalElements: number
  distilledCount: number
  elements: DistilledElement[]
}

function resolveDistillRoot(
  engine: EngineState,
  scope: EngineContext,
): SoaRoot | null {
  if (scope.nodeType === 9 || isShadowRoot(scope)) {
    return scope as SoaRoot
  }
  if (scope.nodeType === 1) {
    return (scope.ownerDocument || engine.doc) as SoaRoot
  }
  return null
}

function resolveDistillSnap(
  engine: EngineState,
  scope: EngineContext,
): { snap: SoaSnapshot; scopeDense: number; domHooksActive: boolean } | null {
  const root = resolveDistillRoot(engine, scope)
  if (!root) {
    return null
  }
  const snap = getReadySoaSnapshotIfReady(engine, root)
  if (!snap) {
    return null
  }
  const domHooksActive = Boolean(
    engine.Config['DOM_HOOKS'] && isDomHooksActive(root),
  )
  if (scope.nodeType === 9 || isShadowRoot(scope)) {
    return { snap, scopeDense: -1, domHooksActive }
  }
  const sd = getNodeDense(snap, scope as Element)
  return sd !== undefined ? { snap, scopeDense: sd, domHooksActive } : null
}

interface CachedDistillEntry {
  ver: number
  cfgGen: number
  interactive: boolean
  max: number
  maxText: number
  pierce: boolean
  result: DistillResult
}

let cachedDistillByEngine: WeakMap<
  EngineState,
  WeakMap<EngineContext, CachedDistillEntry>
> | null = null

function getDistillScopeMap(
  engine: EngineState,
  create: boolean,
): WeakMap<EngineContext, CachedDistillEntry> | null {
  if (typeof WeakMap !== 'function') {
    return null
  }
  if (cachedDistillByEngine === null) {
    if (!create) {
      return null
    }
    cachedDistillByEngine = new WeakMap()
  }
  let scopeMap = cachedDistillByEngine.get(engine)
  if (!scopeMap && create) {
    scopeMap = new WeakMap()
    cachedDistillByEngine.set(engine, scopeMap)
  }
  return scopeMap ?? null
}

function tryGetCachedDistill(
  engine: EngineState,
  scope: EngineContext,
  interactiveOnly: boolean,
  maxElements: number,
  maxTextLength: number,
  pierceShadow: boolean,
  readonlyView: boolean,
): DistillResult | null {
  if (!readonlyView || !engine.Config['DOM_HOOKS']) {
    return null
  }
  const ver = getDomHookVersion()
  if (ver === -1) {
    return null
  }
  const entry = getDistillScopeMap(engine, false)?.get(scope)
  if (
    entry !== undefined &&
    entry.ver === ver &&
    entry.cfgGen === engine.configGen &&
    entry.interactive === interactiveOnly &&
    entry.max === maxElements &&
    entry.maxText === maxTextLength &&
    entry.pierce === pierceShadow
  ) {
    return entry.result
  }
  return null
}

function saveCachedDistill(
  engine: EngineState,
  scope: EngineContext,
  interactiveOnly: boolean,
  maxElements: number,
  maxTextLength: number,
  pierceShadow: boolean,
  result: DistillResult,
): void {
  const ver = getDomHookVersion()
  if (ver === -1) {
    return
  }
  const scopeMap = getDistillScopeMap(engine, true)
  if (scopeMap !== null) {
    scopeMap.set(scope, {
      ver,
      cfgGen: engine.configGen,
      interactive: interactiveOnly,
      max: maxElements,
      maxText: maxTextLength,
      pierce: pierceShadow,
      result,
    })
  }
}

function normalizeDistillParams(
  options: DistillOptions | undefined,
  forceReadonly: boolean | undefined,
  hasOutNodes: boolean,
) {
  return {
    interactiveOnly: options?.interactiveOnly === true,
    maxElements: options?.maxElements ?? 200,
    maxTextLength: options?.maxTextLength ?? 80,
    pierceShadow: options?.pierceShadow === true,
    readonlyView:
      !hasOutNodes && (forceReadonly === true || options?.readonly === true),
  }
}

export function distillDomWithNodes(
  engine: EngineState,
  context?: EngineContext | null,
  options?: DistillOptions,
  forceReadonly?: boolean,
  outNodes?: Element[],
): DistillResult {
  const scope: EngineContext = context || engine.doc
  const {
    interactiveOnly,
    maxElements,
    maxTextLength,
    pierceShadow,
    readonlyView,
  } = normalizeDistillParams(options, forceReadonly, outNodes !== undefined)
  const cached = tryGetCachedDistill(
    engine,
    scope,
    interactiveOnly,
    maxElements,
    maxTextLength,
    pierceShadow,
    readonlyView,
  )
  if (cached !== null) {
    return cached
  }
  const resolved = pierceShadow ? null : resolveDistillSnap(engine, scope)
  const result = pierceShadow
    ? distillComposed(
        engine,
        scope,
        interactiveOnly,
        maxElements,
        maxTextLength,
        outNodes,
      )
    : resolved
      ? distillFromSnap(
          engine,
          resolved.snap,
          scope,
          resolved.scopeDense,
          interactiveOnly,
          maxElements,
          maxTextLength,
          resolved.domHooksActive,
          readonlyView,
          outNodes,
        )
      : distillFromDom(
          engine,
          scope,
          interactiveOnly,
          maxElements,
          maxTextLength,
          outNodes,
        )
  if (readonlyView && engine.Config['DOM_HOOKS']) {
    const root = resolveDistillRoot(engine, scope)
    if (resolved?.domHooksActive || (root && isDomHooksActive(root))) {
      saveCachedDistill(
        engine,
        scope,
        interactiveOnly,
        maxElements,
        maxTextLength,
        pierceShadow,
        result,
      )
    }
  }
  return result
}

/**
 * Distills a DOM subtree into a compact, token-efficient list of visible
 * interactive and landmark elements with synthesized unique selectors for AI
 * agents and WebMCP tools.
 */
export function distillDom(
  engine: EngineState,
  context?: EngineContext | null,
  options?: DistillOptions,
  forceReadonly?: boolean,
): DistillResult {
  return distillDomWithNodes(engine, context, options, forceReadonly)
}
