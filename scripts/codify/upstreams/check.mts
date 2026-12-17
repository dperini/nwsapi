import { existsSync, globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { normalizePath, REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export interface LawUpstreamEntry {
  lawId: string
  file: string
  repo: string
  issue: string | number
  checkedTag: string
  sourceUrl: string
  summary: string
  expiresWhen: string
}

export const LAW_UPSTREAM_REGISTRY: readonly LawUpstreamEntry[] = [
  {
    lawId: 'es5-helper-zero-leak',
    file: 'scripts/es5-helpers/check.mts',
    repo: 'dperini/nwsapi',
    issue: 'es5-runtime-compat',
    checkedTag: 'v3-prerelease',
    sourceUrl: 'https://github.com/dperini/nwsapi',
    summary:
      'Forbid bundler-injected ES5 helper functions in dist/nwsapi.js to guarantee zero runtime overhead.',
    expiresWhen:
      'ES5 compatibility support is retired from the published browser bundle.',
  },
  {
    lawId: 'oxlint-type-aware-governance',
    file: '.config/oxlint.json',
    repo: 'oxc-project/oxc',
    issue: 'type-aware-rules',
    checkedTag: 'v1.97.0',
    sourceUrl: 'https://github.com/oxc-project/oxc',
    summary:
      'Enforce repository-specific JS plugin rules alongside type-aware oxlint checks.',
    expiresWhen:
      'Upstream oxlint ships native equivalents for custom nwsapi plugin rules.',
  },
] as const

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u
const INLINE_ANNOTATION_RE = /@law-upstream\s+(\{[^\n]+\})/gu

export function parseInlineUpstreamAnnotations(
  file: string,
  text: string,
): { entries: LawUpstreamEntry[]; findings: ResultFinding[] } {
  const entries: LawUpstreamEntry[] = []
  const findings: ResultFinding[] = []
  for (const match of text.matchAll(INLINE_ANNOTATION_RE)) {
    try {
      const parsed = JSON.parse(match[1]!) as Partial<LawUpstreamEntry>
      if (
        !parsed.lawId ||
        !parsed.repo ||
        parsed.issue === undefined ||
        !parsed.checkedTag ||
        !parsed.sourceUrl
      ) {
        findings.push({
          severity: 'error',
          code: 'MALFORMED_LAW_UPSTREAM',
          file,
          message: `@law-upstream annotation in ${file} must declare lawId, repo, issue, checkedTag, and sourceUrl.`,
        })
        continue
      }
      entries.push({
        lawId: parsed.lawId,
        file,
        repo: parsed.repo,
        issue: parsed.issue,
        checkedTag: parsed.checkedTag,
        sourceUrl: parsed.sourceUrl,
        summary: parsed.summary ?? `Upstream workaround ${parsed.lawId}`,
        expiresWhen: parsed.expiresWhen ?? 'Upstream fix lands.',
      })
    } catch (error) {
      findings.push({
        severity: 'error',
        code: 'MALFORMED_LAW_UPSTREAM',
        file,
        message: `Invalid JSON in @law-upstream annotation in ${file}: ${String(error)}`,
      })
    }
  }
  return { entries, findings }
}

export function validateUpstreamEntry(
  root: string,
  entry: LawUpstreamEntry,
): ResultFinding[] {
  const findings: ResultFinding[] = []
  if (!existsSync(path.join(root, entry.file))) {
    findings.push({
      severity: 'error',
      code: 'LAW_UPSTREAM_MISSING_FILE',
      file: entry.file,
      message: `Tracked upstream law file "${entry.file}" for "${entry.lawId}" does not exist.`,
    })
  }
  if (!REPO_SLUG_RE.test(entry.repo)) {
    findings.push({
      severity: 'error',
      code: 'LAW_UPSTREAM_INVALID_REPO',
      file: entry.file,
      message: `Invalid upstream repo "${entry.repo}" for "${entry.lawId}"; expected owner/name.`,
    })
  }
  if (!entry.sourceUrl.startsWith('https://')) {
    findings.push({
      severity: 'error',
      code: 'LAW_UPSTREAM_INVALID_URL',
      file: entry.file,
      message: `Upstream sourceUrl "${entry.sourceUrl}" for "${entry.lawId}" must use https://.`,
    })
  }
  if (!entry.checkedTag.trim()) {
    findings.push({
      severity: 'error',
      code: 'LAW_UPSTREAM_EMPTY_TAG',
      file: entry.file,
      message: `Upstream entry "${entry.lawId}" must declare a non-empty checkedTag.`,
    })
  }
  return findings
}

export function checkLawUpstreams(
  root = REPO_ROOT,
  entries: readonly LawUpstreamEntry[] = LAW_UPSTREAM_REGISTRY,
) {
  const startedAt = performance.now()
  const findings: ResultFinding[] = []
  const seenIds = new Set<string>()
  for (const entry of entries) {
    if (seenIds.has(entry.lawId)) {
      findings.push({
        severity: 'error',
        code: 'LAW_UPSTREAM_DUPLICATE_ID',
        file: entry.file,
        message: `Duplicate lawId "${entry.lawId}" in LAW_UPSTREAM_REGISTRY.`,
      })
      continue
    }
    seenIds.add(entry.lawId)
    findings.push(...validateUpstreamEntry(root, entry))
  }
  let inlineAnnotations = 0
  const scriptFiles = globSync('scripts/**/*.mts', { cwd: root }).map(
    normalizePath,
  )
  for (const file of scriptFiles) {
    const content = readFileSync(path.join(root, file), 'utf8')
    if (!content.includes('@law-upstream')) {
      continue
    }
    const parsed = parseInlineUpstreamAnnotations(file, content)
    inlineAnnotations += parsed.entries.length
    findings.push(...parsed.findings)
    for (const inlineEntry of parsed.entries) {
      findings.push(...validateUpstreamEntry(root, inlineEntry))
    }
  }
  return createResult({
    command: 'codify:upstreams:check',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      registeredEntries: entries.length,
      inlineAnnotations,
      entries,
    },
    nextAction:
      findings.length === 0
        ? null
        : 'Fix invalid @law-upstream metadata or missing law files.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'codify:upstreams:check',
      brief: message`Validate @law-upstream workaround registry and inline expiry annotations.`,
      description:
        'Validate @law-upstream workaround metadata for expiry governance.',
      mutates: false,
      extraParsers: {
        auditUpstreams: withDefault(flag('--audit-upstreams'), false),
      },
      extraOptions: ['--audit-upstreams'],
    },
    args,
    () => checkLawUpstreams(root),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
