import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, emitResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'

export function defaultWorktreePath(
  branch: string,
  tmpDir = os.tmpdir(),
): string {
  const safeSlug = branch
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-|-$/g, '')
  return path.join(tmpDir, `nwsapi-${safeSlug || 'worktree'}`)
}

export function planWorktreeCreate(options: {
  branch: string
  base: string
  directory: string
  branchExists: boolean
}) {
  const gitArgs = options.branchExists
    ? ['worktree', 'add', options.directory, options.branch]
    : ['worktree', 'add', '-b', options.branch, options.directory, options.base]
  return {
    branch: options.branch,
    base: options.base,
    directory: options.directory,
    branchExists: options.branchExists,
    gitArgs,
  }
}

export function branchExists(root: string, branch: string): boolean {
  try {
    execFileSync(
      'git',
      ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
      {
        cwd: root,
        stdio: 'ignore',
      },
    )
    return true
  } catch {
    return false
  }
}

export function createWorktree(options: {
  branch: string
  base?: string | undefined
  dir?: string | undefined
  dryRun?: boolean | undefined
  root?: string
  runGit?: (args: string[], cwd: string) => void
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const base = options.base ?? 'HEAD'
  const directory = options.dir
    ? path.resolve(options.dir)
    : defaultWorktreePath(options.branch)
  const exists = branchExists(root, options.branch)
  const plan = planWorktreeCreate({
    branch: options.branch,
    base,
    directory,
    branchExists: exists,
  })
  if (options.dryRun) {
    return createResult({
      command: 'worktree:create',
      status: 'preview',
      startedAt,
      data: plan,
      nextAction: `Run without --dry-run to create ${directory}.`,
    })
  }
  if (existsSync(directory)) {
    return createResult({
      command: 'worktree:create',
      status: 'failed',
      startedAt,
      findings: [
        {
          severity: 'error',
          code: 'WORKTREE_PATH_EXISTS',
          file: directory,
          message: `Target worktree directory already exists: ${directory}`,
        },
      ],
      nextAction: 'Choose a different --dir or remove the existing directory.',
    })
  }
  const runGit =
    options.runGit ??
    ((gitArgs, cwd) => {
      execFileSync('git', gitArgs, { cwd, stdio: 'inherit' })
    })
  runGit(plan.gitArgs, root)
  return createResult({
    command: 'worktree:create',
    status: 'passed',
    startedAt,
    data: plan,
    nextAction: `cd ${directory}`,
  })
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const values = runCli(
    object({
      branch: option('--branch', string()),
      base: optional(option('--base', string())),
      dir: optional(option('--dir', string())),
      dryRun: withDefault(flag('--dry-run'), false),
      json: withDefault(flag('--json'), false),
    }),
    'worktree:create',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Create an isolated git worktree under os.tmpdir() for a branch.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = createWorktree({
    branch: values.branch,
    base: values.base,
    dir: values.dir,
    dryRun: values.dryRun,
    root,
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
