import type { CompileState } from './state.mts'
import { compileToken } from './token.mts'
import { compileMixed } from './mixed.mts'
import { compileSiblingPrefix } from './sibling/prefix.mts'
import { orderGuards } from './guards.mts'
import type {
  EngineState,
  CompilerAncestry,
  CompilerContext,
  ElementCallback,
} from '../state/types.mts'

export function compileSelector(
  engine: EngineState,
  expression: string,
  source: string,
  mode: boolean | null,
  callback: boolean | ElementCallback,
  ancestry?: CompilerAncestry,
  compiler?: CompilerContext,
) {
  const initialAncestry = ancestry || { required: [], pending: [], walk: false }
  const read = engine.Config.LEGACY
    ? engine.legacyHooks!.read
    : mode === false
      ? engine.readGuarded
      : engine.readDirect
  const state = {
    engine,
    expression,
    source,
    mode,
    callback,
    ancestry: initialAncestry,
    compiler,
    a: 0,
    b: 0,
    n: undefined as unknown as string[],
    f: false,
    k: 0,
    previousErrors: engine.errors,
    compat: '',
    name: '',
    NS: false,
    attributeSource: '',
    attributeGuard: '',
    attributePattern: '',
    expr: undefined,
    value: '',
    match: undefined,
    pendingTag: '',
    firstChildOnly: false,
    classTests: undefined as unknown as string[],
    classIndex: 0,
    result: undefined as unknown as CompileState['result'],
    status: false,
    symbol: 0,
    test: undefined,
    type: '',
    selector: expression,
    shadow: expression.indexOf(':') >= 0 && engine.hasHost(expression),
    pseudo: undefined as unknown as CompileState['pseudo'],
    vars: undefined,
    argument: null,
    flag: '',
    nested: '',
    read,
  } as CompileState
  state.selector = state.engine.selectorComments(state.selector)
  state.selector = state.engine.normalizeCombinators(state.selector)
  state.selector = orderGuards(engine, state.selector)
  const mixed = compileMixed(state)
  if (mixed !== null) {
    return mixed
  }
  const siblingPrefix = compileSiblingPrefix(state)
  if (siblingPrefix !== null) {
    return siblingPrefix
  }
  if (state.ancestry.reuse && !state.engine.canReuseAncestor(state.selector)) {
    state.ancestry.reuse = ''
  }
  selector_recursion_label: while (state.selector) {
    ++state.k

    // get namespace prefix if present or get first char of selector
    state.symbol = state.selector.charCodeAt(0)
    // Only ASCII word or universal prefixes can enter the namespace rule.
    {
      classifyNamespace()
    }

    const result = compileToken(state)
    if (result === false) {
      break selector_recursion_label
    }
    if (result !== undefined) {
      return result
    }
    // end of switch symbol

    if (!state.match) {
      state.engine.emit("'" + state.expression + "'" + state.engine.qsInvalid)
      return ''
    }

    // pop last component
    state.selector = state.match.pop()!
  }
  if (state.pendingTag) {
    state.source = state.pendingTag + state.source + '}'
  }
  return state.engine.errors == state.previousErrors ? state.source : ''

  function classifyNamespace() {
    if (
      (state.symbol == 42 /* '*' */ ||
        state.symbol == 95 /* '_' */ ||
        (state.symbol >= 48 /* '0' */ && state.symbol <= 57) /* '9' */ ||
        (state.symbol >= 65 /* 'A' */ && state.symbol <= 90) /* 'Z' */ ||
        (state.symbol >= 97 /* 'a' */ && state.symbol <= 122)) /* 'z' */ &&
      state.engine.STD.apimethods.test(state.selector)
    ) {
      state.symbol = 124 /* '|' */
    }
  }
}
