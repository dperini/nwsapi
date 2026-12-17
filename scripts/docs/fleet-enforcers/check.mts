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

export interface EnforcerReference {
  file: string
  target: string
  exists: boolean
}

export function extractEnforcerPaths(content: string): string[] {
  const refs = new Set<string>()
  const pattern =
    /`((?:scripts|\.claude\/hooks|\.config)\/[a-zA-Z0-9._/-]+(?:\.mts|\.json|\/))`/g
  for (const match of content.matchAll(pattern)) {
    refs.add(match[1]!)
  }
  return [...refs].toSorted((left, right) => left.localeCompare(right))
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
  for (const file of files) {
    const content = readFileSync(path.join(root, file), 'utf8')
    for (const target of extractEnforcerPaths(content)) {
      const exists = existsSync(path.join(root, target))
      references.push({ file: normalizePath(file), target, exists })
      if (!exists) {
        findings.push({
          severity: strict ? 'error' : 'info',
          code: 'FLEET_TEMPLATE_ENFORCER',
          file: normalizePath(file),
          message: `Fleet doc cites template-only enforcer not present in member checkout: ${target}`,
        })
      }
    }
    if (content.includes('@socketsecurity/lib')) {
      findings.push({
        severity: strict ? 'error' : 'warning',
        code: 'FLEET_POLICY_DIVERGENCE',
        file: normalizePath(file),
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
      scannedFiles: files.length,
      totalReferences: references.length,
      missingReferences: references.filter(ref => !ref.exists).length,
    },
    nextAction: hasErrors
      ? 'Reconcile fleet enforcer references or run without --strict for inventory mode.'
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
      brief: message`Audit fleet documentation references against actual member enforcers and policies.`,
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
