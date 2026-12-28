import type {
  EngineState,
  CompiledResolver,
  ElementCallback,
  EngineContext,
} from '../state/types.mts'
import { selectCandidates } from './candidates.mts'

export function collect(
  engine: EngineState,
  selectors: string[],
  context: EngineContext,
  callback: ElementCallback,
  relative?: boolean | undefined,
  firstOnly?: boolean | undefined,
  existenceOnly?: boolean | undefined,
  planOnly?: boolean | undefined,
) {
  var i: number,
    l: number,
    seen: Record<string, boolean> = {},
    token: string[] = ['', '*', '*'],
    optimized = Array<string>(selectors.length),
    factory = Array<CompiledResolver | null>(selectors.length),
    candidates: ArrayLike<Element>,
    nodeset = Array<string>(selectors.length),
    results: Element[] = [],
    type

  for (i = 0, l = selectors.length; l > i; ++i) {
    optimized[i] = selectors[i]!
  }

  for (i = 0, l = selectors.length; l > i; ++i) {
    if (!seen[selectors[i]!] && (seen[selectors[i]!] = true)) {
      optimizeCandidateToken()
      // Class lookup narrows candidates; the attribute resolver still
      // checks case and values, including in quirks mode.
      {
        routeAttributeSelector()
      }
    }

    // unescape before recording the token: 'nodeset' is what a later
    // run rebuilds its candidate list from, so the two must agree
    token[2] = engine.unescapeIdentifier(token[2]!)
    nodeset[i] = token[1]! + token[2]!
    factory[i] = engine.compile(
      optimized[i]!,
      existenceOnly || !firstOnly,
      null,
      relative,
      existenceOnly,
    )

    if (firstOnly || planOnly) {
      continue
    }

    candidates = selectCandidates(
      engine,
      token[1]! + token[2]!,
      context,
      factory[i] !== null,
    )
    if (factory[i]!) {
      factory[i]!(candidates, callback, context, results)
    } else {
      engine.concatList(results, candidates)
    }
  }

  if (l > 1) {
    results.sort(engine.documentOrder)
    engine.hasDupes && (results = engine.unique(results))
  }

  return {
    factory: factory,
    nodeset: nodeset,
    optimized: optimized,
    results: results,
  }

  function optimizeCandidateToken() {
    type = selectors[i]!.match(engine.reOptimizer)
    // Escaped delimiters can resemble a terminal tag inside an attribute.
    // Compile escaped selectors intact instead of narrowing that token.
    if (
      type &&
      type[1] != ':' &&
      selectors[i]!.indexOf('\\') < 0 &&
      (token = type)
    ) {
      token[1]! || (token[1] = '*')
      optimized[i] = engine.optimize(optimized[i]!, token as RegExpMatchArray)
    } else if (
      (type = selectors[i]!.match(engine.Patterns['className']!)) &&
      type[0] == selectors[i]! &&
      type[2] == '' &&
      type[1]!.includes('\\')
    ) {
      // A standalone escaped class is safe to use as a candidate seed.
      // Keep the original selector for compilation and unescape only its token.
      token = ['', '.', type[1]!]
    } else {
      token = ['', '*', '*']
      // A terminal union of types can fetch its alternatives instead
      // of every element. Keep the complete predicate in the resolver,
      // including any compound or ancestor constraints around the list.
      type =
        /:(?:is|where)\(([a-z][a-z0-9-]*(?:[\t\n\f\r ]*,[\t\n\f\r ]*[a-z][a-z0-9-]*)+)\)$/.exec(
          selectors[i]!,
        )
      if (
        !firstOnly &&
        type &&
        /^[.#*\w\t\n\f\r >+~-]*$/.test(selectors[i]!.slice(0, type.index))
      ) {
        token = ['', '?', type[1]!]
      }
    }
  }

  function routeAttributeSelector() {
    if (
      engine.HTML_DOCUMENT &&
      !engine.Config.LEGACY &&
      (type = selectors[i]!.match(engine.Patterns['attribute']!)) &&
      type[0] == selectors[i]! &&
      type[1] == 'class' &&
      type[2] == '~=' &&
      type[4] &&
      type[5] != 'i' &&
      !/[\t\n\f\r ]/.test(engine.unescapeIdentifier(type[4])) &&
      engine.Operators['~=']!.p1 == '(^|[\\t\\n\\f\\r ])' &&
      engine.Operators['~=']!.p2 == '([\\t\\n\\f\\r ]|$)' &&
      engine.Operators['~=']!.p3 == 'true'
    ) {
      token = ['', '.', type[4]]
    }
  }
}
