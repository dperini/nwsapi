import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, emitResult } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import {
  acquireWorktreeDepsLease,
  cleanNodeModulesSymlink,
  collectDonorCandidates,
  discoverSourceNodeModules,
  filterValidDonors,
  formatLeaseEnvValue,
  inspectNodeModules,
  readLockfile,
  selectMatchingDonor,
  WORKTREE_DEPS_LEASE_ENV,
  type DepsState,
} from '../../lib/worktree-deps.mts'

export {
  cleanNodeModulesSymlink,
  collectDonorCandidates,
  discoverSourceNodeModules,
  filterValidDonors,
  formatLeaseEnvValue,
  inspectNodeModules,
  readLockfile,
  selectMatchingDonor,
  type DepsState,
}

export const WORKTREE_ENSURE_DEPS_HELP = `Usage: worktree:ensure-deps [options] [-- <command...>]

Inspect, clean, or transiently link worktree node_modules with guaranteed cleanup.

Options:
  --source <path>  Explicit donor node_modules directory
  --check          Fail if a lingering node_modules symlink exists
  --clean          Remove a lingering node_modules symlink
  --exec           Run a command with transient node_modules linking
  --dry-run        Preview actions without modifying the filesystem
  --json           Emit schemaVersion 1 JSON output
  -h, --help       Show this help`

export function runWithWorktreeDeps(options: {
  root?: string
  source?: string | undefined
  command: string[]
  dryRun?: boolean | undefined
}): {
  exitCode: number
  linkedTemporarily: boolean
  source?: string | undefined
} {
  const root = options.root ?? REPO_ROOT
  const state = inspectNodeModules(root)
  if (state.status === 'missing') {
    const donor = discoverSourceNodeModules(root, options.source)
    if (!donor) {
      throw new Error(
        'No donor node_modules found in sibling worktrees. Pass --source <path> or run pnpm install.',
      )
    }
    if (options.dryRun) {
      return { exitCode: 0, linkedTemporarily: true, source: donor }
    }
  } else if (options.dryRun) {
    return {
      exitCode: 0,
      linkedTemporarily: false,
      source: state.symlinkTarget,
    }
  }
  const lease = acquireWorktreeDepsLease(root, options.source)
  try {
    const [cmd, ...cmdArgs] = options.command
    if (!cmd) {
      return {
        exitCode: 0,
        linkedTemporarily: lease.linked,
        source: lease.donor,
      }
    }
    const env = lease.active
      ? {
          ...process.env,
          [WORKTREE_DEPS_LEASE_ENV]: formatLeaseEnvValue(root),
        }
      : process.env
    const result = spawnSync(cmd, cmdArgs, {
      cwd: root,
      env,
      stdio: 'inherit',
    })
    if (result.error) {
      throw result.error
    }
    return {
      exitCode: result.status ?? 1,
      linkedTemporarily: lease.linked,
      source: lease.donor,
    }
  } finally {
    lease.release()
  }
}

export function handleCleanMode(
  root: string,
  dryRun: boolean,
  json: boolean,
  startedAt: number,
  log: (line: string) => void,
): number {
  const state = inspectNodeModules(root)
  const data = dryRun
    ? { action: 'clean', ...state }
    : cleanNodeModulesSymlink(root)
  return emitResult(
    createResult({
      command: 'worktree:ensure-deps',
      status: dryRun ? 'preview' : 'passed',
      startedAt,
      data,
      nextAction: null,
    }),
    json,
    log,
  )
}

export function handleExecMode(
  options: {
    root: string
    source?: string | undefined
    command: string[]
    dryRun: boolean
    json: boolean
    startedAt: number
  },
  log: (line: string) => void,
): number {
  const run = runWithWorktreeDeps({
    root: options.root,
    source: options.source,
    command: options.command,
    dryRun: options.dryRun,
  })
  if (options.json || options.dryRun) {
    const status = options.dryRun
      ? 'preview'
      : run.exitCode === 0
        ? 'passed'
        : 'failed'
    return emitResult(
      createResult({
        command: 'worktree:ensure-deps',
        status,
        startedAt: options.startedAt,
        data: { command: options.command, ...run },
        nextAction: null,
      }),
      options.json,
      log,
    )
  }
  return run.exitCode
}

export function handleInspectMode(
  options: {
    root: string
    source?: string | undefined
    check: boolean
    json: boolean
    startedAt: number
  },
  log: (line: string) => void,
): number {
  const state = inspectNodeModules(options.root)
  const donor =
    state.status === 'missing'
      ? discoverSourceNodeModules(options.root, options.source)
      : undefined
  const ok = !options.check || state.status !== 'symlink'
  return emitResult(
    createResult({
      command: 'worktree:ensure-deps',
      status: ok ? 'passed' : 'failed',
      startedAt: options.startedAt,
      findings: ok
        ? []
        : [
            {
              severity: 'error',
              code: 'LINGERING_NODE_MODULES_SYMLINK',
              file: 'node_modules',
              message: `Found lingering node_modules symlink -> ${state.symlinkTarget ?? 'unknown'}.`,
            },
          ],
      data: { ...state, donor },
      nextAction: ok ? null : 'pnpm run worktree:ensure-deps -- --clean',
    }),
    options.json,
    log,
  )
}

export function splitWorktreeArgs(rawArgs: readonly string[]): {
  flagArgs: string[]
  execCommand: string[]
} {
  // pnpm forwards a leading "--" before script flags (e.g. `pnpm run worktree:ensure-deps -- --check`).
  const normalized =
    rawArgs[0] === '--' && rawArgs[1]?.startsWith('-')
      ? rawArgs.slice(1)
      : [...rawArgs]
  const separator = normalized.indexOf('--')
  if (separator === -1) {
    return { flagArgs: normalized, execCommand: [] }
  }
  return {
    flagArgs: normalized.slice(0, separator),
    execCommand: normalized.slice(separator + 1),
  }
}

export function parseWorktreeFlags(flagArgs: readonly string[]) {
  const { values, positionals } = parseArgs({
    args: [...flagArgs],
    allowPositionals: true,
    strict: true,
    options: {
      source: { type: 'string' },
      check: { type: 'boolean', default: false },
      clean: { type: 'boolean', default: false },
      exec: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  return {
    source: values.source,
    check: values.check,
    clean: values.clean,
    exec: values.exec,
    dryRun: values['dry-run'],
    json: values.json,
    help: values.help,
    rest: positionals,
  }
}

export function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): number {
  const startedAt = performance.now()
  const { flagArgs, execCommand } = splitWorktreeArgs(args)
  if (flagArgs.includes('--help') || flagArgs.includes('-h')) {
    log(WORKTREE_ENSURE_DEPS_HELP)
    return 0
  }
  const values = parseWorktreeFlags(flagArgs)
  if (values.help) {
    log(WORKTREE_ENSURE_DEPS_HELP)
    return 0
  }
  if (values.clean) {
    return handleCleanMode(root, values.dryRun, values.json, startedAt, log)
  }
  if (values.exec || execCommand.length > 0 || values.rest.length > 0) {
    const command = execCommand.length > 0 ? execCommand : [...values.rest]
    return handleExecMode(
      {
        root,
        source: values.source,
        command,
        dryRun: values.dryRun,
        json: values.json,
        startedAt,
      },
      log,
    )
  }
  return handleInspectMode(
    {
      root,
      source: values.source,
      check: values.check,
      json: values.json,
      startedAt,
    },
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
