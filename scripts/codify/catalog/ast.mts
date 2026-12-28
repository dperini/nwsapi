import { stripTypeScriptTypes } from 'node:module'
import { parse } from 'acorn'
import type { CommandEntry } from '../../develop/lookup/run.mts'

export type LooseAstNode = { type: string; [key: string]: unknown }

export interface ScriptAstMetadata {
  exports: string[]
  commandMeta?:
    | Partial<Pick<CommandEntry, 'description' | 'category' | 'dryRun'>>
    | undefined
  flagCount: number
}

export function walkAst(
  node: LooseAstNode,
  visit: (node: LooseAstNode) => void,
): void {
  visit(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) {
        if (child && typeof child === 'object' && 'type' in child) {
          walkAst(child as LooseAstNode, visit)
        }
      }
    } else if (value && typeof value === 'object' && 'type' in value) {
      walkAst(value as LooseAstNode, visit)
    }
  }
}

export function unwrapAstExpression(
  node: LooseAstNode | undefined,
): LooseAstNode | undefined {
  let current = node
  while (
    current &&
    (current.type === 'TSAsExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'ParenthesizedExpression')
  ) {
    current = current['expression'] as LooseAstNode | undefined
  }
  return current
}

export function astPropertyKey(
  node: LooseAstNode | undefined,
): string | undefined {
  if (!node) {
    return undefined
  }
  if (node.type === 'Identifier') {
    return String(node['name'])
  }
  if (node.type === 'Literal') {
    return String(node['value'])
  }
  return undefined
}

export function extractCommandMetaFromAstObject(
  obj: LooseAstNode,
): Partial<Pick<CommandEntry, 'description' | 'category' | 'dryRun'>> {
  const meta: Partial<
    Pick<CommandEntry, 'description' | 'category' | 'dryRun'>
  > = {}
  const props = (obj['properties'] as LooseAstNode[] | undefined) ?? []
  for (const prop of props) {
    if (prop.type !== 'Property') {
      continue
    }
    const key = astPropertyKey(prop['key'] as LooseAstNode | undefined)
    const val = unwrapAstExpression(prop['value'] as LooseAstNode | undefined)
    if (!key || !val || val.type !== 'Literal') {
      continue
    }
    if (key === 'description' && typeof val['value'] === 'string') {
      meta.description = val['value']
    } else if (key === 'category' && typeof val['value'] === 'string') {
      meta.category = val['value']
    } else if (key === 'dryRun' && typeof val['value'] === 'boolean') {
      meta.dryRun = val['value']
    }
  }
  return meta
}

export function inspectScriptAst(source: string): ScriptAstMetadata {
  const ast = parse(stripTypeScriptTypes(source), {
    ecmaVersion: 'latest',
    sourceType: 'module',
  }) as unknown as LooseAstNode
  const exports = new Set<string>()
  let commandMeta:
    | Partial<Pick<CommandEntry, 'description' | 'category' | 'dryRun'>>
    | undefined
  const cliFlags = new Set<string>()

  const body = (ast['body'] as LooseAstNode[] | undefined) ?? []
  for (const stmt of body) {
    if (stmt.type !== 'ExportNamedDeclaration') {
      continue
    }
    const decl = stmt['declaration'] as LooseAstNode | undefined
    if (decl?.type === 'FunctionDeclaration') {
      const name = astPropertyKey(decl['id'] as LooseAstNode | undefined)
      if (name) {
        exports.add(name)
      }
    } else if (decl?.type === 'VariableDeclaration') {
      const decls = (decl['declarations'] as LooseAstNode[] | undefined) ?? []
      for (const item of decls) {
        const name = astPropertyKey(item['id'] as LooseAstNode | undefined)
        if (name) {
          exports.add(name)
        }
        if (name === 'commandMeta') {
          const init = unwrapAstExpression(
            item['init'] as LooseAstNode | undefined,
          )
          if (init?.type === 'ObjectExpression') {
            commandMeta = extractCommandMetaFromAstObject(init)
          }
        }
      }
    }
  }

  walkAst(ast, node => {
    if (node.type !== 'CallExpression') {
      return
    }
    const callee = node['callee'] as LooseAstNode | undefined
    const calleeName = astPropertyKey(callee)
    if (calleeName === 'flag' || calleeName === 'option') {
      const args = (node['arguments'] as LooseAstNode[] | undefined) ?? []
      for (const arg of args) {
        if (
          arg.type === 'Literal' &&
          typeof arg['value'] === 'string' &&
          arg['value'].startsWith('-')
        ) {
          cliFlags.add(arg['value'])
        }
      }
    }
  })

  return {
    exports: [...exports].toSorted((a, b) => a.localeCompare(b)),
    commandMeta,
    flagCount: cliFlags.size,
  }
}
