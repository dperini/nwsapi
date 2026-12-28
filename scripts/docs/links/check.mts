import { execFileSync } from 'node:child_process'
import { existsSync, globSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const DEFAULT_DOC_PATTERNS = [
  'AGENTS.md',
  'README.md',
  'agents/**/*.md',
  'docs/**/*.md',
  '.claude/skills/**/*.md',
  '.agents/skills/**/*.md',
] as const

export const SHARED_DOC_PATTERNS = ['docs/**/*.md'] as const

const RUST_BRANCH_ONLY_SCRIPTS = new Set([
  'bench:rust',
  'gen:bench:rust',
  'git:push:3-rs',
  'release:prebuilds',
  'rust:audit',
  'rust:bloat',
  'rust:budget:check',
  'rust:build',
  'rust:check',
  'rust:crate:new',
  'rust:gitignore:check',
  'rust:train-has',
  'selector-api:check',
  'setup:rust',
  'sync:3-ts',
  'sync:3-ts:check',
  'test:native',
])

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

export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/ /g, '-')
}

export function extractMarkdownHeadings(content: string): Set<string> {
  const headings = new Set<string>()
  const counts = new Map<string, number>()
  const withoutFences = content.replace(/^```[\s\S]*?^```/gm, '')
  for (const line of withoutFences.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+)$/.exec(line)
    if (!match) {
      continue
    }
    const raw = match[1]!.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    const base = slugifyHeading(raw)
    if (!base) {
      continue
    }
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    headings.add(seen === 0 ? base : `${base}-${seen}`)
  }
  return headings
}

export function listTrackedSet(root: string): Set<string> | null {
  try {
    const out = execFileSync('git', ['ls-files'], {
      cwd: root,
      encoding: 'utf8',
    })
    const files = out.split(/\r?\n/).filter(Boolean).map(normalizePath)
    return files.length > 0 ? new Set(files) : null
  } catch {
    return null
  }
}

export function isSkippedLinkTarget(target: string): boolean {
  return (
    !target ||
    target.startsWith('#') ||
    target.startsWith('http://') ||
    target.startsWith('https://') ||
    target.startsWith('mailto:') ||
    target.startsWith('data:') ||
    target.startsWith('file://') ||
    target.includes('${') ||
    target.includes('<')
  )
}

export function validateResolvedDocTarget(
  root: string,
  relativeFile: string,
  target: string,
  resolved: string,
  anchorPart: string | undefined,
  trackedSet: Set<string> | null,
): ResultFinding | null {
  if (!existsSync(resolved)) {
    return {
      severity: 'error',
      code: 'BROKEN_DOC_LINK',
      file: normalizePath(relativeFile),
      message: `Broken relative link target: ${target}`,
    }
  }
  if (trackedSet !== null && trackedSet.has(normalizePath(relativeFile))) {
    const relResolved = normalizePath(path.relative(root, resolved))
    const isDir = statSync(resolved).isDirectory()
    const trackedMatch = isDir
      ? [...trackedSet].some(f => f.startsWith(`${relResolved}/`))
      : trackedSet.has(relResolved)
    if (!trackedMatch) {
      return {
        severity: 'error',
        code: 'UNTRACKED_DOC_LINK',
        file: normalizePath(relativeFile),
        message: `Relative link target is not git-tracked: ${target}`,
      }
    }
  }
  if (anchorPart && resolved.endsWith('.md')) {
    const headings = extractMarkdownHeadings(readFileSync(resolved, 'utf8'))
    if (!headings.has(anchorPart)) {
      return {
        severity: 'error',
        code: 'BROKEN_DOC_ANCHOR',
        file: normalizePath(relativeFile),
        message: `Broken relative link anchor: ${target}`,
      }
    }
  }
  return null
}

export function checkMarkdownFileLinks(
  root: string,
  relativeFile: string,
  trackedSet: Set<string> | null = listTrackedSet(root),
): ResultFinding[] {
  const absoluteFile = path.join(root, relativeFile)
  if (!existsSync(absoluteFile)) {
    return []
  }
  const content = readFileSync(absoluteFile, 'utf8')
  const findings: ResultFinding[] = []
  const baseDir = path.dirname(absoluteFile)
  const cleaned = stripMarkdownCode(content)
  const pattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
  for (const match of cleaned.matchAll(pattern)) {
    const target = match[1]!.replace(/^<|>$/g, '')
    if (isSkippedLinkTarget(target)) {
      continue
    }
    const [withoutQueryOrHash, anchorPart] = target.split('#')
    const filePart = (withoutQueryOrHash ?? '').split('?')[0]!
    if (!filePart) {
      continue
    }
    const resolved = filePart.startsWith('/')
      ? path.join(root, filePart.slice(1))
      : path.resolve(baseDir, filePart)
    const finding = validateResolvedDocTarget(
      root,
      relativeFile,
      target,
      resolved,
      anchorPart,
      trackedSet,
    )
    if (finding) {
      findings.push(finding)
    }
  }
  return findings
}

export function checkMarkdownCommandReferences(
  root: string,
  relativeFile: string,
  pkgScripts: ReadonlySet<string>,
  hasRust: boolean,
): ResultFinding[] {
  if (relativeFile.startsWith('docs/')) {
    return []
  }
  const absoluteFile = path.join(root, relativeFile)
  if (!existsSync(absoluteFile)) {
    return []
  }
  const content = readFileSync(absoluteFile, 'utf8')
  const findings: ResultFinding[] = []
  for (const match of content.matchAll(
    /`pnpm(?:\s+(?:--silent|-s))?\s+run\s+([a-z0-9:_-]+)(?:[^`]*)`/g,
  )) {
    const scriptName = match[1]!
    if (
      pkgScripts.has(scriptName) ||
      (!hasRust && RUST_BRANCH_ONLY_SCRIPTS.has(scriptName))
    ) {
      continue
    }
    findings.push({
      severity: 'error',
      code: 'UNKNOWN_DOC_COMMAND_REF',
      file: normalizePath(relativeFile),
      message: `Documentation references unknown script "pnpm run ${scriptName}" (not declared in package.json#scripts).`,
    })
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
  const pkgPath = path.join(root, 'package.json')
  const pkgScripts = new Set<string>(
    existsSync(pkgPath)
      ? Object.keys(
          (
            JSON.parse(readFileSync(pkgPath, 'utf8')) as {
              scripts?: Record<string, string>
            }
          ).scripts ?? {},
        )
      : [],
  )
  const hasRust = existsSync(path.join(root, 'rust/Cargo.toml'))
  const findings: ResultFinding[] = []
  for (const file of files) {
    findings.push(...checkMarkdownFileLinks(root, file))
    if (pkgScripts.size > 0) {
      findings.push(
        ...checkMarkdownCommandReferences(root, file, pkgScripts, hasRust),
      )
    }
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
        : 'Fix the broken relative links or unknown pnpm run references reported above.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'docs:links:check',
      brief: message`Verify relative Markdown links and backticked pnpm run script references across AGENTS.md, README.md, docs/, and skills.`,
      description:
        'Verify relative Markdown links and command references across repository docs.',
      mutates: false,
      extraParsers: {
        includeShared: withDefault(flag('--include-shared'), false),
      },
      extraOptions: ['--include-shared'],
    },
    args,
    values => {
      const patterns = values.includeShared
        ? [...DEFAULT_DOC_PATTERNS, ...SHARED_DOC_PATTERNS]
        : DEFAULT_DOC_PATTERNS
      return checkDocsLinks(root, patterns)
    },
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
