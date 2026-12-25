import { spawnSync } from 'node:child_process'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { integer, string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'ci:prune',
  category: 'ci',
  description: 'Preview or prune old completed GitHub Actions workflow runs.',
  dryRun: true,
} as const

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

export function resolvePruneEnvSettings(
  env: NodeJS.ProcessEnv = process.env,
  fallbackKeep = 10,
): { keep: number; apply: boolean } {
  const parsed = Number.parseInt(env['KEEP_COUNT'] ?? '', 10)
  const keep =
    Number.isFinite(parsed) && parsed >= 1 && parsed <= 100
      ? parsed
      : fallbackKeep
  const apply = (env['APPLY_PRUNE'] ?? '').toLowerCase() === 'true'
  return { keep, apply }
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

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'ci:prune',
      brief: message`Preview or prune old completed GitHub Actions workflow runs.`,
      description: commandMeta.description,
      mutates: true,
      extraParsers: {
        keep: withDefault(option('--keep', integer({ min: 1, max: 100 })), 10),
        branch: optional(option('--branch', string())),
        apply: withDefault(flag('--apply'), false),
        applyFromEnv: withDefault(flag('--apply-from-env'), false),
      },
      extraOptions: ['--keep', '--branch', '--apply', '--apply-from-env'],
    },
    args,
    values => {
      const envSettings = values.applyFromEnv
        ? resolvePruneEnvSettings(process.env, values.keep)
        : { keep: values.keep, apply: values.apply }
      return pruneCiRuns({
        keep: envSettings.keep,
        branch: values.branch,
        apply: envSettings.apply && !values.dryRun,
        root,
      })
    },
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
