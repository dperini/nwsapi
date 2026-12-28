import type { AstNode, RuleContext } from '../../lib/rule-types.mts'

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      unsafeSplit:
        "Use .split(/\\r?\\n/) instead of .split('\\n') to handle Windows CRLF output.",
    },
  },
  create(context: RuleContext) {
    return {
      CallExpression(node: AstNode<'CallExpression'>) {
        if (
          node.callee.type === 'MemberExpression' &&
          !node.callee.computed &&
          node.callee.property.type === 'Identifier' &&
          node.callee.property.name === 'split' &&
          node.arguments.length === 1 &&
          node.arguments[0]?.type === 'Literal' &&
          node.arguments[0].value === '\n'
        ) {
          context.report({ node, messageId: 'unsafeSplit' })
        }
      },
    }
  },
}
