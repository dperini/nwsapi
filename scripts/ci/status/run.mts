import { execFileSync, spawnSync } from 'node:child_process'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { integer, string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'ci:status',
  category: 'ci',
  description:
    'Inspect recent GitHub Actions workflow run status or watch an active run.',
  dryRun: true,
} as const

export interface WorkflowRunSummary {
  databaseId: number
  workflowName: string
  status: string
  conclusion: string | null
  headBranch: string
  headSha: string
  url: string
  createdAt: string
}

export type GhRunner = (
  args: string[],
  cwd: string,
  inherit?: boolean,
) => { status: number | null; stdout: string; stderr: string }

export function defaultRunGh(
  ghArgs: string[],
  cwd: string,
  inherit = false,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('gh', ghArgs, {
    cwd,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

export function currentBranch(root = REPO_ROOT): string {
  try {
    return execFileSync('git', ['branch', '--show-current'], {
      cwd: root,
      encoding: 'utf8',
    }).trim()
  } catch {
    return ''
  }
}

export function ciStatusArgs(branch: string, limit: number): string[] {
  return [
    'run',
    'list',
    ...(branch ? ['--branch', branch] : []),
    '--limit',
    String(limit),
    '--json',
    'databaseId,workflowName,status,conclusion,headBranch,headSha,url,createdAt',
  ]
}

export function ciWatchArgs(runId?: string | undefined): string[] {
  return ['run', 'watch', ...(runId ? [runId] : []), '--exit-status']
}

export function resolveWatchRunId(
  options: {
    runId?: string | undefined
    branch: string
    limit: number
    root: string
    dryRun?: boolean | undefined
  },
  runGh: GhRunner,
): string | undefined {
  if (options.runId || options.dryRun) {
    return options.runId
  }
  const listOutcome = runGh(
    ciStatusArgs(options.branch, options.limit),
    options.root,
  )
  if (listOutcome.status !== 0) {
    return undefined
  }
  const listed = JSON.parse(listOutcome.stdout || '[]') as WorkflowRunSummary[]
  const active = listed.find(run => run.status !== 'completed') ?? listed[0]
  return active ? String(active.databaseId) : undefined
}

export function runCiWatch(
  options: {
    branch: string
    limit: number
    runId?: string | undefined
    dryRun?: boolean | undefined
    root: string
    startedAt: number
  },
  runGh: GhRunner,
) {
  const targetRunId = resolveWatchRunId(options, runGh)
  const watchArgs = ciWatchArgs(targetRunId)
  if (options.dryRun) {
    return createResult({
      command: 'ci:status',
      status: 'preview',
      startedAt: options.startedAt,
      data: {
        branch: options.branch,
        mode: 'watch',
        runId: targetRunId ?? null,
        command: 'gh',
        args: watchArgs,
      },
      nextAction: 'Run without --dry-run to watch the workflow run.',
    })
  }
  if (!targetRunId) {
    return createResult({
      command: 'ci:status',
      status: 'failed',
      startedAt: options.startedAt,
      findings: [
        {
          severity: 'error',
          code: 'NO_RUN_TO_WATCH',
          message: `No GitHub Actions workflow run found to watch for branch "${options.branch || 'default'}".`,
        },
      ],
      nextAction: 'Specify --run-id <id> or trigger a CI workflow first.',
    })
  }
  const outcome = runGh(watchArgs, options.root, true)
  const ok = outcome.status === 0
  return createResult({
    command: 'ci:status',
    status: ok ? 'passed' : 'failed',
    startedAt: options.startedAt,
    findings: ok
      ? []
      : [
          {
            severity: 'error',
            code: 'CI_WATCH_FAILED',
            message:
              outcome.stderr.trim() ||
              `Watched run ${targetRunId} completed with failure.`,
          },
        ],
    data: { branch: options.branch, mode: 'watch', runId: targetRunId },
    nextAction: ok ? null : `pnpm run ci:triage -- --run-id ${targetRunId}`,
  })
}

export function queryCiStatus(
  options: {
    branch?: string | undefined
    limit?: number | undefined
    watch?: boolean | undefined
    runId?: string | undefined
    dryRun?: boolean | undefined
    root?: string
    runGh?: GhRunner | undefined
  } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const branch = options.branch ?? currentBranch(root)
  const limit = options.limit ?? 10
  const runGh = options.runGh ?? defaultRunGh

  if (options.watch) {
    return runCiWatch(
      {
        branch,
        limit,
        runId: options.runId,
        dryRun: options.dryRun,
        root,
        startedAt,
      },
      runGh,
    )
  }

  const args = ciStatusArgs(branch, limit)
  if (options.dryRun) {
    return createResult({
      command: 'ci:status',
      status: 'preview',
      startedAt,
      data: { branch, limit, command: 'gh', args },
      nextAction: 'Run without --dry-run to query GitHub Actions.',
    })
  }
  const outcome = runGh(args, root)
  if (outcome.status !== 0) {
    return createResult({
      command: 'ci:status',
      status: 'failed',
      startedAt,
      findings: [
        {
          severity: 'error',
          code: 'GH_QUERY_FAILED',
          message: outcome.stderr.trim() || 'gh run list failed.',
        },
      ],
      nextAction: 'Ensure GitHub CLI (gh) is installed and authenticated.',
    })
  }
  const runs = JSON.parse(outcome.stdout || '[]') as WorkflowRunSummary[]
  const failing = runs.filter(run => run.conclusion === 'failure')
  return createResult({
    command: 'ci:status',
    status: failing.length > 0 ? 'failed' : 'passed',
    startedAt,
    findings: failing.map(run => ({
      severity: 'error' as const,
      code: 'CI_RUN_FAILED',
      message: `${run.workflowName} #${run.databaseId} failed on ${run.headBranch} (${run.url})`,
    })),
    data: { branch, limit, runs },
    nextAction:
      failing.length > 0
        ? `pnpm run ci:triage -- --run-id ${failing[0]!.databaseId}`
        : null,
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'ci:status',
      brief: message`Inspect recent GitHub Actions workflow run status or watch an active run.`,
      description: commandMeta.description,
      mutates: false,
      extraParsers: {
        branch: optional(option('--branch', string())),
        limit: withDefault(
          option('--limit', integer({ min: 1, max: 100 })),
          10,
        ),
        watch: withDefault(flag('--watch'), false),
        runId: optional(option('--run-id', string())),
      },
      extraOptions: ['--branch', '--limit', '--watch', '--run-id'],
    },
    args,
    values =>
      queryCiStatus({
        branch: values.branch,
        limit: values.limit,
        watch: values.watch,
        runId: values.runId,
        dryRun: values.dryRun,
        root,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
