import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { sweepWorktrees } from '../../develop/worktree/sweep.mts'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'worktree:sweep',
  category: 'worktree',
  description:
    'Preview or remove clean, merged helper-owned git worktrees under os.tmpdir().',
  dryRun: true,
} as const

export interface WorktreeSweepEntry {
  path: string
  status: 'removed' | 'retained'
  reason: string
}

export async function runWorktreeSweep(options: {
  root?: string | undefined
  apply?: boolean | undefined
  dryRun?: boolean | undefined
  temporaryRoot?: string | undefined
  sweep?: typeof sweepWorktrees | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const shouldApply = Boolean(options.apply) && !options.dryRun
  const sweep = options.sweep ?? sweepWorktrees
  const results = await sweep(root, shouldApply, options.temporaryRoot)
  const eligible = results.filter(
    item => item.reason === 'eligible; preview only',
  )
  const removed = results.filter(item => item.status === 'removed')
  const retained = results.filter(item => item.status === 'retained')

  if (!shouldApply) {
    return createResult({
      command: 'worktree:sweep',
      status: 'preview',
      startedAt,
      data: {
        totalCandidates: results.length,
        eligibleCount: eligible.length,
        retainedCount: retained.length,
        candidates: results,
      },
      nextAction:
        eligible.length > 0 ? 'pnpm run worktree:sweep --apply' : null,
    })
  }

  return createResult({
    command: 'worktree:sweep',
    status: 'passed',
    startedAt,
    data: {
      totalCandidates: results.length,
      removedCount: removed.length,
      retainedCount: retained.length,
      removed: removed.map(item => item.path),
      candidates: results,
    },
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
      name: 'worktree:sweep',
      brief: message`Preview or remove clean, merged, lease-released helper-owned git worktrees (requires --apply to remove).`,
      description: commandMeta.description,
      mutates: true,
      extraParsers: {
        apply: withDefault(flag('--apply'), false),
      },
      extraOptions: ['--apply'],
    },
    args,
    async values =>
      await runWorktreeSweep({
        root,
        apply: values.apply,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
