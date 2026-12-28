import type { EngineState, EngineContext } from '../state/types.mts'
import { hasNativeCollectionLength } from '../collection/native.mts'

export function switchContext(
  engine: EngineState,
  context: EngineContext,
  force?: boolean | undefined,
) {
  var oldDoc = engine.doc
  engine.partCounts.clear()
  engine.typeRoutes.clear()
  // Chain declines are decisions about a document's shape and have no
  // authority over another document.
  engine.descentDeclined.clear()
  engine.siblingDeclined.clear()
  engine.doc = (context.ownerDocument || context) as Document
  // Only document-switching engines retain unbound code for later rebinding.
  if (oldDoc && oldDoc !== engine.doc && engine.codeFactories === undefined) {
    engine.codeFactories = null
  }
  if (
    force ||
    oldDoc !== engine.doc ||
    (engine.HTML_DOCUMENT &&
      engine.QUIRKS_MODE !== engine.doc.compatMode.indexOf('CSS') < 0)
  ) {
    // force a new check for each document change
    // performed before the next select operation
    engine.root = engine.doc.documentElement
    // Compiled case and namespace checks belong to this document.
    engine.matchLambdas.clear()
    engine.selectLambdas.clear()
    engine.matchResolvers.clear()
    engine.forgivingResolvers.clear()
    engine.selectResolvers.clear()
    engine.firstResolvers.clear()
    engine.hasPlans = undefined
    if (
      engine.legacyHooks &&
      !engine.Config.LEGACY &&
      engine.legacyHooks.detect(engine.doc)
    ) {
      engine.Config.LEGACY = true
    }
    engine.useLegacy(engine.Config.LEGACY)
    engine.HTML_DOCUMENT = engine.isHTML(engine.doc)
    engine.nativeCollections = hasNativeCollectionLength(engine.doc)
    engine.QUIRKS_MODE =
      engine.HTML_DOCUMENT && engine.doc.compatMode.indexOf('CSS') < 0
    engine.NAMESPACE = engine.root && engine.root.namespaceURI
    engine.Snapshot.doc = engine.doc
    engine.Snapshot.root = engine.root
    engine.hoverWanted && engine.trackHover()
  }
  return (engine.Snapshot.from = context)
}
