import type { AstNode, RuleContext } from '../../lib/rule-types.mts'

function isNullLiteral(node: AstNode): boolean {
  return node.type === 'Literal' && node.value === null && !('regex' in node)
}

function isProtoKey(key: AstNode): boolean {
  return (
    (key.type === 'Identifier' && key.name === '__proto__') ||
    (key.type === 'Literal' && key.value === '__proto__')
  )
}

const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid `{ __proto__: null }` and `Object.create(null)` because V8 keeps them in slow dictionary mode.',
      category: 'Performance',
      recommended: true,
    },
    fixable: undefined,
    messages: {
      slowNullPrototype:
        'Avoid `{ __proto__: null }` and `Object.create(null)` because V8 keeps them in slow dictionary mode. Use `Object.setPrototypeOf({ ... }, null)`, a null-protoed class (`Object.setPrototypeOf(Cls.prototype, null)`), or a plain object literal for fixed own properties.',
    },
    schema: [],
  },

  create(context: RuleContext) {
    return {
      ObjectExpression(node: AstNode<'ObjectExpression'>) {
        for (let i = 0, { length } = node.properties; i < length; i += 1) {
          const property = node.properties[i]
          if (
            property &&
            property.type === 'Property' &&
            !property.computed &&
            !property.shorthand &&
            !property.method &&
            isProtoKey(property.key) &&
            isNullLiteral(property.value)
          ) {
            context.report({
              node,
              messageId: 'slowNullPrototype',
            })
            return
          }
        }
      },

      CallExpression(node: AstNode<'CallExpression'>) {
        const callee = node.callee
        if (
          callee.type !== 'MemberExpression' ||
          callee.computed ||
          callee.object.type !== 'Identifier' ||
          callee.object.name !== 'Object' ||
          callee.property.type !== 'Identifier' ||
          callee.property.name !== 'create'
        ) {
          return
        }
        const firstArgument = node.arguments[0]
        if (firstArgument && isNullLiteral(firstArgument)) {
          context.report({
            node,
            messageId: 'slowNullPrototype',
          })
        }
      },
    }
  },
}

// Oxlint plugin contract requires default-exported rule object.
export default rule
