import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { optional, withDefault } from '@optique/core/modifiers'
import { flag, option } from '@optique/core/primitives'
import { string } from '@optique/core/valueparser'
import { runCodifyChecks } from '../../codify/run.mts'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import {
  hasActiveLeaseEnv,
  inspectNodeModules,
  isManagedWorktreeDepsLease,
} from '../../lib/worktree-deps.mts'
import { checkRustBudgets } from '../../rust/budget/check.mts'
import { checkRustGitignore } from '../../rust/gitignore/check.mts'
import { syncFrom3Ts } from '../../sync/3-ts/run.mts'

export const TARGET_BRANCH = 'prerelease/3-rs'

export type GitCommandRunner = (args: string[], cwd: string) => string

export function runFullVerificationGates(
  root: string,
  findings: ResultFinding[],
): void {
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  for (const script of ['rust:check', 'test:native', 'security'] as const) {
    const res = spawnSync(pnpm, ['run', script], {
      cwd: root,
      env: process.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (res.status !== 0) {
      findings.push({
        severity: 'error',
        code: 'FULL_GATE_FAILED',
        message: `Full preflight gate "${script}" failed with exit code ${res.status ?? 1}: ${(res.stderr || res.stdout || '').trim().split(/\r?\n/)[0] ?? ''}`,
      })
    }
  }
}

export function preflightPush3Rs(
  root = REPO_ROOT,
  options: {
    skipBudget?: boolean | undefined
    skipCodify?: boolean | undefined
    full?: boolean | undefined
    strictSymlink?: boolean | undefined
    runGit?: GitCommandRunner | undefined
  } = {},
) {
  const runGit =
    options.runGit ??
    ((args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }))
  const branch = runGit(['branch', '--show-current'], root).trim()
  const head = runGit(['rev-parse', '--short', 'HEAD'], root).trim()
  const status = runGit(['status', '--porcelain=v1'], root).trim()
  const findings: ResultFinding[] = []
  if (branch !== TARGET_BRANCH) {
    findings.push({
      severity: 'error',
      code: 'WRONG_BRANCH',
      message: `Expected branch ${TARGET_BRANCH}, found "${branch || 'detached'}".`,
    })
  }
  const deps = inspectNodeModules(root)
  const activeManagedLease =
    hasActiveLeaseEnv(root) && isManagedWorktreeDepsLease(root)
  if (deps.status === 'symlink' && !activeManagedLease) {
    findings.push({
      severity: options.strictSymlink === false ? 'warning' : 'error',
      code: 'LINGERING_NODE_MODULES_SYMLINK',
      file: 'node_modules',
      message:
        'Remove the node_modules symlink before pushing prerelease/3-rs.',
    })
  }
  const willRunCodify =
    !options.skipCodify && existsSync(path.join(root, 'scripts/codify/run.mts'))
  if (willRunCodify) {
    const codify = runCodifyChecks({
      root,
      skipArtifacts: options.skipBudget,
      skipRustArtifacts: options.skipBudget,
      strictMissing: false,
      json: true,
    })
    findings.push(...codify.findings.filter(f => f.severity === 'error'))
  } else {
    const gitignore = checkRustGitignore(root)
    findings.push(...gitignore.findings)
    if (existsSync(path.join(root, 'rust/sync-manifest.json'))) {
      const sync = syncFrom3Ts({ root, apply: false, dryRun: false })
      findings.push(...sync.findings.filter(f => f.severity === 'error'))
    }
    if (!options.skipBudget) {
      const budget = checkRustBudgets(root)
      findings.push(...budget.findings)
    }
  }
  if (options.full) {
    runFullVerificationGates(root, findings)
  }
  return {
    branch,
    head,
    clean: status.length === 0,
    findings,
  }
}

export function buildBackupRefName(now = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  return `refs/backups/3-rs/${stamp}`
}

export function executeSquashPush3Rs(
  runGit: GitCommandRunner,
  root: string,
  remote: string,
  backupRef: string,
  commitMessage: string,
): { previousHead: string; commit: string } {
  runGit(['fetch', remote, TARGET_BRANCH], root)
  const previousHead = runGit(['rev-parse', 'HEAD'], root).trim()
  runGit(['update-ref', backupRef, previousHead], root)
  const tree = runGit(['rev-parse', 'HEAD^{tree}'], root).trim()
  const commit = runGit(['commit-tree', tree, '-m', commitMessage], root).trim()
  runGit(
    [
      'push',
      '--force-with-lease',
      remote,
      `${commit}:refs/heads/${TARGET_BRANCH}`,
    ],
    root,
  )
  runGit(['reset', '--hard', commit], root)
  return { previousHead, commit }
}

export function runPush3Rs(
  options: {
    root?: string | undefined
    remote?: string | undefined
    commitMessage?: string | undefined
    dryRun?: boolean | undefined
    apply?: boolean | undefined
    confirmSingleRoot?: boolean | undefined
    skipBudget?: boolean | undefined
    skipCodify?: boolean | undefined
    full?: boolean | undefined
    runGit?: GitCommandRunner | undefined
  } = {},
) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const remote = options.remote ?? 'origin'
  const commitMessage =
    options.commitMessage ??
    'feat(rust): standalone Rust/WASM/Node DOM & CSS4 selector engine'
  const isApply = Boolean(options.apply) && !options.dryRun
  const runGit =
    options.runGit ??
    ((args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }))
  const preflight = preflightPush3Rs(root, {
    skipBudget: options.skipBudget,
    skipCodify: options.skipCodify,
    full: isApply && Boolean(options.full),
    strictSymlink: isApply,
    runGit,
  })
  const backupRef = buildBackupRefName()
  const plan = {
    branch: preflight.branch,
    head: preflight.head,
    remote,
    backupRef,
    clean: preflight.clean,
    full: Boolean(options.full),
    steps: [
      'Verify prerelease/3-rs branch, clean worktree, zero node_modules symlink, rust:gitignore:check, sync:3-ts:check, rust:budget:check, and check:codify.',
      ...(options.full
        ? ['Run full verification gates: rust:check, test:native, security.']
        : []),
      `git fetch ${remote} ${TARGET_BRANCH}`,
      `Record rollback backup ref ${backupRef} -> HEAD`,
      `Create a single-root squash commit on ${TARGET_BRANCH} with message "${commitMessage}".`,
      `git push --force-with-lease ${remote} <newCommit>:refs/heads/${TARGET_BRANCH}`,
      'git reset --hard <newCommit> (only after remote push succeeds)',
    ],
  }
  if (!isApply) {
    const hasErrors = preflight.findings.some(item => item.severity === 'error')
    return createResult({
      command: 'git:push:3-rs',
      status: hasErrors ? 'failed' : 'preview',
      startedAt,
      findings: preflight.findings,
      data: plan,
      nextAction: hasErrors
        ? 'Resolve the preflight findings above before pushing.'
        : 'Pass --apply --confirm-single-root only when ready to squash-push.',
    })
  }
  const findings = [...preflight.findings]
  if (!preflight.clean) {
    findings.push({
      severity: 'error',
      code: 'DIRTY_WORKTREE',
      message: 'Working tree must be clean before --apply squash-push.',
    })
  }
  if (!options.confirmSingleRoot) {
    findings.push({
      severity: 'error',
      code: 'MISSING_CONFIRMATION',
      message:
        'Single-root squash push requires explicit --confirm-single-root.',
    })
  }
  if (findings.some(item => item.severity === 'error')) {
    return createResult({
      command: 'git:push:3-rs',
      status: 'failed',
      startedAt,
      findings,
      data: plan,
      nextAction: 'Resolve preflight findings and rerun.',
    })
  }
  const pushed = executeSquashPush3Rs(
    runGit,
    root,
    remote,
    backupRef,
    commitMessage,
  )
  return createResult({
    command: 'git:push:3-rs',
    status: 'passed',
    startedAt,
    data: { ...plan, ...pushed },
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
      name: 'git:push:3-rs',
      brief: message`Rollback-safe, check:codify-gated single-root squash-push helper for prerelease/3-rs (previews by default).`,
      description:
        'Gated rollback-safe single-root squash-push helper for prerelease/3-rs.',
      mutates: true,
      extraParsers: {
        remote: withDefault(option('--remote', string()), 'origin'),
        message: optional(option('--message', string())),
        apply: withDefault(flag('--apply'), false),
        confirmSingleRoot: withDefault(flag('--confirm-single-root'), false),
        skipBudget: withDefault(flag('--skip-budget'), false),
        full: withDefault(flag('--full'), false),
      },
      extraOptions: [
        '--remote',
        '--message',
        '--apply',
        '--confirm-single-root',
        '--skip-budget',
        '--full',
      ],
    },
    args,
    values =>
      runPush3Rs({
        root,
        remote: values.remote,
        commitMessage: values.message,
        dryRun: values.dryRun,
        apply: values.apply,
        confirmSingleRoot: values.confirmSingleRoot,
        skipBudget: values.skipBudget,
        full: values.full,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
