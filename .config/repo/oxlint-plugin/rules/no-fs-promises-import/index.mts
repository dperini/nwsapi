import type { AstNode, RuleContext } from '../../lib/rule-types.mts'

const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Use `import { promises as fs } from "node:fs"` instead of importing from "node:fs/promises".',
      category: 'Best Practices',
      recommended: true,
    },
    messages: {
      noFsPromises:
        'Import `promises as fs` from `node:fs` instead of `node:fs/promises`.',
    },
    schema: [],
  },

  create(context: RuleContext) {
    return {
      ImportDeclaration(node: AstNode<'ImportDeclaration'>) {
        if (
          node.source.value === 'node:fs/promises' ||
          node.source.value === 'fs/promises'
        ) {
          context.report({
            node: node.source,
            messageId: 'noFsPromises',
          })
        }
      },
    }
  },
}

export default rule
