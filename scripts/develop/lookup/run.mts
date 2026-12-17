import { readFileSync } from 'node:fs'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { argument, flag, option } from '@optique/core/primitives'
import { integer, string } from '@optique/core/valueparser'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, emitResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export interface CommandEntry {
  name: string
  category: string
  description: string
  command: string
  entry?: string | undefined
  keywords: string[]
  dryRun?: boolean | undefined
  mise?: string | undefined
  wizTask?: boolean | undefined
  featured?: boolean | undefined
}

export interface CommandRegistry {
  schemaVersion: 1
  commands: CommandEntry[]
}

export function loadCommandRegistry(root = REPO_ROOT): CommandRegistry {
  return JSON.parse(
    readFileSync(path.join(root, '.config/commands.json'), 'utf8'),
  ) as CommandRegistry
}

export function scoreCommand(entry: CommandEntry, tokens: string[]): number {
  const name = entry.name.toLowerCase()
  const category = entry.category.toLowerCase()
  const description = entry.description.toLowerCase()
  const keywords = entry.keywords.map(item => item.toLowerCase())
  let score = 0
  for (const token of tokens) {
    if (name === token) {
      score += 20
    } else if (name.includes(token)) {
      score += 10
    }
    if (category === token) {
      score += 6
    } else if (category.includes(token)) {
      score += 3
    }
    if (keywords.includes(token)) {
      score += 8
    } else if (keywords.some(keyword => keyword.includes(token))) {
      score += 4
    }
    if (description.includes(token)) {
      score += 2
    }
  }
  return score
}

export function lookupCommands(
  intent: string,
  options: { root?: string; limit?: number | undefined } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const limit = options.limit ?? 8
  const registry = loadCommandRegistry(root)
  const tokens = intent
    .toLowerCase()
    .split(/[^a-z0-9:_-]+/)
    .filter(Boolean)
  const matches = (
    tokens.length === 0
      ? registry.commands
          .filter(entry => entry.featured)
          .map(entry => ({ entry, score: 1 }))
      : registry.commands
          .map(entry => ({ entry, score: scoreCommand(entry, tokens) }))
          .filter(item => item.score > 0)
          .toSorted(
            (left, right) =>
              right.score - left.score ||
              left.entry.name.localeCompare(right.entry.name),
          )
  )
    .slice(0, limit)
    .map(({ entry, score }) => ({
      name: entry.name,
      invocation: `pnpm run ${entry.name}`,
      category: entry.category,
      description: entry.description,
      dryRun: Boolean(entry.dryRun),
      score,
    }))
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
