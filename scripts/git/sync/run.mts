import { execFileSync, spawnSync } from 'node:child_process'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export const commandMeta = {
  name: 'git:sync',
  category: 'git',
  description:
    'Safely fetch origin and fast-forward the current branch (previews by default).',
  dryRun: true,
} as const

export function executeGitSync(
  root: string,
  remote: string,
  branch: string,
): ResultFinding[] {
  const fetchRes = spawnSync('git', ['fetch', '--prune', remote, branch], {
    cwd: root,
    encoding: 'utf8',
  })
  if (fetchRes.status !== 0) {
    return [
      {
        severity: 'error',
        code: 'GIT_FETCH_FAILED',
        message: (fetchRes.stderr || 'git fetch failed').trim(),
      },
    ]
  }
  const mergeRes = spawnSync(
    'git',
    ['merge', '--ff-only', `${remote}/${branch}`],
    { cwd: root, encoding: 'utf8' },
  )
  if (mergeRes.status !== 0) {
    return [
      {
        severity: 'error',
        code: 'GIT_FF_MERGE_FAILED',
        message: (mergeRes.stderr || 'git merge --ff-only failed').trim(),
      },
    ]
  }
  return []
}

export function runGitSync(options: {
  root?: string | undefined
  remote?: string | undefined
  apply?: boolean | undefined
  dryRun?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const remote = options.remote ?? 'origin'
  const branch = execFileSync('git', ['branch', '--show-current'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  const statusText = execFileSync('git', ['status', '--porcelain=v1'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  const findings: ResultFinding[] = []
  if (!branch) {
    findings.push({
      severity: 'error',
      code: 'DETACHED_HEAD',
      message: 'Cannot sync a detached HEAD. Check out a branch first.',
    })
  }
  const plan = {
    branch,
    remote,
    clean: statusText.length === 0,
    steps: [
      `git fetch --prune ${remote} ${branch}`,
      `git merge --ff-only ${remote}/${branch}`,
    ],
  }
  if (options.dryRun || !options.apply) {
    return createResult({
      command: 'git:sync',
      status: findings.length > 0 ? 'failed' : 'preview',
      startedAt,
      findings,
      data: plan,
      nextAction:
        findings.length > 0
          ? 'Check out a branch before syncing.'
          : 'pnpm run git:sync -- --apply',
    })
  }
  if (statusText.length > 0) {
    findings.push({
      severity: 'error',
      code: 'DIRTY_WORKTREE',
      message:
        'Working tree has uncommitted changes; aborting fast-forward sync.',
    })
  }
  const syncFindings =
    findings.length > 0 ? findings : executeGitSync(root, remote, branch)
  return createResult({
    command: 'git:sync',
    status: syncFindings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings: syncFindings,
    data: plan,
    nextAction:
      syncFindings.length === 0
        ? null
        : 'Branch diverged from remote; rebase or reconcile manually.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'git:sync',
      brief: message`Safely fetch and fast-forward the current branch against its remote (previews by default).`,
      description: commandMeta.description,
      mutates: true,
      extraParsers: {
        remote: withDefault(option('--remote', string()), 'origin'),
        apply: withDefault(flag('--apply'), false),
      },
      extraOptions: ['--remote', '--apply'],
    },
    args,
    values =>
      runGitSync({
        root,
        remote: values.remote,
        apply: values.apply,
        dryRun: values.dryRun,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
