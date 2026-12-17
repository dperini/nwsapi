import { spawnSync } from 'node:child_process'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { integer, string } from '@optique/core/valueparser'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, emitResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export interface PrunableRun {
  databaseId: number
  workflowName: string
  status: string
  conclusion: string | null
  headBranch: string
  createdAt: string
}

export function selectRunsToPrune(
  runs: readonly PrunableRun[],
  keep: number,
): PrunableRun[] {
  const completed = runs.filter(run => run.status === 'completed')
  const byWorkflow = new Map<string, PrunableRun[]>()
  for (const run of completed) {
    const key = `${run.workflowName}::${run.headBranch}`
    const group = byWorkflow.get(key) ?? []
    group.push(run)
    byWorkflow.set(key, group)
  }
  const victims: PrunableRun[] = []
  for (const group of byWorkflow.values()) {
    const sorted = group.toSorted((left, right) =>
      right.createdAt.localeCompare(left.createdAt),
    )
    victims.push(...sorted.slice(keep))
  }
  return victims
}

export function defaultRunGh(
  ghArgs: string[],
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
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
}

export function deleteWorkflowRuns(
  toDelete: readonly PrunableRun[],
  root: string,
  runGh: typeof defaultRunGh,
) {
  const deleted: number[] = []
  const failed: Array<{ id: number; error: string }> = []
  for (const run of toDelete) {
    const removal = runGh(['run', 'delete', String(run.databaseId)], root)
    if (removal.status === 0) {
      deleted.push(run.databaseId)
    } else {
      failed.push({
        id: run.databaseId,
        error: removal.stderr.trim() || 'delete failed',
      })
    }
  }
  return { deleted, failed }
}

export function pruneCiRuns(
  options: {
    keep?: number | undefined
    branch?: string | undefined
    apply?: boolean | undefined
    root?: string
    runGh?: typeof defaultRunGh
  } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const keep = options.keep ?? 10
  const apply = options.apply ?? false
  const runGh = options.runGh ?? defaultRunGh
  const listArgs = [
    'run',
    'list',
    ...(options.branch ? ['--branch', options.branch] : []),
    '--limit',
    '100',
    '--json',
    'databaseId,workflowName,status,conclusion,headBranch,createdAt',
  ]
  const listed = runGh(listArgs, root)
  if (listed.status !== 0) {
    return createResult({
      command: 'ci:prune',
      status: 'failed',
      startedAt,
      findings: [
        {
          severity: 'error',
          code: 'GH_LIST_FAILED',
          message: listed.stderr.trim() || 'gh run list failed.',
        },
      ],
      nextAction: 'Verify GitHub CLI authentication and permissions.',
    })
  }
  const runs = JSON.parse(listed.stdout || '[]') as PrunableRun[]
  const toDelete = selectRunsToPrune(runs, keep)
  if (!apply) {
    return createResult({
      command: 'ci:prune',
      status: 'preview',
      startedAt,
      data: { keep, candidateCount: toDelete.length, candidates: toDelete },
      nextAction:
        toDelete.length > 0
          ? `Pass --apply to delete ${toDelete.length} older workflow run(s).`
          : null,
    })
  }
  const { deleted, failed } = deleteWorkflowRuns(toDelete, root, runGh)
  return createResult({
    command: 'ci:prune',
    status: failed.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings: failed.map(item => ({
      severity: 'error' as const,
      code: 'RUN_DELETE_FAILED',
      message: `Failed to delete workflow run #${item.id}: ${item.error}`,
    })),
    data: { keep, deletedCount: deleted.length, deleted },
    nextAction: null,
  })
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      keep: withDefault(option('--keep', integer({ min: 1, max: 100 })), 10),
      branch: optional(option('--branch', string())),
      apply: withDefault(flag('--apply'), false),
      dryRun: withDefault(flag('--dry-run'), false),
      json: withDefault(flag('--json'), false),
    }),
    'ci:prune',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Preview or prune old completed GitHub Actions workflow runs.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = pruneCiRuns({
    keep: values.keep,
    branch: values.branch,
    apply: values.apply && !values.dryRun,
    root,
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
