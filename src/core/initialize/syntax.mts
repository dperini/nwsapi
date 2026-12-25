import type { EngineState, IdentifierSyntax } from '../state/types.mts'

interface CachedSyntaxRegExps {
  optimizer: RegExp
  validator: RegExp
  simpleId: RegExp
  id: RegExp
  tagName: RegExp
  className: RegExp
  attribute: RegExp
}

const syntaxCache: Record<string, CachedSyntaxRegExps | undefined> = {}
let syntaxCacheCount = 0

export function setIdentifierSyntax(engine: EngineState) {
  const key = '\x01' + engine.CFG.operators + '\0' + engine.CFG.combinators
  let compiled = syntaxCache[key]
  if (compiled === undefined) {
    const syntax = (
      engine.Factory as unknown as {
        _identifierSyntax(
          operators: string,
          combinators: string,
        ): IdentifierSyntax
      }
    )._identifierSyntax(engine.CFG.operators, engine.CFG.combinators)
    compiled = {
      optimizer: new RegExp(syntax.optimizer),
      validator: new RegExp(syntax.validator),
      simpleId: new RegExp(syntax.simpleId),
      id: new RegExp(syntax.id),
      tagName: new RegExp(syntax.tagName),
      className: new RegExp(syntax.className),
      attribute: new RegExp(syntax.attribute),
    }
    if (syntaxCacheCount < 32) {
      syntaxCache[key] = compiled
      syntaxCacheCount++
    }
  }
  engine.reOptimizer = compiled.optimizer
  // Never share the mutable `lastIndex` of a global (`/g`) validation RegExp across engines.
  engine.reValidator = new RegExp(compiled.validator)
  engine.reSimpleId = compiled.simpleId
  engine.Patterns.id = compiled.id
  engine.Patterns.tagName = compiled.tagName
  engine.Patterns.className = compiled.className
  engine.Patterns.attribute = compiled.attribute
  engine.customSyntax =
    engine.CFG.operators !== engine.registeredSyntax.operators ||
    engine.CFG.combinators !== engine.registeredSyntax.combinators
}
