import type { EngineState } from '../state/types.mts'
import { setDomHooksEnabled } from '../cache/soa/dom-hooks.mts'
import { resetSoaState } from '../cache/soa/snapshot.mts'
import { validateCacheOptions } from './configuration.mts'
export function configure(
  engine: EngineState,
  option?: string | Record<string, unknown>,
  clear?: boolean,
) {
  if (typeof option == 'string') {
    return option === 'CACHE_LIMIT' || option === 'CACHE_BYTES'
      ? engine.Config[option]
      : !!engine.Config[option]
  }
  if (!option || typeof option != 'object') {
    return engine.Config
  }
  const copied: Record<string, unknown> = {}
  const optKeys = Object.keys(option)
  for (let i = 0, len = optKeys.length; i < len; ++i) {
    const k = optKeys[i]!
    copied[k] = option[k]
  }
  option = copied
  validateCacheOptions(option)
  if (!engine.legacyHooks && option['LEGACY']) {
    throw new TypeError('Load modules/nwsapi-legacy.js before enabling LEGACY')
  }
  const keys = Object.keys(option)
  for (let index = 0, length = keys.length; index < length; ++index) {
    const key = keys[index]!
    const changed = applyOption(engine, key, option[key])
    clear = clear || changed
  }
  engine.soaFastVer = -1
  engine.configGen++
  engine.soaFastSel1 = null
  engine.soaFastCtx1 = null
  engine.soaFastNodes1 = null
  engine.soaFastPlan1 = null
  engine.soaFastSel2 = null
  engine.soaFastCtx2 = null
  engine.soaFastNodes2 = null
  engine.soaFastPlan2 = null
  engine.soaFastCountVer = -1
  engine.soaFastCountSel1 = null
  engine.soaFastCountCtx1 = null
  engine.soaFastCountVal1 = -1
  engine.soaFastCountSel2 = null
  engine.soaFastCountCtx2 = null
  engine.soaFastCountVal2 = -1
  // clear lambda cache
  if (clear) {
    engine.childPlans.clear()
    engine.partCounts.clear()
    engine.siblingDeclined.clear()
    engine.typeRoutes.clear()
    engine.descentDeclined.clear()
    engine.matchLambdas.clear()
    engine.selectLambdas.clear()
    engine.matchResolvers.clear()
    engine.forgivingResolvers.clear()
    engine.selectResolvers.clear()
    engine.firstResolvers.clear()
    engine.hasPlans = undefined
    if (engine.doc) {
      resetSoaState(engine, engine.doc)
    }
  }
  engine.useLegacy(engine.Config.LEGACY)
  engine.setIdentifierSyntax()
  return true
}

function applyOption(engine: EngineState, key: string, value: unknown) {
  if (key === 'CACHE_LIMIT' || key === 'CACHE_BYTES') {
    const changed = engine.Config[key] !== value
    engine.Config[key] = value as number
    return changed
  }
  const changed = engine.Config[key] !== !!value
  engine.Config[key] = !!value
  if (key === 'DOM_HOOKS' && changed) {
    setDomHooksEnabled(engine.doc, !!value)
    return false
  }
  if (key === 'LEGACY' && changed) {
    engine.matcherDoc = engine.matcherCache = null
    return true
  }
  // Resolvers capture validation modes and optional planner eligibility.
  return (
    changed &&
    (key === 'FORGIVING' || key === 'VERBOSITY' || key === 'ROUTE_PLANNER')
  )
}
