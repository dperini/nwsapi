import { spawnSync } from 'node:child_process'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { multiple, withDefault } from '@optique/core/modifiers'
import { argument, flag, option } from '@optique/core/primitives'
import { integer, string } from '@optique/core/valueparser'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, emitResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'
import {
  applyIntentBonuses,
  buildDocumentTokens,
  computeTermScore,
  loadCommandRegistry,
  normalizeIntentText,
  rankCommandIntent,
  tokenizeIntent,
  type RoutedCommand,
} from './intent.mts'

export {
  applyIntentBonuses,
  buildDocumentTokens,
  computeTermScore,
  normalizeIntentText,
  rankCommandIntent,
  tokenizeIntent,
  type RoutedCommand,
}

export function routeCommandIntent(
  intent: string,
  options: { root?: string; limit?: number | undefined } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const limit = options.limit ?? 8
  const registry = loadCommandRegistry(root)
  const matches = rankCommandIntent(registry.commands, intent, limit)
  const findings: ResultFinding[] =
    matches.length > 0
      ? []
      : [
          {
            severity: 'warning',
            code: 'NO_COMMAND_MATCH',
            message: `No canonical command matched intent "${intent}".`,
          },
        ]
  return createResult({
    command: 'do',
    status: matches.length > 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { intent, matches },
    nextAction: matches[0]
      ? matches[0].invocation
      : 'pnpm run wiz --list --json',
  })
}

const ROUTE_FLAGS = new Set(['--exec', '--json', '--limit', '-h', '--help'])

export function isRouteFlag(arg: string | undefined): boolean {
  if (!arg) {
    return false
  }
  return ROUTE_FLAGS.has(arg) || arg.startsWith('--limit=')
}

export function splitRouteArgs(args: readonly string[]): {
  routerArgs: string[]
  execArgs: string[]
} {
  const trimmed = args[0] === '--' ? args.slice(1) : [...args]
  const routerArgs: string[] = []
  for (let index = 0; index < trimmed.length; index++) {
    const arg = trimmed[index]!
    if (arg === '--') {
      if (!routerArgs.includes('--exec') && isRouteFlag(trimmed[index + 1])) {
        continue
      }
      return { routerArgs, execArgs: trimmed.slice(index + 1) }
    }
    routerArgs.push(arg)
  }
  return { routerArgs, execArgs: [] }
}

export function executeTopMatch(
  match: RoutedCommand,
  root: string,
  extraArgs: readonly string[] = [],
  spawn = spawnSync,
): number {
  const runner = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const runArgs =
    extraArgs.length > 0
      ? ['run', match.name, '--', ...extraArgs]
      : ['run', match.name]
  const result = spawn(runner, runArgs, {
    cwd: root,
    env: process.env,
    stdio: 'inherit',
  })
  if (result.error) {
    return 1
  }
  return result.status ?? 1
}

export function executeRoutedIntent(
  intentText: string,
  matches: readonly RoutedCommand[],
  root: string,
  extraArgs: readonly string[],
  json: boolean,
  log: (line: string) => void,
  exec: typeof executeTopMatch,
): number {
  if (!intentText) {
    return emitResult(
      createResult({
        command: 'do',
        status: 'failed',
        findings: [
          {
            severity: 'error',
            code: 'EMPTY_INTENT_EXEC',
            message: 'Cannot run --exec without a non-empty intent.',
          },
        ],
        nextAction: 'pnpm run do "<intent>" -- --exec',
      }),
      json,
      log,
    )
  }
  const top = matches[0]
  if (!top) {
    return emitResult(routeCommandIntent(intentText, { root }), json, log)
  }
  if (top.name === 'do') {
    return emitResult(
      createResult({
        command: 'do',
        status: 'failed',
        findings: [
          {
            severity: 'error',
            code: 'SELF_EXEC_BLOCKED',
            message: 'Refusing to recursively execute "do" via --exec.',
          },
        ],
        nextAction: 'Specify a more specific command intent.',
      }),
      json,
      log,
    )
  }
  return exec(top, root, extraArgs)
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
  exec: typeof executeTopMatch = executeTopMatch,
): number {
  const { routerArgs, execArgs } = splitRouteArgs(args)
  const values = runCli(
    object({
      intent: multiple(argument(string())),
      limit: withDefault(option('--limit', integer({ min: 1, max: 50 })), 8),
      exec: withDefault(flag('--exec'), false),
      json: withDefault(flag('--json'), false),
    }),
    'do',
    routerArgs,
    {
      brief: message`Route a natural-language intent to canonical repository commands from .config/commands.json.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const intentText = values.intent.join(' ').trim()
  const result = routeCommandIntent(intentText, {
    root,
    limit: values.limit,
  })
  const data = result.data as { matches: RoutedCommand[] }
  if (values.exec) {
    return executeRoutedIntent(
      intentText,
      data.matches,
      root,
      execArgs,
      values.json,
      log,
      exec,
    )
  }
  if (!values.json && data.matches.length > 0) {
    for (const match of data.matches) {
      log(`${match.invocation} — ${match.description}`)
    }
    return 0
  }
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
