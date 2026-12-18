import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { message } from '@optique/core/message'
import { withDefault } from '@optique/core/modifiers'
import { flag } from '@optique/core/primitives'
import { runStandardEntrypoint } from '../../lib/cli/entrypoint.mts'
import { REPO_ROOT } from '../../lib/paths.mts'
import { createResult, type ResultFinding } from '../../lib/result.mts'
import { isMainModule } from '../../lib/run-node.mts'
import {
  hasActiveLeaseEnv,
  inspectNodeModules,
  isManagedWorktreeDepsLease,
} from '../../lib/worktree-deps.mts'

export interface ShipStep {
  name: string
  entry: string
  args: string[]
  worktree?: string | undefined
  branch?: string | undefined
}

export interface DiscoveredBranchWorktree {
  branch: string
  path: string
}

export function discoverDualBranchWorktrees(
  root = REPO_ROOT,
): DiscoveredBranchWorktree[] {
  const found: DiscoveredBranchWorktree[] = []
  try {
    const porcelain = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
    })
    let currentPath: string | undefined
    for (const line of porcelain.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        currentPath = line.slice('worktree '.length).trim()
      } else if (line.startsWith('branch refs/heads/') && currentPath) {
        const branch = line.slice('branch refs/heads/'.length).trim()
        if (branch === 'prerelease/3-ts' || branch === 'prerelease/3-rs') {
          found.push({ branch, path: currentPath })
        }
      } else if (!line.trim()) {
        currentPath = undefined
      }
    }
  } catch {
    // Non-git temp dirs fall back to the passed root only.
  }
  return found.toSorted((a, b) => a.branch.localeCompare(b.branch))
}

export function planCodifyShipSteps(
  root = REPO_ROOT,
  options: { singleBranch?: boolean | undefined } = {},
): ShipStep[] {
  const worktrees = options.singleBranch
    ? []
    : discoverDualBranchWorktrees(root)
  if (worktrees.length >= 2) {
    return worktrees.map(wt => ({
      name: `check:codify (${wt.branch})`,
      entry: 'scripts/codify/run.mts',
      args: [],
      worktree: wt.path,
      branch: wt.branch,
    }))
  }
  return [
    {
      name: 'check:codify',
      entry: 'scripts/codify/run.mts',
      args: [],
      worktree: root,
    },
  ]
}

export function checkWorktreeSymlinkHygiene(
  worktreePath: string,
  label: string,
): ResultFinding | undefined {
  const deps = inspectNodeModules(worktreePath)
  const managedLease =
    hasActiveLeaseEnv(worktreePath) && isManagedWorktreeDepsLease(worktreePath)
  if (deps.status === 'symlink' && !managedLease) {
    return {
      severity: 'error',
      code: 'LINGERING_NODE_MODULES_SYMLINK',
      file: `${label}/node_modules`,
      message: `Remove lingering node_modules symlink in ${label} (${worktreePath}) before shipping.`,
    }
  }
  return undefined
}

export function executeShipSteps(
  steps: readonly ShipStep[],
  root: string,
  quiet: boolean,
): {
  completed: Array<{
    name: string
    worktree: string
    status: 'passed' | 'failed'
  }>
  findings: ResultFinding[]
} {
  const completed: Array<{
    name: string
    worktree: string
    status: 'passed' | 'failed'
  }> = []
  const findings: ResultFinding[] = []
  for (const step of steps) {
    const cwd = step.worktree ?? root
    const res = spawnSync(
      process.execPath,
      [path.join(cwd, 'scripts/run.mts'), step.entry, ...step.args],
      {
        cwd,
        env: process.env,
        stdio: quiet ? 'pipe' : 'inherit',
      },
    )
    const ok = res.status === 0
    completed.push({
      name: step.name,
      worktree: cwd,
      status: ok ? 'passed' : 'failed',
    })
    if (!ok) {
      findings.push({
        severity: 'error',
        code: 'CODIFY_SHIP_STEP_FAILED',
        file: step.entry,
        message: `Ship gate ${step.name} failed with exit code ${res.status ?? 1}.`,
      })
      break
    }
  }
  return { completed, findings }
}

export function runCodifyShip(options: {
  root?: string | undefined
  dryRun?: boolean | undefined
  apply?: boolean | undefined
  singleBranch?: boolean | undefined
  quiet?: boolean | undefined
}) {
  const startedAt = performance.now()
  const root = options.root ?? REPO_ROOT
  const branch = execFileSync('git', ['branch', '--show-current'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  const statusText = execFileSync('git', ['status', '--porcelain=v1'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  const worktrees = options.singleBranch
    ? []
    : discoverDualBranchWorktrees(root)
  const steps = planCodifyShipSteps(root, {
    singleBranch: options.singleBranch,
  })
  const findings: ResultFinding[] = []
  const targetsToInspect =
    worktrees.length > 0
      ? worktrees.map(wt => ({ path: wt.path, label: wt.branch }))
      : [{ path: root, label: branch || 'current' }]
  for (const target of targetsToInspect) {
    const symlinkFinding = checkWorktreeSymlinkHygiene(
      target.path,
      target.label,
    )
    if (symlinkFinding) {
      findings.push(symlinkFinding)
    }
  }
  if (options.dryRun || !options.apply) {
    return createResult({
      command: 'codify:ship',
      status: findings.some(f => f.severity === 'error') ? 'failed' : 'preview',
      startedAt,
      findings,
      data: {
        branch,
        clean: statusText.length === 0,
        dualBranchWorktrees: worktrees,
        hasRustWorkspace: existsSync(path.join(root, 'rust/Cargo.toml')),
        steps,
      },
      nextAction:
        'Pass --apply to run full dual-branch codify ship verification.',
    })
  }
  const executed = executeShipSteps(steps, root, Boolean(options.quiet))
  findings.push(...executed.findings)
  return createResult({
    command: 'codify:ship',
    status: findings.length === 0 ? 'passed' : 'failed',
    startedAt,
    findings,
    data: {
      branch,
      clean: statusText.length === 0,
      dualBranchWorktrees: worktrees,
      steps: executed.completed,
    },
    nextAction:
      findings.length === 0
        ? null
        : 'Fix failing codify ship gate before pushing.',
  })
}

export async function main(
  args = process.argv.slice(2),
  root = REPO_ROOT,
  log: (line: string) => void = console.log,
): Promise<number> {
  return await runStandardEntrypoint(
    {
      name: 'codify:ship',
      brief: message`Run deduplicated dual-branch codify ship preflight across prerelease/3-ts and prerelease/3-rs worktrees (previews by default).`,
      description:
        'Dual-branch codify pre-push readiness orchestrator (previews by default).',
      mutates: false,
      extraParsers: {
        apply: withDefault(flag('--apply'), false),
        singleBranch: withDefault(flag('--single-branch'), false),
      },
      extraOptions: ['--apply', '--single-branch'],
    },
    args,
    values =>
      runCodifyShip({
        root,
        dryRun: values.dryRun,
        apply: values.apply,
        singleBranch: values.singleBranch,
        quiet: values.json,
      }),
    log,
  )
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main()
}
