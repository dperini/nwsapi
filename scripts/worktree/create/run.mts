import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import type { WorktreeMetadata } from '../../develop/worktree/lease.mts'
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
  return path.join(
    tmpDir,
    `nwsapi-worktree-${safeSlug || 'branch'}`,
    'checkout',
  )
}

export function planWorktreeCreate(options: {
  branch: string
  base: string
  directory: string
  branchExists: boolean
  metadataPath?: string | undefined
}) {
  const gitArgs = options.branchExists
    ? ['worktree', 'add', options.directory, options.branch]
    : ['worktree', 'add', '-b', options.branch, options.directory, options.base]
  return {
    branch: options.branch,
    base: options.base,
    directory: options.directory,
    branchExists: options.branchExists,
    ...(options.metadataPath ? { metadataPath: options.metadataPath } : {}),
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

export function readGitTrimmed(
  root: string,
  args: string[],
): string | undefined {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return undefined
  }
}

export function resolveWorktreeLocation(options: {
  branch: string
  dir?: string | undefined
  tmpDir: string
  dryRun?: boolean | undefined
}): { directory: string; metadataPath?: string | undefined } {
  if (options.dir) {
    return { directory: path.resolve(options.dir) }
  }
  const directory = options.dryRun
    ? defaultWorktreePath(options.branch, options.tmpDir)
    : path.join(
        mkdtempSync(path.join(options.tmpDir, 'nwsapi-worktree-')),
        'checkout',
      )
  return {
    directory,
    metadataPath: path.join(path.dirname(directory), '.nwsapi-worktree.json'),
  }
}

export function writeManagedWorktreeMetadata(options: {
  root: string
  directory: string
  metadataPath: string
  branch: string
  base: string
  target?: string | undefined
}): void {
  const commonDir = readGitTrimmed(options.root, [
    'rev-parse',
    '--git-common-dir',
  ])
  const sourceHead =
    readGitTrimmed(options.directory, ['rev-parse', 'HEAD']) ??
    readGitTrimmed(options.root, ['rev-parse', options.base]) ??
    '0000000000000000000000000000000000000000'
  const currentBranch = readGitTrimmed(options.root, [
    'branch',
    '--show-current',
  ])
  const targetBranch = options.target ?? (currentBranch || 'master')
  const leaseToken = randomUUID()
  const metadata: WorktreeMetadata = {
    schemaVersion: 1,
    repository: commonDir
      ? realpathSync(path.resolve(options.root, commonDir))
      : realpathSync(options.root),
    path: realpathSync(options.directory),
    version: 'v3',
    sourceBranch: options.branch,
    sourceHead,
    targetBranch,
    owner: 'worktree:create',
    leaseToken,
    releasedToken: leaseToken,
    releasedAt: Date.now(),
    hostname: os.hostname(),
  }
  writeFileSync(
    options.metadataPath,
    JSON.stringify(metadata, null, 2) + '\n',
    'utf8',
  )
}

export function createWorktree(options: {
  branch: string
  base?: string | undefined
  target?: string | undefined
  dir?: string | undefined
  tmpDir?: string | undefined
  dryRun?: boolean | undefined
  root?: string
  runGit?: (args: string[], cwd: string) => void
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const base = options.base ?? 'HEAD'
  const tmpDir = options.tmpDir ?? os.tmpdir()
  const exists = branchExists(root, options.branch)
  const { directory, metadataPath } = resolveWorktreeLocation({
    branch: options.branch,
    dir: options.dir,
    tmpDir,
    dryRun: options.dryRun,
  })
  const plan = planWorktreeCreate({
    branch: options.branch,
    base,
    directory,
    branchExists: exists,
    metadataPath,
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
  if (metadataPath && existsSync(directory)) {
    writeManagedWorktreeMetadata({
      root,
      directory,
      metadataPath,
      branch: options.branch,
      base,
      target: options.target,
    })
  }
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
      target: optional(option('--target', string())),
      dir: optional(option('--dir', string())),
      dryRun: withDefault(flag('--dry-run'), false),
      json: withDefault(flag('--json'), false),
    }),
    'worktree:create',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Create an isolated git worktree under os.tmpdir() with sweepable metadata.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = createWorktree({
    branch: values.branch,
    base: values.base,
    target: values.target,
    dir: values.dir,
    dryRun: values.dryRun,
    root,
  })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
