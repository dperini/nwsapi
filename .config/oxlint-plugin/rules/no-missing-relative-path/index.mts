import { existsSync } from 'node:fs'
import path from 'node:path'
import type { AstNode, RuleContext } from '../../lib/rule-types.mts'

function resolveWithExtensions(target: string, specifier: string): boolean {
  if (existsSync(target)) {
    return true
  }
  for (const ext of ['.js', '.mjs', '.cjs', '.mts', '.ts', '.d.ts', '.json']) {
    if (existsSync(target + ext)) {
      return true
    }
  }
  if (specifier.endsWith('.js')) {
    const stem = target.slice(0, -3)
    for (const ext of ['.d.ts', '.mts', '.ts']) {
      if (existsSync(stem + ext)) {
        return true
      }
    }
  }
  return false
}

function resolveTarget(fromFile: string, rawSpecifier: string): boolean {
  const specifier = rawSpecifier.split('?')[0] ?? rawSpecifier
  const base = path.dirname(fromFile)
  const target = path.resolve(base, specifier)
  if (resolveWithExtensions(target, specifier)) {
    return true
  }
  for (const idx of ['index.js', 'index.mts', 'index.ts']) {
    if (existsSync(path.join(target, idx))) {
      return true
    }
  }
  const normalizedFrom = fromFile.replace(/\\/g, '/')
  const srcIdx = normalizedFrom.lastIndexOf('/src/')
  if (srcIdx >= 0) {
    const repoRoot = normalizedFrom.slice(0, srcIdx)
    const distFile = path.join(
      repoRoot,
      'dist',
      normalizedFrom.slice(srcIdx + 5),
    )
    const distTarget = path.resolve(path.dirname(distFile), specifier)
    if (existsSync(distTarget)) {
      return true
    }
    if (
      normalizedFrom.slice(srcIdx).startsWith('/src/core/') ||
      normalizedFrom.slice(srcIdx).startsWith('/src/adapter/')
    ) {
      const rootSrcTarget = path.resolve(path.join(repoRoot, 'src'), specifier)
      if (resolveWithExtensions(rootSrcTarget, specifier)) {
        return true
      }
    }
  }
  return false
}

function isImportMetaUrl(node: AstNode | null | undefined): boolean {
  return (
    node?.type === 'MemberExpression' &&
    !node.computed &&
    node.property.type === 'Identifier' &&
    node.property.name === 'url' &&
    node.object.type === 'MetaProperty' &&
    node.object.meta.name === 'import' &&
    node.object.property.name === 'meta'
  )
}

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      missingRelativePath:
        "Relative target '{{specifier}}' does not exist on disk.",
    },
  },
  create(context: RuleContext) {
    const filename = context.filename
    if (!path.isAbsolute(filename)) {
      return {}
    }
    const check = (node: AstNode, specifier: unknown) => {
      if (typeof specifier !== 'string') {
        return
      }
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
        return
      }
      if (specifier.includes('*') || /(?:^|\/)dist\//.test(specifier)) {
        return
      }
      if (
        filename
          .replace(/\\/g, '/')
          .endsWith('/src/adapter/dom-selector.mts') &&
        (specifier === '../nwsapi.js' ||
          specifier === '../modules/nwsapi-legacy.js')
      ) {
        return
      }
      if (!resolveTarget(filename, specifier)) {
        context.report({
          node,
          messageId: 'missingRelativePath',
          data: { specifier },
        })
      }
    }
    return {
      ImportDeclaration(node: AstNode<'ImportDeclaration'>) {
        check(node.source, node.source.value)
      },
      ExportNamedDeclaration(node: AstNode<'ExportNamedDeclaration'>) {
        if (node.source) {
          check(node.source, node.source.value)
        }
      },
      ExportAllDeclaration(node: AstNode<'ExportAllDeclaration'>) {
        check(node.source, node.source.value)
      },
      ImportExpression(node: AstNode<'ImportExpression'>) {
        if (node.source.type === 'Literal') {
          check(node.source, node.source.value)
        }
      },
      CallExpression(node: AstNode<'CallExpression'>) {
        if (
          node.callee.type === 'Identifier' &&
          node.callee.name === 'require' &&
          node.arguments[0]?.type === 'Literal'
        ) {
          check(node.arguments[0], node.arguments[0].value)
        }
      },
      NewExpression(node: AstNode<'NewExpression'>) {
        if (
          node.callee.type === 'Identifier' &&
          node.callee.name === 'URL' &&
          node.arguments[0]?.type === 'Literal' &&
          isImportMetaUrl(node.arguments[1])
        ) {
          const normalized = filename.replace(/\\/g, '/')
          if (
            normalized.includes('/test/unit/') &&
            node.parent?.type === 'MemberExpression'
          ) {
            return
          }
          if (
            node.parent?.type === 'CallExpression' &&
            node.parent.callee.type === 'Identifier' &&
            node.parent.callee.name === 'createRequire' &&
            typeof node.arguments[0].value === 'string' &&
            existsSync(
              path.dirname(
                path.resolve(path.dirname(filename), node.arguments[0].value),
              ),
            )
          ) {
            return
          }
          check(node.arguments[0], node.arguments[0].value)
        }
      },
    }
  },
}
