import { spawnSync } from 'node:child_process'
import { message } from '@optique/core/message'
import { optional } from '@optique/core/modifiers'
import { option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'ci:triage',
  category: 'ci',
  description:
    'Inspect recent failed GitHub Actions workflow runs and classify failing jobs.',
  dryRun: false,
} as const

export interface FailedRunEntry {
  databaseId: number
  name: string
  headBranch: string
  conclusion: string
  url: string
}

export function classifyCiFailure(logText: string): string {
  const lower = logText.toLowerCase()
  if (
    lower.includes('missing_artifact') ||
    lower.includes('missing_rust_artifact')
  ) {
    return 'missing-build-artifact'
  }
  if (lower.includes('clippy') || lower.includes('cargo')) {
    return 'rust-toolchain-or-clippy'
  }
  if (lower.includes('oxlint') || lower.includes('oxfmt')) {
    return 'lint-or-format'
  }
  if (lower.includes('vitest') || lower.includes('assertionerror')) {
    return 'test-failure'
  }
  return 'unknown'
}

export function runCiTriage(options: {
  root?: string | undefined
  branch?: string | undefined
  runId?: string | undefined
  dryRun?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const listArgs = [
    'run',
    'list',
    '--status',
    'failure',
    '--limit',
    '5',
    '--json',
    'databaseId,name,headBranch,conclusion,url',
    ...(options.branch ? ['--branch', options.branch] : []),
  ]
  if (options.dryRun) {
    return createResult({
      command: 'ci:triage',
      status: 'preview',
      startedAt,
      data: { command: ['gh', ...listArgs], runId: options.runId },
      nextAction: 'pnpm run ci:triage -- --json',
    })
  }
  const listRes = spawnSync('gh', listArgs, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (listRes.status !== 0) {
    const findings: ResultFinding[] = [
      {
        severity: 'error',
        code: 'GH_TRIAGE_UNAVAILABLE',
        message: (
          listRes.stderr || 'Failed to query GitHub Actions runs via gh.'
        ).trim(),
      },
    ]
    return createResult({
      command: 'ci:triage',
      status: 'failed',
      startedAt,
      findings,
      nextAction: 'Authenticate gh CLI (`gh auth status`) and rerun.',
    })
  }
  const runs = JSON.parse(listRes.stdout || '[]') as FailedRunEntry[]
  const targetId =
    options.runId ?? (runs[0] ? String(runs[0].databaseId) : undefined)
  let classification = 'none'
  let excerpt = ''
  if (targetId) {
    const logRes = spawnSync('gh', ['run', 'view', targetId, '--log-failed'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const logText = logRes.stdout ?? ''
    classification = classifyCiFailure(logText)
    excerpt = logText.split(/\r?\n/).slice(-20).join('\n')
  }
  return createResult({
    command: 'ci:triage',
    status: 'passed',
    startedAt,
    data: {
      failedRuns: runs,
      inspectedRunId: targetId ?? null,
      classification,
      excerpt,
    },
    nextAction:
      runs.length === 0
        ? null
        : 'Reproduce locally with pnpm run get-green -- --scope all.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'ci:triage',
      brief: message`Inspect recent failed GitHub Actions runs and classify the failing lane.`,
      description: commandMeta.description,
      mutates: false,
      extraParsers: {
        branch: optional(option('--branch', string())),
        runId: optional(option('--run-id', string())),
      },
      extraOptions: ['--branch', '--run-id'],
    },
    args,
    values =>
      runCiTriage({
        root,
        branch: values.branch,
        runId: values.runId,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
