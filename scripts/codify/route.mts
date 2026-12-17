import { spawnSync } from 'node:child_process'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { multiple, withDefault } from '@optique/core/modifiers'
import { argument, flag, option } from '@optique/core/primitives'
import { integer, string } from '@optique/core/valueparser'
import {
  loadCommandRegistry,
  type CommandEntry,
} from '../develop/lookup/run.mts'
import { HELP_SHOWN, runCli } from '../lib/cli/parser.mts'
import { REPO_ROOT } from '../lib/paths.mts'
import { createResult, emitResult, type ResultFinding } from '../lib/result.mts'
import { isMainModule } from '../lib/run-node.mts'

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'in',
  'into',
  'is',
  'it',
  'my',
  'new',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'with',
])

const CHECK_INTENT_TERMS = new Set([
  'audit',
  'check',
  'lint',
  'scan',
  'validate',
  'verify',
])

const ALIAS_EXPANSIONS: ReadonlyArray<[RegExp, string]> = [
  [/\bcode[-_\s]+(?:as|is)[-_\s]+law\b/g, 'codify'],
]

export interface RoutedCommand {
  name: string
  invocation: string
  category: string
  description: string
  dryRun: boolean
  score: number
}

export function normalizeIntentText(text: string): string {
  let normalized = text.toLowerCase().trim()
  for (const [pattern, replacement] of ALIAS_EXPANSIONS) {
    normalized = normalized.replace(pattern, replacement)
  }
  return normalized
}

export function tokenizeIntent(text: string): string[] {
  return normalizeIntentText(text)
    .split(/[^a-z0-9:_-]+/)
    .flatMap(piece => piece.split(/[:_-]+/))
    .filter(term => term.length > 1 && !STOP_WORDS.has(term))
    .map(term =>
      term.length > 3 && term.endsWith('s') && !term.endsWith('ss')
        ? term.slice(0, -1)
        : term,
    )
}

export function buildDocumentTokens(entry: CommandEntry) {
  const nameTokens = new Set(tokenizeIntent(entry.name))
  const keywordTokens = new Set(
    entry.keywords.flatMap(keyword => tokenizeIntent(keyword)),
  )
  const categoryTokens = new Set(tokenizeIntent(entry.category))
  const descTokens = new Set(tokenizeIntent(entry.description))
  const allTokens = new Set([
    ...nameTokens,
    ...keywordTokens,
    ...categoryTokens,
    ...descTokens,
  ])
  return {
    entry,
    nameTokens,
    keywordTokens,
    categoryTokens,
    descTokens,
    allTokens,
  }
}

export function computeTermScore(
  term: string,
  idf: number,
  doc: ReturnType<typeof buildDocumentTokens>,
): number {
  let score = 0
  if (doc.nameTokens.has(term)) {
    score += 18 * idf
  }
  if (doc.keywordTokens.has(term)) {
    score += 14 * idf
  }
  if (doc.categoryTokens.has(term)) {
    score += 8 * idf
  }
  if (doc.descTokens.has(term)) {
    score += 5 * idf
  }
  return score
}

export function applyIntentBonuses(
  baseScore: number,
  matchedTerms: number,
  termCount: number,
  normalizedIntent: string,
  wantsChecker: boolean,
  entry: CommandEntry,
): number {
  let score = baseScore
  const lowerName = entry.name.toLowerCase()
  if (lowerName === normalizedIntent) {
    score += 120
  } else if (
    normalizedIntent.length >= 3 &&
    (lowerName.includes(normalizedIntent) ||
      normalizedIntent.includes(lowerName))
  ) {
    score += 40
  }
  if (termCount > 1) {
    score *= 1 + (matchedTerms / termCount) * 0.5
  }
  if (entry.featured) {
    score *= 1.15
  }
  const isCheck =
    entry.category === 'check' ||
    entry.name.endsWith(':check') ||
    entry.name.startsWith('check:')
  if (wantsChecker && isCheck) {
    score *= 1.2
  }
  return Math.round(score * 100) / 100
}

export function rankCommandIntent(
  commands: readonly CommandEntry[],
  intent: string,
  limit = 8,
): RoutedCommand[] {
  const normalizedIntent = normalizeIntentText(intent)
  const terms = [...new Set(tokenizeIntent(normalizedIntent))]
  if (terms.length === 0) {
    return commands
      .filter(entry => entry.featured)
      .toSorted((left, right) => left.name.localeCompare(right.name))
      .slice(0, limit)
      .map(entry => ({
        name: entry.name,
        invocation: `pnpm run ${entry.name}`,
        category: entry.category,
        description: entry.description,
        dryRun: Boolean(entry.dryRun),
        score: 1,
      }))
  }
  const docs = commands.map(buildDocumentTokens)
  const totalDocs = Math.max(docs.length, 1)
  const df = new Map<string, number>()
  for (const term of terms) {
    let count = 0
    for (const doc of docs) {
      if (doc.allTokens.has(term)) {
        count += 1
      }
    }
    df.set(term, count)
  }
  const wantsChecker = terms.some(term => CHECK_INTENT_TERMS.has(term))
  const scored: RoutedCommand[] = []
  for (const doc of docs) {
    let baseScore = 0
    let matchedTerms = 0
    for (const term of terms) {
      const idf = Math.log(1 + totalDocs / (1 + (df.get(term) ?? 0)))
      const termScore = computeTermScore(term, idf, doc)
      if (termScore > 0) {
        matchedTerms += 1
        baseScore += termScore
      }
    }
    if (baseScore === 0) {
      continue
    }
    const score = applyIntentBonuses(
      baseScore,
      matchedTerms,
      terms.length,
      normalizedIntent,
      wantsChecker,
      doc.entry,
    )
    scored.push({
      name: doc.entry.name,
      invocation: `pnpm run ${doc.entry.name}`,
      category: doc.entry.category,
      description: doc.entry.description,
      dryRun: Boolean(doc.entry.dryRun),
      score,
    })
  }
  return scored
    .toSorted(
      (left, right) =>
        right.score - left.score || left.name.localeCompare(right.name),
    )
    .slice(0, limit)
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
