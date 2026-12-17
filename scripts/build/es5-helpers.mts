import { parse } from 'acorn'
import type {
  FunctionDeclaration,
  FunctionExpression,
  Node,
  VariableDeclarator,
} from 'acorn'

export const FORBIDDEN_SWC_HELPER_PATTERNS = [
  /^_array_like_to_array$/,
  /^_array_with_holes$/,
  /^_array_without_holes$/,
  /^_async_to_generator$/,
  /^_class_call_check$/,
  /^_create_class$/,
  /^_create_for_of_iterator_helper$/,
  /^_define_property$/,
  /^_get_prototype_of$/,
  /^_inherits$/,
  /^_iterable_to_array$/,
  /^_iterable_to_array_limit$/,
  /^_non_iterable_rest$/,
  /^_non_iterable_spread$/,
  /^_object_spread$/,
  /^_object_spread_props$/,
  /^_possible_constructor_return$/,
  /^_sliced_to_array$/,
  /^_to_consumable_array$/,
  /^_ts_/,
  /^_type_of$/,
  /^_unsupported_iterable_to_array$/,
] as const

export function isSwcHelperName(name: string): boolean {
  return FORBIDDEN_SWC_HELPER_PATTERNS.some(pattern => pattern.test(name))
}

export function collectDeclaredBindings(
  source: string,
  sourceType: 'script' | 'module' = 'script',
): string[] {
  const names = new Set<string>()
  const ast = parse(source, { ecmaVersion: 'latest', sourceType })
  const visit = (node: Node) => {
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'VariableDeclarator'
    ) {
      const id = (
        node as FunctionDeclaration | FunctionExpression | VariableDeclarator
      ).id
      if (id?.type === 'Identifier') {
        names.add(id.name)
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) {
          if (child && typeof child === 'object' && 'type' in child) {
            visit(child as Node)
          }
        }
      } else if (value && typeof value === 'object' && 'type' in value) {
        visit(value as Node)
      }
    }
  }
  visit(ast)
  return [...names].toSorted((left, right) => left.localeCompare(right))
}

export function findEs5Helpers(
  source: string,
  sourceType: 'script' | 'module' = 'script',
): string[] {
  return collectDeclaredBindings(source, sourceType).filter(isSwcHelperName)
}

export function checkEs5Helpers(
  source: string,
  label = 'dist/nwsapi.js',
): string[] {
  const found = findEs5Helpers(
    source,
    label.endsWith('.mjs') ? 'module' : 'script',
  )
  if (found.length > 0) {
    throw new Error(
      `Forbidden SWC ES5 runtime helper(s) emitted into ${label}: ${found.join(', ')}`,
    )
  }
  return found
}
