import type { InstalledQuery } from '../dom/install.mts'
import type { EngineContext } from '../state/types.mts'

export function createNativeTraversal(
  query: InstalledQuery,
): (
  direction: 'up' | 'down' | 'next' | 'previous',
  expression: string | number | null | undefined,
  node: Node,
) => Element | null | undefined {
  return (direction, expression, node) => {
    let mode: string
    let selector: string
    if (direction === 'down' && expression == null) {
      mode = 'none'
      selector = '*'
    } else if (typeof expression === 'number') {
      if (!Number.isSafeInteger(expression) || expression < 0) {
        return null
      }
      mode = `index:${expression}`
      selector = '*'
    } else if (typeof expression === 'string') {
      mode = 'selector'
      selector = expression
    } else {
      mode = 'index:0'
      selector = '*'
    }
    if (node.nodeType !== 1 && node.nodeType !== 9) {
      return undefined
    }
    const result = query(
      `traverse:${direction}:${mode}`,
      selector,
      node as EngineContext,
    )
    return result === undefined ? undefined : (result[0] ?? null)
  }
}
