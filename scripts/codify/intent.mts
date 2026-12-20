import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from '../lib/paths.mts'

export interface CommandEntry {
  name: string
  category: string
  description: string
  command: string
  entry?: string | undefined
  keywords: string[]
  intents?: string[] | undefined
  replaces?: string[] | undefined
  preconditions?: string[] | undefined
  inputs?: string[] | undefined
  outputs?: string[] | undefined
  testFile?: string | undefined
  json?: 'native' | 'runner' | undefined
  mutates?: boolean | undefined
  dryRun?: boolean | undefined
  mise?: string | undefined
  wizTask?: boolean | undefined
  featured?: boolean | undefined
}

export interface CommandRegistry {
  schemaVersion: 1
  commands: CommandEntry[]
}

export interface RoutedCommand {
  name: string
  invocation: string
  category: string
  description: string
  mutates: boolean
  dryRun: boolean
  score: number
}

export interface ExecGuardResult {
  allowed: boolean
  code?: string | undefined
  reason?: string | undefined
  nextAction?: string | undefined
}

export function canExecAction(
  entry: Pick<CommandEntry, 'name' | 'mutates' | 'dryRun'>,
  options: {
    yes?: boolean | undefined
    dryRun?: boolean | undefined
    extraArgs?: readonly string[] | undefined
  } = {},
): ExecGuardResult {
  if (entry.name === 'do') {
    return {
      allowed: false,
      code: 'SELF_EXEC_BLOCKED',
      reason: 'Refusing to recursively execute "do" via --exec.',
      nextAction: 'Specify a more specific command intent.',
    }
  }
  const hasDryRun =
    Boolean(options.dryRun) || Boolean(options.extraArgs?.includes('--dry-run'))
  if (entry.mutates && !options.yes) {
    if (hasDryRun && !entry.dryRun) {
      return {
        allowed: false,
        code: 'DRY_RUN_UNSUPPORTED',
        reason: `Refusing to execute mutating command "${entry.name}" with --dry-run because it does not declare dryRun support.`,
        nextAction: `Pass --yes if you intentionally want to run "${entry.name}": pnpm run do "${entry.name}" --exec --yes`,
      }
    }
    if (!hasDryRun) {
      const previewHint = entry.dryRun ? ` or preview with --dry-run` : ''
      return {
        allowed: false,
        code: 'MUTATING_EXEC_GUARD',
        reason: `Refusing to execute mutating command "${entry.name}" via --exec without --yes${previewHint}.`,
        nextAction: entry.dryRun
          ? `pnpm run ${entry.name} --dry-run`
          : `pnpm run do "${entry.name}" --exec --yes`,
      }
    }
  }
  return { allowed: true }
}

const STOP_WORDS = new Set([
  'a',
  'all',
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
  'run',
  'that',
  'the',
  'this',
  'to',
  'up',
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

const UPDATE_INTENT_TERMS = new Set(['update', 'upgrade', 'bump', 'refresh'])
const TEST_INTENT_TERMS = new Set(['test', 'spec', 'suite'])
const BENCH_INTENT_TERMS = new Set(['bench', 'benchmark', 'perf', 'profile'])
const BUILD_INTENT_TERMS = new Set(['build', 'compile', 'bundle'])

const ALIAS_EXPANSIONS: ReadonlyArray<[RegExp, string]> = [
  [/\bcode[-_\s]+(?:as|is)[-_\s]+law\b/g, 'codify'],
  [/\bweb\s+platform\s+tests?\b/g, 'wpt test'],
  [/\bwebassembly\b/g, 'wasm'],
  [/\bpull\s+requests?\b/g, 'pr'],
  [/\bclean\s+up\b/g, 'clean sweep'],
  [/\bcleanup\b/g, 'clean sweep'],
  [/\bnode_modules\b/g, 'node_modules deps symlink'],
  [/\bdependencies\b/g, 'dependency deps'],
  [/\bdeps\b/g, 'deps dependency'],
]

export function loadCommandRegistry(root = REPO_ROOT): CommandRegistry {
  return JSON.parse(
    readFileSync(path.join(root, '.config/commands.json'), 'utf8'),
  ) as CommandRegistry
}

export function loadPlaybookCommandEntries(root = REPO_ROOT): CommandEntry[] {
  const playbooksPath = path.join(root, '.config/playbooks.json')
  if (!existsSync(playbooksPath)) {
    return []
  }
  try {
    const doc = JSON.parse(readFileSync(playbooksPath, 'utf8')) as {
      playbooks?: Array<{
        id: string
        description: string
        steps?: Array<{ script: string; args?: string[] }>
      }>
    }
    return (doc.playbooks ?? []).map(pb => ({
      name: `play ${pb.id}`,
      category: 'playbook',
      description: pb.description,
      command: `pnpm run play ${pb.id}`,
      keywords: [
        'play',
        'playbook',
        pb.id,
        ...pb.id.split('-'),
        ...(pb.steps ?? []).map(step => step.script),
      ],
      intents: [
        `play ${pb.id}`,
        `run ${pb.id} playbook`,
        `${pb.id.replaceAll('-', ' ')} playbook`,
      ],
      mutates: false,
      dryRun: true,
      featured: false,
    }))
  } catch {
    return []
  }
}

export function loadRoutableCommands(root = REPO_ROOT): CommandEntry[] {
  return [
    ...loadCommandRegistry(root).commands,
    ...loadPlaybookCommandEntries(root),
  ]
}

export function normalizeIntentText(text: string): string {
  let normalized = text.toLowerCase().trim()
  for (const [pattern, replacement] of ALIAS_EXPANSIONS) {
    normalized = normalized.replace(pattern, replacement)
  }
  return normalized
}

export function stemIngToken(term: string): string {
  const stem = term.slice(0, -3)
  if (/(?:tt|nn|pp)$/.test(stem)) {
    return stem.slice(0, -1)
  }
  return stem
}

export function stemToken(term: string): string {
  if (term.length > 4 && term.endsWith('ies')) {
    return `${term.slice(0, -3)}y`
  }
  if (term.length > 4 && /(?:ch|sh|x|z)es$/.test(term)) {
    return term.slice(0, -2)
  }
  if (term.length > 5 && term.endsWith('ing')) {
    return stemIngToken(term)
  }
  if (term.length > 3 && term.endsWith('s') && !/(?:ss|us|is)$/.test(term)) {
    return term.slice(0, -1)
  }
  return term
}

export function tokenizeIntent(text: string): string[] {
  const raw = normalizeIntentText(text)
    .split(/[^a-z0-9:_-]+/)
    .flatMap(piece =>
      piece === 'node_modules' ? [piece] : piece.split(/[:_-]+/),
    )
    .filter(term => term.length > 1 && !STOP_WORDS.has(term))
  return raw.map(stemToken)
}

export function buildDocumentTokens(entry: CommandEntry) {
  const nameTokens = new Set(tokenizeIntent(entry.name))
  const keywordTokens = new Set(
    entry.keywords.flatMap(keyword => tokenizeIntent(keyword)),
  )
  const intentTokens = new Set(
    (entry.intents ?? []).flatMap(phrase => tokenizeIntent(phrase)),
  )
  const replaceTokens = new Set(
    (entry.replaces ?? []).flatMap(cmd => tokenizeIntent(cmd)),
  )
  const categoryTokens = new Set(tokenizeIntent(entry.category))
  const descTokens = new Set(tokenizeIntent(entry.description))
  const allTokens = new Set([
    ...nameTokens,
    ...keywordTokens,
    ...intentTokens,
    ...replaceTokens,
    ...categoryTokens,
    ...descTokens,
  ])
  return {
    entry,
    nameTokens,
    keywordTokens,
    intentTokens,
    replaceTokens,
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
    score += 20 * idf
  }
  if (doc.intentTokens.has(term)) {
    score += 18 * idf
  }
  if (doc.keywordTokens.has(term)) {
    score += 14 * idf
  }
  if (doc.replaceTokens.has(term)) {
    score += 12 * idf
  }
  if (doc.categoryTokens.has(term)) {
    score += 8 * idf
  }
  if (doc.descTokens.has(term)) {
    score += 5 * idf
  }
  return score
}

const VERB_RULES: ReadonlyArray<{
  terms: ReadonlySet<string>
  factor: number
  matches: (entry: CommandEntry, name: string) => boolean
}> = [
  {
    terms: CHECK_INTENT_TERMS,
    factor: 1.25,
    matches: (e, n) =>
      e.category === 'check' || n.endsWith(':check') || n.startsWith('check:'),
  },
  {
    terms: UPDATE_INTENT_TERMS,
    factor: 1.35,
    matches: (_e, n) => n.endsWith(':update') || n.startsWith('update'),
  },
  {
    terms: TEST_INTENT_TERMS,
    factor: 1.3,
    matches: (e, n) =>
      e.category === 'test' || n.startsWith('test:') || n === 'test',
  },
  {
    terms: BENCH_INTENT_TERMS,
    factor: 1.3,
    matches: (e, n) =>
      e.category === 'bench' || n.startsWith('bench:') || n === 'bench',
  },
  {
    terms: BUILD_INTENT_TERMS,
    factor: 1.3,
    matches: (e, n) =>
      e.category === 'build' || n === 'build' || n.endsWith(':build'),
  },
]

export function computeVerbMultiplier(
  terms: readonly string[],
  entry: CommandEntry,
): number {
  let mult = 1
  const name = entry.name.toLowerCase()
  for (const rule of VERB_RULES) {
    if (terms.some(t => rule.terms.has(t)) && rule.matches(entry, name)) {
      mult *= rule.factor
    }
  }
  return mult
}

export function computePhraseBonus(
  rawNormalized: string,
  entry: CommandEntry,
): number {
  let bonus = 0
  const lowerName = entry.name.toLowerCase()
  if (lowerName === rawNormalized) {
    bonus += 150
  } else if (
    rawNormalized.length >= 3 &&
    (lowerName.includes(rawNormalized) || rawNormalized.includes(lowerName))
  ) {
    bonus += 45
  }
  for (const intentPhrase of entry.intents ?? []) {
    const normalizedPhrase = normalizeIntentText(intentPhrase)
    if (normalizedPhrase === rawNormalized) {
      bonus += 130
    } else if (
      normalizedPhrase.length >= 4 &&
      (rawNormalized.includes(normalizedPhrase) ||
        normalizedPhrase.includes(rawNormalized))
    ) {
      bonus += 55
    }
  }
  for (const replaced of entry.replaces ?? []) {
    const normalizedReplace = replaced.toLowerCase().trim()
    if (
      normalizedReplace.length >= 3 &&
      rawNormalized.includes(normalizedReplace)
    ) {
      bonus += 70
    }
  }
  return bonus
}

export function applyIntentBonuses(
  baseScore: number,
  matchedTerms: number,
  terms: readonly string[],
  normalizedIntent: string,
  entry: CommandEntry,
): number {
  let score = baseScore + computePhraseBonus(normalizedIntent, entry)
  if (terms.length > 1) {
    score *= 1 + (matchedTerms / terms.length) * 0.6
  }
  if (entry.featured) {
    score *= 1.12
  }
  score *= computeVerbMultiplier(terms, entry)
  return Math.round(score * 100) / 100
}

export function rankCommandIntent(
  commands: readonly CommandEntry[],
  intent: string,
  limit = 8,
): RoutedCommand[] {
  const normalizedIntent = normalizeIntentText(intent)
  const terms = [...new Set(tokenizeIntent(intent))]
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
        mutates: Boolean(entry.mutates),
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
    const phraseBonus = computePhraseBonus(normalizedIntent, doc.entry)
    if (baseScore === 0 && phraseBonus === 0) {
      continue
    }
    const score = applyIntentBonuses(
      baseScore,
      matchedTerms,
      terms,
      normalizedIntent,
      doc.entry,
    )
    scored.push({
      name: doc.entry.name,
      invocation: `pnpm run ${doc.entry.name}`,
      category: doc.entry.category,
      description: doc.entry.description,
      mutates: Boolean(doc.entry.mutates),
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
