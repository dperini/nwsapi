import type { AstNode, RuleContext } from '../../lib/rule-types.mts'

const BURNDOWN_NAME_RE =
  /^(?:KNOWN_VIOLATIONS|PENDING_MIGRATION|BURNDOWN_LIST|DEFERRED_VIOLATIONS|LEGACY_EXEMPTIONS)$/

const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow burn-down exemption lists in check scripts. Fix violations instead of exempting them.',
      category: 'Best Practices',
      recommended: true,
    },
    messages: {
      noBurndown:
        'Burn-down list declaration `{{name}}` is forbidden. Fix violations before enabling the check.',
    },
    schema: [],
  },

  create(context: RuleContext) {
    const filename = context.filename ?? context.getFilename?.() ?? ''
    if (
      /\/test\//.test(filename) ||
      /\.test\.(?:[mc]?[jt]s)$/.test(filename) ||
      filename.includes('no-burn-down-lists')
    ) {
      return {}
    }
    return {
      VariableDeclarator(node: AstNode<'VariableDeclarator'>) {
        if (
          node.id.type === 'Identifier' &&
          BURNDOWN_NAME_RE.test(node.id.name)
        ) {
          context.report({
            node: node.id,
            messageId: 'noBurndown',
            data: { name: node.id.name },
          })
        }
      },
    }
  },
}

export default rule
