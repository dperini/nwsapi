import { execFileSync } from 'node:child_process'
import { object } from '@optique/core/constructs'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { HELP_SHOWN, runCli } from '../../lib/cli/parser.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import {
  createResult,
  emitResult,
  type ResultFinding,
} from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import {
  hasActiveLeaseEnv,
  isManagedWorktreeDepsLease,
} from '../../lib/worktree-deps.mts'
import { inspectNodeModules } from '../../worktree/ensure-deps/run.mts'

export interface GitHygieneReport {
  branch: string
  head: string
  clean: boolean
  staged: string[]
  modified: string[]
  untracked: string[]
  nodeModules: ReturnType<typeof inspectNodeModules>
  worktreeCount: number
}

export function parsePorcelainStatus(output: string) {
  const staged: string[] = []
  const modified: string[] = []
  const untracked: string[] = []
  for (const line of output.split(/\r?\n/)) {
    if (line.length < 4) {
      continue
    }
    const indexCode = line[0]!
    const treeCode = line[1]!
    const file = line.slice(3)
    if (indexCode === '?' && treeCode === '?') {
      untracked.push(file)
      continue
    }
    if (indexCode !== ' ') {
      staged.push(file)
    }
    if (treeCode !== ' ') {
      modified.push(file)
    }
  }
  return { staged, modified, untracked }
}

export function inspectGitHygiene(
  root = REPO_ROOT,
  options: {
    strictClean?: boolean | undefined
    runGit?: (args: string[], cwd: string) => string
  } = {},
) {
  const startedAt = performance.now()
  const runGit =
    options.runGit ??
    ((gitArgs, cwd) => execFileSync('git', gitArgs, { cwd, encoding: 'utf8' }))
  const branch = runGit(['branch', '--show-current'], root).trim()
  const head = runGit(['rev-parse', '--short', 'HEAD'], root).trim()
  const statusOutput = runGit(['status', '--porcelain=v1'], root)
  const parsed = parsePorcelainStatus(statusOutput)
  const worktreesRaw = runGit(['worktree', 'list', '--porcelain'], root)
  const worktreeCount = worktreesRaw
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree ')).length
  const nodeModules = inspectNodeModules(root)
  const managedLease =
    hasActiveLeaseEnv(root) && isManagedWorktreeDepsLease(root)
  const lingeringSymlink = nodeModules.status === 'symlink' && !managedLease
  const clean =
    parsed.staged.length === 0 &&
    parsed.modified.length === 0 &&
    parsed.untracked.length === 0
  const findings: ResultFinding[] = []
  if (lingeringSymlink) {
    findings.push({
      severity: 'error',
      code: 'LINGERING_NODE_MODULES_SYMLINK',
      file: 'node_modules',
      message: `node_modules is a symlink pointing to ${nodeModules.symlinkTarget ?? 'unknown'}. Clean it up with worktree:ensure-deps --clean.`,
    })
  }
  if (!clean) {
    findings.push({
      severity: options.strictClean ? 'error' : 'info',
      code: 'DIRTY_WORKTREE',
      message: `Worktree has ${parsed.staged.length} staged, ${parsed.modified.length} modified, and ${parsed.untracked.length} untracked paths.`,
    })
  }
  const hasErrors = findings.some(item => item.severity === 'error')
  const data: GitHygieneReport = {
    branch,
    head,
    clean,
    staged: parsed.staged,
    modified: parsed.modified,
    untracked: parsed.untracked,
    nodeModules,
    worktreeCount,
  }
  return createResult({
    command: 'git:hygiene',
    status: hasErrors ? 'failed' : 'passed',
    startedAt,
    findings,
    data,
    nextAction: lingeringSymlink
      ? 'pnpm run worktree:ensure-deps -- --clean'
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
      strictClean: withDefault(flag('--strict-clean'), false),
      json: withDefault(flag('--json'), false),
    }),
    'git:hygiene',
    args[0] === '--' ? args.slice(1) : args,
    {
      brief: message`Inspect git branch, worktree cleanliness, worktree count, and node_modules symlink hygiene.`,
    },
  )
  if (values === HELP_SHOWN) {
    return 0
  }
  const result = inspectGitHygiene(root, { strictClean: values.strictClean })
  return emitResult(result, values.json, log)
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
