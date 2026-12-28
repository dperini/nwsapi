import type { AstNode, RuleContext } from '../../lib/rule-types.mts'

const rule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow dynamic import() in statically loaded modules.',
      category: 'Best Practices',
      recommended: true,
    },
    messages: {
      noDynamicImport:
        'Use a static top-level import instead of dynamic import().',
    },
    schema: [],
  },

  create(context: RuleContext) {
    return {
      ImportExpression(node: AstNode<'ImportExpression'>) {
        context.report({
          node,
          messageId: 'noDynamicImport',
        })
      },
    }
  },
}

export default rule
