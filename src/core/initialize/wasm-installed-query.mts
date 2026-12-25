import { createWasmInstalledQuery } from '../../adapter/wasm-query.mts'
import type { WasmQueryModule } from '../../adapter/wasm-query.mts'
import {
  hostSelectorStates,
  hasNativeJqueryResolvers,
  hasUnmarkedSelectorResolvers,
  nativeCustomOperatorForSelector,
  selectorUsesCustomResolver,
  selectorUsesNativeNotEqualOperator,
} from '../../adapter/native-query.mts'
import { createNativeTraversal } from './native-traversal.mts'
import type { EngineState } from '../state/types.mts'

export function createEngineWasmInstalledQuery(
  engine: EngineState,
  wasm: WasmQueryModule,
  hasPluginPlans: () => boolean,
  nativeOperatorGrammar: () => string | undefined,
) {
  const jqueryEnabled = () => hasNativeJqueryResolvers(engine)
  const operatorGrammar = () =>
    wasm.compile_host_selector_with_operator_grammar
      ? nativeOperatorGrammar()
      : undefined
  const unsupportedSyntax = () =>
    engine.customSyntax && operatorGrammar() === undefined
  const query = createWasmInstalledQuery(
    wasm,
    engine.doc,
    engine.directionality,
    engine.Config.LEGACY
      ? undefined
      : (element, selector) =>
          hostSelectorStates(
            engine.doc,
            engine.isFocusable,
            engine.matchesNative,
            element,
            engine,
            selector,
          ),
    jqueryEnabled,
    selector => selectorUsesNativeNotEqualOperator(engine, selector),
    () => engine.Config.FORGIVING,
    () => engine.Config.IDS_DUPES,
    () => engine.Config.ROUTE_PLANNER,
    () => engine.routePlannerHost,
    () => engine.Config.CACHE_LIMIT,
    () => engine.Config.CACHE_BYTES,
    () => engine.customBulkHasPlanner,
    () =>
      hasPluginPlans() ||
      unsupportedSyntax() ||
      engine.customResolvers ||
      hasUnmarkedSelectorResolvers(engine),
    selector =>
      hasPluginPlans() ||
      unsupportedSyntax() ||
      selectorUsesCustomResolver(engine, selector),
    selector => nativeCustomOperatorForSelector(engine, selector),
    () => {
      const readers = engine.legacyHooks
      return engine.Config.LEGACY && readers
        ? {
            readers,
            htmlDocument: engine.HTML_DOCUMENT && !engine.QUIRKS_MODE,
          }
        : undefined
    },
    () =>
      engine.bulkHasPlanner
        ? (anchors, witnesses, attributes, dense, ratio) => {
            try {
              return (
                engine.bulkHasPlanner!(
                  anchors,
                  witnesses,
                  attributes,
                  dense,
                  ratio,
                ) === true
              )
            } catch {
              return false
            }
          }
        : undefined,
    operatorGrammar,
  )
  engine.Dom.nativeTraversal = createNativeTraversal(query)
  return query
}
