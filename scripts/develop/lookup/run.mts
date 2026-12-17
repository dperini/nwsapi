import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { argument, flag, option } from '@optique/core/primitives'
import { integer, string } from '@optique/core/valueparser'
import {
  loadCommandRegistry,
  rankCommandIntent,
  type CommandEntry,
  type CommandRegistry,
} from '../../codify/intent.mts'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, emitResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export { loadCommandRegistry, type CommandEntry, type CommandRegistry }

export function scoreCommand(entry: CommandEntry, tokens: string[]): number {
  const ranked = rankCommandIntent([entry], tokens.join(' '), 1)
  return ranked[0]?.score ?? 0
}

export function lookupCommands(
  intent: string,
  options: { root?: string; limit?: number | undefined } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const limit = options.limit ?? 8
  const registry = loadCommandRegistry(root)
  const matches = rankCommandIntent(registry.commands, intent, limit)
  return createResult({
    command: 'wiz lookup',
    status: matches.length > 0 ? 'passed' : 'failed',
    startedAt,
    findings:
      matches.length > 0
        ? []
        : [
            {
              severity: 'warning',
              code: 'NO_COMMAND_MATCH',
              message: `No declared command matched intent "${intent}".`,
            },
          ],
    data: { intent, matches },
    nextAction: matches[0]
      ? matches[0].invocation
      : 'pnpm run wiz --list --json',
  })
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const normalized = args[0] === '--' ? args.slice(1) : args
  const values = runCli(
    object({
      intent: optional(argument(string())),
      limit: withDefault(option('--limit', integer({ min: 1, max: 50 })), 8),
      json: withDefault(flag('--json'), false),
    }),
    'wiz lookup',
    normalized,
    {
      brief: message`Find repository commands matching an engineering intent from .config/commands.json.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = lookupCommands(values.intent ?? '', {
    root,
    limit: values.limit,
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
