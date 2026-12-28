import type { AstNode, RuleContext } from '../../lib/rule-types.mts'

const PROCESS_RUNNERS = new Set([
  'spawn',
  'spawnSync',
  'execFile',
  'execFileSync',
  'exec',
  'execSync',
  'run',
  'runBounded',
  'runProcess',
])

function reportShortTimeoutInObject(
  arg: AstNode | null | undefined,
  context: RuleContext,
): void {
  if (arg?.type !== 'ObjectExpression') {
    return
  }
  for (const prop of arg.properties) {
    if (prop.type !== 'Property') {
      continue
    }
    const keyName =
      prop.key.type === 'Identifier'
        ? prop.key.name
        : prop.key.type === 'Literal'
          ? String(prop.key.value)
          : ''
    if (
      keyName === 'timeout' &&
      prop.value.type === 'Literal' &&
      typeof prop.value.value === 'number' &&
      prop.value.value < 15_000
    ) {
      context.report({ node: prop, messageId: 'shortTimeout' })
    }
  }
}

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      shortTimeout:
        'PowerShell process timeouts must be at least 15000ms to avoid Windows cold-start flakes.',
    },
  },
  create(context: RuleContext) {
    return {
      CallExpression(node: AstNode<'CallExpression'>) {
        const calleeName =
          node.callee.type === 'Identifier' ? node.callee.name : null
        if (!calleeName || !PROCESS_RUNNERS.has(calleeName)) {
          return
        }
        const cmd = node.arguments[0]
        if (
          cmd?.type !== 'Literal' ||
          typeof cmd.value !== 'string' ||
          !/^(?:powershell|pwsh)(?:\.exe)?$/i.test(cmd.value)
        ) {
          return
        }
        for (const arg of node.arguments.slice(1)) {
          reportShortTimeoutInObject(arg as AstNode, context)
        }
      },
    }
  },
}
