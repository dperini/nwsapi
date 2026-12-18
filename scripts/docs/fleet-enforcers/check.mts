import { existsSync, readFileSync } from 'node:fs'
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
import { collectMarkdownFiles } from '../links/check.mts'

export const FLEET_ENFORCER_PATTERNS = [
  'docs/fleet/agents.md/**/*.md',
  'docs/fleet/development/commands.md',
] as const

export const MEMBER_ENFORCER_PATTERNS = ['AGENTS.md', 'agents/**/*.md'] as const

export const FLEET_TO_MEMBER_ENFORCER_MAP: Readonly<Record<string, string>> = {
  'scripts/check/check-names.mts': 'scripts/naming/check.mts',
  'scripts/check/no-burn-down-lists.mts':
    '.config/repo/oxlint-plugin/rules/no-burn-down-lists/index.mts',
  '.config/fleet/oxlintrc.json': '.config/oxlint.json',
  '.claude/hooks/fleet/inline-script-defer-guard/':
    'scripts/codify/hooks/run.mts',
}

export interface EnforcerReference {
  file: string
  target: string
  exists: boolean
  memberEquivalent?: string | undefined
}

export function extractEnforcerPaths(content: string): string[] {
  const refs = new Set<string>()
  const pattern =
    /`((?:scripts|\.claude\/hooks|\.config)\/[a-zA-Z0-9._/-]+(?:\.mts|\.json|\/))`/g
  for (const match of content.matchAll(pattern)) {
    const candidate = match[1]!
    if (!candidate.includes('<') && !candidate.includes('*')) {
      refs.add(candidate)
    }
  }
  return [...refs].toSorted((left, right) => left.localeCompare(right))
}

export function auditMemberEnforcerDocs(
  root: string,
  patterns: readonly string[],
  references: EnforcerReference[],
  findings: ResultFinding[],
): number {
  const files = collectMarkdownFiles(root, patterns)
  for (const file of files) {
    const normalized = normalizePath(file)
    const content = readFileSync(path.join(root, file), 'utf8')
    for (const target of extractEnforcerPaths(content)) {
      if (
        target.startsWith('.config/generated/') ||
        target.includes('example') ||
        target.startsWith('scripts/rust/') ||
        target.startsWith('scripts/sync/') ||
        target === 'scripts/git/push-3-rs/run.mts'
      ) {
        if (
          !existsSync(path.join(root, 'rust/Cargo.toml')) &&
          (target.startsWith('scripts/rust/') ||
            target.startsWith('scripts/sync/') ||
            target === 'scripts/git/push-3-rs/run.mts')
        ) {
          continue
        }
      }
      const exists = existsSync(path.join(root, target))
      references.push({ file: normalized, target, exists })
      if (!exists) {
        findings.push({
          severity: 'error',
          code: 'MISSING_MEMBER_ENFORCER',
          file: normalized,
          message: `Member governance doc references missing enforcer path: ${target}`,
        })
      }
    }
  }
  return files.length
}

export function auditFleetEnforcers(
  root = REPO_ROOT,
  strict = false,
  patterns: readonly string[] = FLEET_ENFORCER_PATTERNS,
) {
  const startedAt = performance.now()
  const files = collectMarkdownFiles(root, patterns)
  const references: EnforcerReference[] = []
  const findings: ResultFinding[] = []
  const memberFiles = auditMemberEnforcerDocs(
    root,
    MEMBER_ENFORCER_PATTERNS,
    references,
    findings,
  )
  let mappedEquivalentsVerified = 0
  for (const file of files) {
    const normalized = normalizePath(file)
    const content = readFileSync(path.join(root, file), 'utf8')
    for (const target of extractEnforcerPaths(content)) {
      const exists = existsSync(path.join(root, target))
      const equivalent = FLEET_TO_MEMBER_ENFORCER_MAP[target]
      references.push({
        file: normalized,
        target,
        exists,
        memberEquivalent: equivalent,
      })
      if (equivalent) {
        if (existsSync(path.join(root, equivalent))) {
          mappedEquivalentsVerified += 1
        } else {
          findings.push({
            severity: 'error',
            code: 'MISSING_MEMBER_EQUIVALENT',
            file: normalized,
            message: `Mapped member enforcer "${equivalent}" for fleet target "${target}" does not exist on disk.`,
          })
        }
        continue
      }
      if (!exists) {
        findings.push({
          severity: strict ? 'error' : 'info',
          code: 'FLEET_TEMPLATE_ENFORCER',
          file: normalized,
          message: `Fleet doc cites template-only enforcer not present in member checkout: ${target}`,
        })
      }
    }
    if (content.includes('@socketsecurity/lib')) {
      findings.push({
        severity: strict ? 'error' : 'warning',
        code: 'FLEET_POLICY_DIVERGENCE',
        file: normalized,
        message:
          'Fleet doc references @socketsecurity/lib, which catalog:check disallows in this member repo.',
      })
    }
  }
  const hasErrors = findings.some(item => item.severity === 'error')
  return createResult({
    command: 'docs:fleet-enforcers:check',
    status: hasErrors ? 'failed' : 'passed',
    startedAt,
    findings,
    data: {
      scannedFiles: files.length + memberFiles,
      fleetFiles: files.length,
      memberFiles,
      totalReferences: references.length,
      mappedEquivalentsVerified,
      missingReferences: references.filter(
        ref => !ref.exists && !ref.memberEquivalent,
      ).length,
    },
    nextAction: hasErrors
      ? 'Fix broken member enforcer paths or mapped equivalents reported above.'
      : null,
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
      strict: withDefault(flag('--strict'), false),
    }),
    'docs:fleet-enforcers:check',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Audit member and fleet documentation enforcer references against actual checkout files.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = auditFleetEnforcers(root, values.strict)
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
