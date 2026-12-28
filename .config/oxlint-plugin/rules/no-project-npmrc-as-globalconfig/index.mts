import type { AstNode, RuleContext } from '../../lib/rule-types.mts'

function containsProjectNpmrc(node: AstNode | null | undefined): boolean {
  if (!node || typeof node !== 'object') {
    return false
  }
  if (
    node.type === 'Literal' &&
    typeof node.value === 'string' &&
    (node.value === '.npmrc' ||
      node.value.endsWith('/.npmrc') ||
      node.value.endsWith('\\.npmrc'))
  ) {
    return true
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent') {
      continue
    }
    if (Array.isArray(value)) {
      if (value.some(item => containsProjectNpmrc(item as AstNode))) {
        return true
      }
    } else if (value && typeof (value as AstNode).type === 'string') {
      if (containsProjectNpmrc(value as AstNode)) {
        return true
      }
    }
  }
  return false
}

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      projectNpmrcGlobalconfig:
        'Never pass a project .npmrc as --globalconfig or NPM_CONFIG_GLOBALCONFIG; use an isolated temporary config file.',
    },
  },
  create(context: RuleContext) {
    return {
      Literal(node: AstNode<'Literal'>) {
        if (
          typeof node.value === 'string' &&
          /--globalconfig(?:=|\s+).*\.npmrc\b/.test(node.value)
        ) {
          context.report({ node, messageId: 'projectNpmrcGlobalconfig' })
        }
      },
      ArrayExpression(node: AstNode<'ArrayExpression'>) {
        const elems = node.elements
        for (let i = 0; i < elems.length - 1; i += 1) {
          const cur = elems[i]
          const next = elems[i + 1]
          if (
            cur?.type === 'Literal' &&
            cur.value === '--globalconfig' &&
            containsProjectNpmrc(next as AstNode)
          ) {
            context.report({
              node: next as AstNode,
              messageId: 'projectNpmrcGlobalconfig',
            })
          }
        }
      },
      Property(node: AstNode<'Property'>) {
        const key =
          node.key.type === 'Identifier'
            ? node.key.name
            : node.key.type === 'Literal'
              ? String(node.key.value)
              : ''
        if (
          (key === 'NPM_CONFIG_GLOBALCONFIG' ||
            key === 'npm_config_globalconfig') &&
          containsProjectNpmrc(node.value)
        ) {
          context.report({
            node: node.value,
            messageId: 'projectNpmrcGlobalconfig',
          })
        }
      },
    }
  },
}
