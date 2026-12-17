import { execFileSync, spawnSync } from 'node:child_process'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { integer, string } from '@optique/core/valueparser'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, emitResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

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

export function queryCiStatus(
  options: {
    branch?: string | undefined
    limit?: number | undefined
    dryRun?: boolean | undefined
    root?: string
    runGh?: (
      args: string[],
      cwd: string,
    ) => { status: number | null; stdout: string; stderr: string }
  } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const branch = options.branch ?? currentBranch(root)
  const limit = options.limit ?? 10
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
  const runGh =
    options.runGh ??
    ((ghArgs, cwd) => {
      const result = spawnSync('gh', ghArgs, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return {
        status: result.status,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
      }
    })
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
        ? `Inspect failed run logs with: gh run view ${failing[0]!.databaseId} --log-failed`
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
      branch: optional(option('--branch', string())),
      limit: withDefault(option('--limit', integer({ min: 1, max: 100 })), 10),
      dryRun: withDefault(flag('--dry-run'), false),
      json: withDefault(flag('--json'), false),
    }),
    'ci:status',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Inspect recent GitHub Actions workflow run status for a branch.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = queryCiStatus({
    branch: values.branch,
    limit: values.limit,
    dryRun: values.dryRun,
    root,
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
