import { spawnSync } from 'node:child_process'
import { existsSync, globSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { integer, string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export interface MinedLawCandidate {
  source: 'prose' | 'suppression' | 'git-history' | 'shell-history'
  file: string
  line?: number | undefined
  keyword: string
  statement: string
  alreadyCodified: boolean
  matchedCheckers: string[]
  priority: number
}

const NORMATIVE_RE =
  /\b(MUST NOT|MUST|NEVER|DO NOT|DON'T|ALWAYS|FORBID(?:DEN)?|INVARIANT)\b/u
const SUPPRESSION_RE =
  /\b(?:oxlint|eslint)-disable(?:-next-line|-line)?\s+([a-z0-9_/-]+)/iu
const RUST_ALLOW_RE = /#!?\[allow\(([^)]+)\)\]/u
const GIT_SIGNAL_RE =
  /\b(?:revert|regression|never|forbid|prevent|enforce|invariant)\b/iu
const HISTORICAL_ARCHIVE_RE =
  /(?:^|\/)(?:journal\.md|changelog\.md|.*\b202\d-\d{2}-\d{2}\b.*|.*-outcome\.md|.*-plan\.md|.*-review.*\.md)$/i
const STOP_WORDS = new Set(['check', 'run', 'mts', 'scripts', 'codify'])

export function collectCodifiedKeywordIndex(
  root = REPO_ROOT,
): Map<string, string[]> {
  const index = new Map<string, string[]>()
  const checkerFiles = globSync('scripts/**/check.mts', { cwd: root }).map(
    normalizePath,
  )
  for (const file of checkerFiles) {
    const tokens = file
      .replace(/^scripts\//, '')
      .replace(/\/check\.mts$/, '')
      .split(/[/-]+/)
      .filter(token => token.length >= 3 && !STOP_WORDS.has(token))
    for (const token of tokens) {
      const list = index.get(token) ?? []
      list.push(file)
      index.set(token, list)
    }
  }
  return index
}

export function matchCheckersForText(
  statement: string,
  keywordIndex: Map<string, string[]>,
): string[] {
  const lower = statement.toLowerCase()
  const matched = new Set<string>()
  for (const [token, checkers] of keywordIndex.entries()) {
    if (new RegExp(`\\b${token}\\b`, 'u').test(lower)) {
      for (const checker of checkers) {
        matched.add(checker)
      }
    }
  }
  return [...matched].toSorted((a, b) => a.localeCompare(b))
}

export function mineProseFromText(
  file: string,
  markdown: string,
  keywordIndex: Map<string, string[]>,
): MinedLawCandidate[] {
  const candidates: MinedLawCandidate[] = []
  const lines = markdown.split(/\r?\n/)
  let inFence = false
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim()
    if (/^(?:```|~~~)/u.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence || !trimmed || trimmed.startsWith('#')) {
      continue
    }
    const match = NORMATIVE_RE.exec(trimmed)
    if (!match) {
      continue
    }
    const statement = trimmed
      .replace(/^[-*+]\s+/u, '')
      .replace(/\s+/gu, ' ')
      .slice(0, 180)
    const keyword = match[1]!
    const matchedCheckers = matchCheckersForText(statement, keywordIndex)
    const priority =
      (keyword === 'INVARIANT' || keyword === 'MUST NOT' || keyword === 'NEVER'
        ? 3
        : 2) + (matchedCheckers.length === 0 ? 2 : 0)
    candidates.push({
      source: 'prose',
      file,
      line: index + 1,
      keyword,
      statement,
      alreadyCodified: matchedCheckers.length > 0,
      matchedCheckers,
      priority,
    })
  }
  return candidates
}

export function tallySuppressionPattern(
  root: string,
  files: readonly string[],
  pattern: RegExp,
  formatRule: (raw: string) => string,
  counts: Map<string, { count: number; file: string; line: number }>,
): void {
  for (const file of files) {
    const lines = readFileSync(path.join(root, file), 'utf8').split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      const match = pattern.exec(lines[index]!)
      if (!match) {
        continue
      }
      const rule = formatRule(match[1]!)
      const prev = counts.get(rule)
      counts.set(rule, {
        count: (prev?.count ?? 0) + 1,
        file: prev?.file ?? file,
        line: prev?.line ?? index + 1,
      })
    }
  }
}

export function mineSuppressionCandidates(
  root: string,
  keywordIndex: Map<string, string[]>,
): MinedLawCandidate[] {
  const files = globSync('{scripts,src,.config}/**/*.mts', { cwd: root }).map(
    normalizePath,
  )
  const rustFiles = globSync('rust/**/*.rs', { cwd: root })
    .map(normalizePath)
    .filter(f => !f.startsWith('rust/target/'))
  const counts = new Map<
    string,
    { count: number; file: string; line: number }
  >()
  tallySuppressionPattern(root, files, SUPPRESSION_RE, raw => raw, counts)
  tallySuppressionPattern(
    root,
    rustFiles,
    RUST_ALLOW_RE,
    raw => `rust:${raw.trim()}`,
    counts,
  )
  return [...counts.entries()].map(([rule, info]) => {
    const matchedCheckers = matchCheckersForText(rule, keywordIndex)
    return {
      source: 'suppression' as const,
      file: info.file,
      line: info.line,
      keyword: 'SUPPRESSION',
      statement: `Lint rule "${rule}" suppressed ${info.count} time(s).`,
      alreadyCodified: matchedCheckers.length > 0,
      matchedCheckers,
      priority: info.count >= 3 ? 4 : 2,
    }
  })
}

export function mineGitHistoryCandidates(
  root: string,
  keywordIndex: Map<string, string[]>,
): MinedLawCandidate[] {
  const res = spawnSync('git', ['log', '-n', '40', '--pretty=format:%h %s'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (res.status !== 0 || !res.stdout) {
    return []
  }
  const candidates: MinedLawCandidate[] = []
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || !GIT_SIGNAL_RE.test(trimmed)) {
      continue
    }
    const matchedCheckers = matchCheckersForText(trimmed, keywordIndex)
    candidates.push({
      source: 'git-history',
      file: '.git',
      keyword: 'GIT-SIGNAL',
      statement: trimmed.slice(0, 180),
      alreadyCodified: matchedCheckers.length > 0,
      matchedCheckers,
      priority: matchedCheckers.length === 0 ? 4 : 1,
    })
  }
  return candidates
}

export function mineShellHistoryCandidates(
  historyPath: string,
  keywordIndex: Map<string, string[]>,
): MinedLawCandidate[] {
  if (!existsSync(historyPath)) {
    return []
  }
  const raw = readFileSync(historyPath, 'utf8')
  const counts = new Map<string, number>()
  for (const rawLine of raw.split(/\r?\n/)) {
    const cleaned = rawLine.replace(/^:\s*\d+:\d+;/, '').trim()
    if (
      !cleaned ||
      cleaned.startsWith('#') ||
      cleaned.startsWith('pnpm run ')
    ) {
      continue
    }
    const tokens = cleaned.split(/\s+/).slice(0, 3).join(' ')
    counts.set(tokens, (counts.get(tokens) ?? 0) + 1)
  }
  const candidates: MinedLawCandidate[] = []
  for (const [cmd, count] of counts.entries()) {
    if (count < 2) {
      continue
    }
    const matchedCheckers = matchCheckersForText(cmd, keywordIndex)
    candidates.push({
      source: 'shell-history',
      file: historyPath,
      keyword: 'REPEATED-SHELL',
      statement: `Ad-hoc command prefix "${cmd}" appeared ${count} time(s) in shell history.`,
      alreadyCodified: matchedCheckers.length > 0,
      matchedCheckers,
      priority: count >= 4 ? 5 : 3,
    })
  }
  return candidates
}

export function mineLawCandidates(
  root = REPO_ROOT,
  options: {
    includeSuppressions?: boolean | undefined
    includeGit?: boolean | undefined
    shellHistory?: string | undefined
    uncodifiedOnly?: boolean | undefined
    top?: number | undefined
  } = {},
) {
  const startedAt = performance.now()
  const keywordIndex = collectCodifiedKeywordIndex(root)
  const docFiles = globSync(
    '{AGENTS.md,README.md,agents/**/*.md,docs/repo/**/*.md,docs/shared/**/*.md,.claude/skills/**/*.md,rust/**/*.md}',
    {
      cwd: root,
    },
  )
    .map(normalizePath)
    .filter(file => {
      const abs = path.join(root, file)
      return (
        existsSync(abs) &&
        statSync(abs).isFile() &&
        !HISTORICAL_ARCHIVE_RE.test(file)
      )
    })
    .toSorted((a, b) => a.localeCompare(b))
  const raw: MinedLawCandidate[] = []
  for (const file of docFiles) {
    raw.push(
      ...mineProseFromText(
        file,
        readFileSync(path.join(root, file), 'utf8'),
        keywordIndex,
      ),
    )
  }
  if (options.includeSuppressions !== false) {
    raw.push(...mineSuppressionCandidates(root, keywordIndex))
  }
  if (options.includeGit) {
    raw.push(...mineGitHistoryCandidates(root, keywordIndex))
  }
  if (options.shellHistory) {
    const resolvedHistory = path.resolve(root, options.shellHistory)
    raw.push(...mineShellHistoryCandidates(resolvedHistory, keywordIndex))
  }
  const deduped: MinedLawCandidate[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const key = `${item.source}:${item.statement.toLowerCase()}`
    if (!seen.has(key)) {
      seen.add(key)
      deduped.push(item)
    }
  }
  const sorted = deduped.toSorted(
    (a, b) => b.priority - a.priority || a.file.localeCompare(b.file),
  )
  const filtered = options.uncodifiedOnly
    ? sorted.filter(item => !item.alreadyCodified)
    : sorted
  const top = options.top ?? 25
  return createResult({
    command: 'codify:mine',
    status: 'passed',
    startedAt,
    data: {
      scannedDocs: docFiles.length,
      totalCandidates: sorted.length,
      uncodifiedCount: sorted.filter(item => !item.alreadyCodified).length,
      candidates: filtered.slice(0, top),
    },
    nextAction: null,
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'codify:mine',
      brief: message`Mine uncodified Code-as-Law candidates from governance prose, lint suppressions, git history, and --shell-history logs.`,
      description:
        'Mine uncodified normative rules from docs, suppressions, git log, and shell history.',
      mutates: false,
      extraParsers: {
        git: withDefault(flag('--git'), false),
        shellHistory: optional(option('--shell-history', string())),
        uncodifiedOnly: withDefault(flag('--uncodified-only'), false),
        top: withDefault(option('--top', integer({ min: 1, max: 200 })), 25),
      },
      extraOptions: ['--git', '--shell-history', '--uncodified-only', '--top'],
    },
    args,
    values =>
      mineLawCandidates(root, {
        includeGit: values.git,
        shellHistory: values.shellHistory,
        uncodifiedOnly: values.uncodifiedOnly,
        top: values.top,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
