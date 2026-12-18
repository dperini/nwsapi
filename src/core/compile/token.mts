import { compileAdjacent } from './adjacent.mts'
import { compileAncestor } from './ancestor.mts'
import { compileAttribute } from './attribute/compile.mts'
import { compileChild } from './child.mts'
import { compileClass } from './class.mts'
import { compileExtension } from './extension.mts'
import { compileId } from './id.mts'
import { compileNamespace } from './namespace.mts'
import { compilePseudo } from './pseudo/dispatch.mts'
import { compileSibling } from './sibling/compile.mts'
import type { CompileState } from './state.mts'
import { compileType } from './type.mts'
import { compileUniversal } from './universal.mts'
import { compileUnknown } from './unknown.mts'
export function compileToken(state: CompileState) {
  switch (state.symbol) {
    case 42:
      return compileUniversal(state)
    case 35:
      return compileId(state)
    case 46:
      return compileClass(state)
    case 124:
      return compileNamespace(state)
    case 91:
      return compileAttribute(state)
    case 126:
      return compileSibling(state)
    case 43:
      return compileAdjacent(state)
    case 9:
    case 32:
      return compileAncestor(state)
    case 62:
      return compileChild(state)
    default:
      return compileOtherToken(state)
  }
}

export function compileOtherToken(state: CompileState) {
  if (
    state.symbol === 95 ||
    state.symbol === 92 ||
    state.symbol === 45 ||
    state.symbol > 0x9f ||
    (state.symbol >= 65 && state.symbol <= 90) ||
    (state.symbol >= 97 && state.symbol <= 122)
  ) {
    return compileType(state)
  }
  if ((state.selector[0] as string) in state.engine.Combinators) {
    return compileExtension(state)
  }
  return state.symbol === 58 ? compilePseudo(state) : compileUnknown(state)
}
