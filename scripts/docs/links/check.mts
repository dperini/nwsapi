import { existsSync, globSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  emitResult,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const DEFAULT_DOC_PATTERNS = [
  'AGENTS.md',
  'README.md',
  'agents/**/*.md',
  'docs/repo/**/*.md',
  '.claude/skills/**/*.md',
  '.agents/skills/**/*.md',
] as const

export const FLEET_DOC_PATTERNS = ['docs/shared/**/*.md'] as const

export function stripMarkdownCode(content: string): string {
  const withoutFences = content.replace(/^```[\s\S]*?^```/gm, match =>
    match.replace(/[^\n]/g, ' '),
  )
  return withoutFences.replace(/`[^`\n]+`/g, match =>
    match.replace(/[^\n]/g, ' '),
  )
}

export function extractRelativeLinks(content: string): string[] {
  const cleaned = stripMarkdownCode(content)
  const links: string[] = []
  const pattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
  for (const match of cleaned.matchAll(pattern)) {
    const raw = match[1]!
    const target = raw.replace(/^<|>$/g, '')
    if (
      !target ||
      target.startsWith('#') ||
      target.startsWith('http://') ||
      target.startsWith('https://') ||
      target.startsWith('mailto:') ||
      target.startsWith('data:') ||
      target.startsWith('file://') ||
      target.includes('${') ||
      target.includes('<')
    ) {
      continue
    }
    const withoutQueryOrHash = target.split('#')[0]!.split('?')[0]!
    if (withoutQueryOrHash) {
      links.push(withoutQueryOrHash)
    }
  }
  return links
}

export function checkMarkdownFileLinks(
  root: string,
  relativeFile: string,
): ResultFinding[] {
  const absoluteFile = path.join(root, relativeFile)
  if (!existsSync(absoluteFile)) {
    return []
  }
  const content = readFileSync(absoluteFile, 'utf8')
  const findings: ResultFinding[] = []
  const baseDir = path.dirname(absoluteFile)
  for (const target of extractRelativeLinks(content)) {
    const resolved = target.startsWith('/')
      ? path.join(root, target.slice(1))
      : path.resolve(baseDir, target)
    if (!existsSync(resolved)) {
      findings.push({
        severity: 'error',
        code: 'BROKEN_DOC_LINK',
        file: normalizePath(relativeFile),
        message: `Broken relative link target: ${target}`,
      })
    }
  }
  return findings
}

export function collectMarkdownFiles(
  root: string,
  patterns: readonly string[] = DEFAULT_DOC_PATTERNS,
): string[] {
  const files = new Set<string>()
  for (const pattern of patterns) {
    for (const match of globSync(pattern, { cwd: root })) {
      const normalized = normalizePath(match)
      if (
        statSync(path.join(root, normalized), {
          throwIfNoEntry: false,
        })?.isFile()
      ) {
        files.add(normalized)
      }
    }
  }
  return [...files].toSorted((left, right) => left.localeCompare(right))
}

export function checkDocsLinks(
  root = REPO_ROOT,
  patterns: readonly string[] = DEFAULT_DOC_PATTERNS,
) {
  const startedAt = performance.now()
  const files = collectMarkdownFiles(root, patterns)
  const findings: ResultFinding[] = []
  for (const file of files) {
    findings.push(...checkMarkdownFileLinks(root, file))
  }
  return createResult({
    command: 'docs:links:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: { scannedFiles: files.length },
    nextAction:
      findings.length === 0
        ? null
        : 'Fix the broken relative links reported above or regenerate aliases with pnpm run setup:agents.',
  })
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      json: withDefault(flag('--json'), false),
      includeFleet: withDefault(flag('--include-shared'), false),
    }),
    'docs:links:check',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Verify relative Markdown links across AGENTS.md, README.md, docs/repo/, and skills.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const patterns = values.includeFleet
    ? [...DEFAULT_DOC_PATTERNS, ...FLEET_DOC_PATTERNS]
    : DEFAULT_DOC_PATTERNS
  const result = checkDocsLinks(root, patterns)
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
