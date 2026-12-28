import {
  existsSync,
  globSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import {
  ALLOW_DIRECTIVE_RE,
  DATE_HEADER_RE,
  TIMELESS_HISTORICAL_ARCHIVE_RE,
  checkTimelessLine,
  isTimelessDocPath,
  scanTimelessDocsText,
  stripNonProseTokens,
  type TimelessDocViolation,
  type TimelessRuleId,
} from './rules.mts'

export {
  TIMELESS_HISTORICAL_ARCHIVE_RE,
  checkTimelessLine,
  isTimelessDocPath,
  scanTimelessDocsText,
  stripNonProseTokens,
  type TimelessDocViolation,
  type TimelessRuleId,
}

export const DEFAULT_TIMELESS_DOC_PATTERNS = [
  'AGENTS.md',
  'README.md',
  'agents/**/*.md',
  'docs/**/*.md',
  '.claude/skills/**/SKILL.md',
] as const

export function cleanTimelessDocsText(text: string): {
  changed: boolean
  text: string
  fixesApplied: number
} {
  let fixesApplied = 0
  const lines = text.split(/\r?\n/).filter(line => {
    if (DATE_HEADER_RE.test(line)) {
      fixesApplied += 1
      return false
    }
    return true
  })
  const updated = lines
    .map(line => {
      if (ALLOW_DIRECTIVE_RE.test(line)) {
        return line
      }
      const next = line.replace(/\bshipped\b/giu, 'published')
      if (next !== line) {
        fixesApplied += 1
      }
      return next
    })
    .join('\n')
  return { changed: updated !== text, text: updated, fixesApplied }
}

export function collectTimelessDocFiles(
  root = REPO_ROOT,
  patterns: readonly string[] = DEFAULT_TIMELESS_DOC_PATTERNS,
): string[] {
  const found = new Set<string>()
  for (const pattern of patterns) {
    for (const file of globSync(pattern, { cwd: root })) {
      const normalized = normalizePath(file)
      const abs = path.join(root, normalized)
      if (
        existsSync(abs) &&
        statSync(abs).isFile() &&
        !TIMELESS_HISTORICAL_ARCHIVE_RE.test(normalized)
      ) {
        found.add(normalized)
      }
    }
  }
  return [...found].toSorted((left, right) => left.localeCompare(right))
}

export function checkTimelessDocs(
  root = REPO_ROOT,
  options: {
    patterns?: readonly string[] | undefined
    fix?: boolean | undefined
  } = {},
) {
  const startedAt = performance.now()
  const files = collectTimelessDocFiles(root, options.patterns)
  const violations: TimelessDocViolation[] = []
  let fixedFiles = 0
  for (const file of files) {
    const abs = path.join(root, file)
    let text = readFileSync(abs, 'utf8')
    if (options.fix) {
      const cleaned = cleanTimelessDocsText(text)
      if (cleaned.changed) {
        writeFileSync(abs, cleaned.text, 'utf8')
        text = cleaned.text
        fixedFiles += 1
      }
    }
    violations.push(...scanTimelessDocsText(file, text))
  }
  const findings: ResultFinding[] = violations.map(item => ({
    severity: 'error',
    code: `TIMELESS_DOCS_${item.rule.toUpperCase().replaceAll('-', '_')}`,
    file: `${item.file}:${item.line}`,
    message: item.message,
  }))
  return createResult({
    command: 'codify:timeless-docs:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      scannedFiles: files.length,
      violations: violations.length,
      fixedFiles,
    },
    nextAction:
      findings.length === 0
        ? null
        : 'Remove dates, stage/wave labels, or "shipped" wording from governance markdown.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'codify:timeless-docs:check',
      brief: message`Verify governance docs stay timeless (no dated headers, phase/wave labels, or "shipped" phrasing).`,
      description:
        'Check governance markdown files for dated entries and implementation-stage labels.',
      mutates: values => values.fix,
      extraParsers: {
        fix: withDefault(flag('--fix'), false),
      },
      extraOptions: ['--fix'],
    },
    args,
    values => checkTimelessDocs(root, { fix: values.fix }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
