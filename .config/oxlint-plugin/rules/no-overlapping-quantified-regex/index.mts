import { analyzeRegexPattern } from '../../lib/regex-safety.mts'
import type { AstNode, RuleContext } from '../../lib/rule-types.mts'

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      unsafeRegex: 'Potentially catastrophic quantified regex ({{reason}}).',
    },
  },
  create(context: RuleContext) {
    const env = new Map<string, string>()
    const objs = new Map<string, Map<string, string>>()

    const evalMemberOrBinary = (node: AstNode): string | null => {
      if (node.type === 'BinaryExpression' && node.operator === '+') {
        const left = evalStr(node.left as AstNode)
        const right = evalStr(node.right as AstNode)
        return left !== null && right !== null ? left + right : null
      }
      if (
        node.type === 'MemberExpression' &&
        !node.computed &&
        node.object.type === 'Identifier' &&
        node.property.type === 'Identifier'
      ) {
        return objs.get(node.object.name)?.get(node.property.name) ?? null
      }
      return null
    }

    const evalStr = (node: AstNode | null | undefined): string | null => {
      if (!node) {
        return null
      }
      if (node.type === 'Literal' && typeof node.value === 'string') {
        return node.value
      }
      if (node.type === 'Identifier' && env.has(node.name)) {
        return env.get(node.name) ?? null
      }
      return evalMemberOrBinary(node)
    }

    const check = (node: AstNode, pattern: string, flags = '') => {
      const hits = analyzeRegexPattern(pattern, flags)
      if (hits.length > 0) {
        context.report({
          node,
          messageId: 'unsafeRegex',
          data: { reason: hits[0]! },
        })
      }
    }

    return {
      VariableDeclarator(node: AstNode<'VariableDeclarator'>) {
        if (node.id.type !== 'Identifier' || !node.init) {
          return
        }
        const val = evalStr(node.init)
        if (val !== null) {
          env.set(node.id.name, val)
        } else if (node.init.type === 'ObjectExpression') {
          const map = new Map<string, string>()
          for (const prop of node.init.properties) {
            if (prop.type !== 'Property') {
              continue
            }
            const key =
              prop.key.type === 'Identifier'
                ? prop.key.name
                : prop.key.type === 'Literal'
                  ? String(prop.key.value)
                  : null
            const pv = evalStr(prop.value)
            if (key && pv !== null) {
              map.set(key, pv)
            }
          }
          if (map.size > 0) {
            objs.set(node.id.name, map)
          }
        }
      },
      Literal(node: AstNode<'Literal'>) {
        if ('regex' in node && node.regex) {
          check(node, node.regex.pattern, node.regex.flags)
        }
      },
      CallExpression(node: AstNode<'CallExpression'>) {
        if (
          node.callee.type === 'Identifier' &&
          node.callee.name === 'RegExp'
        ) {
          const pat = evalStr(node.arguments[0] as AstNode)
          if (pat !== null) {
            const flags = evalStr(node.arguments[1] as AstNode) ?? ''
            check(node, pat, flags)
          }
        }
      },
      NewExpression(node: AstNode<'NewExpression'>) {
        if (
          node.callee.type === 'Identifier' &&
          node.callee.name === 'RegExp'
        ) {
          const pat = evalStr(node.arguments[0] as AstNode)
          if (pat !== null) {
            const flags = evalStr(node.arguments[1] as AstNode) ?? ''
            check(node, pat, flags)
          }
        }
      },
    }
  },
}
